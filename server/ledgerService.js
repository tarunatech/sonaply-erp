const db = require("./db");
const { getIstDateString } = require("./stockService");

/**
 * Computes the forward historical stock ledger grouped by (product_id, batch_id)
 * or by product_id, using database-side aggregation.
 *
 * Formula:
 *   Opening Stock      = Additions(< startDate) - Subtractions(< startDate)
 *   Period Additions   = Additions([startDate, endDate])
 *   Period Subtractions= Subtractions([startDate, endDate])
 *   Net Change         = Period Additions - Period Subtractions
 *   Closing Stock      = Opening Stock + Net Change
 *   Current Physical   = Current (available_qty + display_qty + damage_qty) from batches
 */
async function getDailyExportLedger({
  startDate,
  endDate,
  viewMode = "product_batch",
  category = null,
  search = null,
}) {
  const todayStr = getIstDateString();
  const isHistoricalEnd = endDate < todayStr;

  const params = [startDate, endDate];
  let filterSql = "";

  if (category && category !== "all") {
    params.push(category.trim().toLowerCase());
    filterSql += ` AND LOWER(TRIM(category)) = $${params.length}`;
  }

  if (search && search.trim()) {
    params.push(`%${search.trim().toLowerCase()}%`);
    filterSql += ` AND (
      LOWER(product_name) LIKE $${params.length}
      OR EXISTS (
        SELECT 1
        FROM unnest(COALESCE(batch_numbers, ARRAY[]::text[])) bn
        WHERE LOWER(bn) LIKE $${params.length}
      )
      OR (is_unresolved AND LOWER(COALESCE(batch_no, '')) LIKE $${params.length})
    )`;
  }

  // Unified movement CTEs keyed by permanent batch_id (and unresolved NULL batch_id separately)
  const baseCtes = `
    WITH batch_purchase_totals AS (
      SELECT batch_id, COALESCE(SUM(quantity), 0)::numeric AS purchased_total
      FROM purchases
      WHERE batch_id IS NOT NULL
      GROUP BY batch_id
    ),
    batch_manual_totals AS (
      SELECT
        batch_id,
        COALESCE(SUM(CASE WHEN movement_type = 'IN' THEN quantity::numeric ELSE -quantity::numeric END), 0)::numeric AS net_manual_qty
      FROM stock_movements
      WHERE source_type = 'manual_adjustment'
        AND stock_category != 'Hold'
        AND batch_id IS NOT NULL
      GROUP BY batch_id
    ),
    movements AS (
      -- 0. Authoritative immutable stock movements (post-cutover) + always-included adjustments/cancellations
      SELECT
        sm.id::text AS sort_id,
        sm.created_at::timestamptz AS sort_ts,
        sm.batch_id,
        COALESCE(b.product_id, sm.product_id) AS product_id,
        COALESCE(b.product_name, prod.name, 'Unresolved Product') AS product_name,
        CASE
          WHEN b.id IS NOT NULL THEN COALESCE(NULLIF(TRIM(b.batch_number), ''), '0')
          ELSE 'UNRESOLVED (Unresolved)'
        END AS batch_no,
        COALESCE(b.category, prod.category, 'Standard') AS category,
        COALESCE(NULLIF(TRIM(sm.stock_category), ''), 'Available') AS stock_category,
        COALESCE(sm.effective_date, sm.created_at::date) AS tx_date,
        CASE WHEN sm.movement_type = 'IN' THEN sm.quantity::numeric ELSE 0::numeric END AS add_qty,
        CASE WHEN sm.movement_type = 'OUT' THEN sm.quantity::numeric ELSE 0::numeric END AS sub_qty,
        CASE
          WHEN sm.source_type IN ('purchase', 'purchase_edit_add') THEN 'purchase'
          WHEN sm.source_type = 'opening_stock' THEN 'opening_stock'
          WHEN sm.source_type = 'batch_initial' THEN 'batch'
          WHEN sm.source_type IN ('sales_return', 'sales_return_edit_add', 'sales_return_edit_revert', 'sales_return_delete_revert', 'sales_return_cancel_revert') THEN 'sales_return'
          WHEN sm.source_type IN (
            'challan_cancel_restore', 'pending_cancel_restore', 'sale_delete_restore',
            'sale_amend_restore', 'order_group_remove_restore', 'order_group_edit_restore',
            'order_group_merge_restore', 'challan_group_edit_restore', 'challan_delete_restore',
            'delivered_edit_remove_restore', 'delivered_edit_restore'
          ) THEN 'sale_cancel'
          WHEN sm.source_type IN (
            'sale_create', 'sale_amend_deduct', 'order_group_edit_deduct',
            'challan_group_edit_deduct', 'delivered_edit_deduct'
          ) THEN 'sale'
          WHEN sm.source_type = 'manual_adjustment' THEN 'manual_adjustment'
          ELSE 'adjustment'
        END::text AS source,
        (CASE WHEN sm.movement_type = 'IN' THEN '+' ELSE '-' END || sm.quantity::text) AS seq_token
      FROM stock_movements sm
      LEFT JOIN batches b ON b.id = sm.batch_id
      LEFT JOIN products prod ON prod.id = COALESCE(b.product_id, sm.product_id)
      WHERE COALESCE(sm.effective_date, sm.created_at::date) IS NOT NULL
        AND sm.stock_category != 'Hold'
        AND sm.source_type NOT IN ('hold_allocate', 'hold_revert')
        AND (
          (
            sm.source_type NOT IN (
              'purchase_edit_add', 'purchase_edit_revert', 'purchase_delete_revert',
              'sales_return_edit_add', 'sales_return_edit_revert', 'sales_return_delete_revert',
              'sale_delete_restore', 'sale_amend_restore', 'sale_amend_deduct',
              'order_group_remove_restore', 'order_group_edit_restore', 'order_group_edit_deduct',
              'order_group_merge_restore', 'challan_group_edit_restore', 'challan_group_edit_deduct',
              'delivered_edit_remove_restore', 'delivered_edit_restore', 'delivered_edit_deduct'
            )
          )
          OR (
            sm.source_type IN ('purchase_edit_add', 'purchase_edit_revert', 'purchase_delete_revert')
            AND EXISTS (
              SELECT 1 FROM stock_movements base_m
              WHERE base_m.source_id = sm.source_id AND base_m.source_type = 'purchase'
            )
          )
          OR (
            sm.source_type IN ('sales_return_edit_add', 'sales_return_edit_revert', 'sales_return_delete_revert')
            AND EXISTS (
              SELECT 1 FROM stock_movements base_m
              WHERE base_m.source_id = sm.source_id AND base_m.source_type = 'sales_return'
            )
          )
          OR (
            sm.source_type IN (
              'sale_delete_restore', 'sale_amend_restore', 'sale_amend_deduct',
              'order_group_remove_restore', 'order_group_edit_restore', 'order_group_edit_deduct',
              'order_group_merge_restore', 'challan_group_edit_restore', 'challan_group_edit_deduct',
              'delivered_edit_remove_restore', 'delivered_edit_restore', 'delivered_edit_deduct'
            )
            AND EXISTS (
              SELECT 1 FROM stock_movements base_m
              WHERE base_m.source_id = sm.source_id AND base_m.source_type = 'sale_create'
            )
          )
        )

      UNION ALL

      -- 1. Legacy purchases linked to a permanent batch_id (pre-cutover)
      SELECT
        p.id::text AS sort_id,
        p.date::timestamptz AS sort_ts,
        b.id AS batch_id,
        COALESCE(b.product_id, p.product_id) AS product_id,
        b.product_name,
        COALESCE(NULLIF(TRIM(b.batch_number), ''), '0') AS batch_no,
        b.category,
        'Available'::text AS stock_category,
        p.date::date AS tx_date,
        p.quantity::numeric AS add_qty,
        0::numeric AS sub_qty,
        'purchase'::text AS source,
        ('+' || p.quantity::text) AS seq_token
      FROM purchases p
      JOIN batches b ON b.id = p.batch_id
      WHERE p.date IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM stock_movements sm
          WHERE sm.source_type = 'purchase' AND sm.source_id = p.id::text
        )

      UNION ALL

      -- 2. Legacy unresolved purchases (batch_id IS NULL, pre-cutover)
      SELECT
        p.id::text AS sort_id,
        p.date::timestamptz AS sort_ts,
        NULL::uuid AS batch_id,
        p.product_id,
        p.product_name,
        COALESCE(NULLIF(TRIM(p.batch_number), ''), 'UNRESOLVED') || ' (Unresolved)' AS batch_no,
        p.category,
        'Available'::text AS stock_category,
        p.date::date AS tx_date,
        p.quantity::numeric AS add_qty,
        0::numeric AS sub_qty,
        'purchase_unresolved'::text AS source,
        ('+' || p.quantity::text) AS seq_token
      FROM purchases p
      WHERE p.batch_id IS NULL AND p.date IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM stock_movements sm
          WHERE sm.source_type = 'purchase' AND sm.source_id = p.id::text
        )

      UNION ALL

      -- 3. Legacy manual initial batch stock (pre-cutover)
      SELECT
        b.id::text AS sort_id,
        b.date::timestamptz AS sort_ts,
        b.id AS batch_id,
        b.product_id,
        b.product_name,
        COALESCE(NULLIF(TRIM(b.batch_number), ''), '0') AS batch_no,
        b.category,
        'Available'::text AS stock_category,
        b.date::date AS tx_date,
        GREATEST(0, COALESCE(b.quantity, 0)::numeric - COALESCE(bpt.purchased_total, 0) - COALESCE(bmt.net_manual_qty, 0)) AS add_qty,
        0::numeric AS sub_qty,
        'batch'::text AS source,
        ('+' || GREATEST(0, COALESCE(b.quantity, 0)::numeric - COALESCE(bpt.purchased_total, 0) - COALESCE(bmt.net_manual_qty, 0))::text) AS seq_token
      FROM batches b
      LEFT JOIN batch_purchase_totals bpt ON bpt.batch_id = b.id
      LEFT JOIN batch_manual_totals bmt ON bmt.batch_id = b.id
      WHERE b.date IS NOT NULL
        AND GREATEST(0, COALESCE(b.quantity, 0)::numeric - COALESCE(bpt.purchased_total, 0) - COALESCE(bmt.net_manual_qty, 0)) > 0
        AND NOT EXISTS (
          SELECT 1 FROM stock_movements sm
          WHERE sm.source_type IN ('batch_initial', 'opening_stock') AND sm.source_id = b.id::text
        )

      UNION ALL

      -- 4. Legacy sales deductions on order_date (pre-cutover)
      SELECT
        s.id::text AS sort_id,
        s.created_at::timestamptz AS sort_ts,
        s.batch_id,
        COALESCE(b.product_id, s.product_id) AS product_id,
        COALESCE(b.product_name, s.product) AS product_name,
        CASE
          WHEN b.id IS NOT NULL THEN COALESCE(NULLIF(TRIM(b.batch_number), ''), '0')
          ELSE COALESCE(NULLIF(TRIM(s.batch_no), ''), 'UNRESOLVED') || ' (Unresolved)'
        END AS batch_no,
        COALESCE(b.category, s.category) AS category,
        COALESCE(NULLIF(TRIM(s.stock_category), ''), 'Available') AS stock_category,
        COALESCE(s.order_date, s.estimated_delivery_date, s.created_at::date) AS tx_date,
        0::numeric AS add_qty,
        s.ordered_qty::numeric AS sub_qty,
        'sale'::text AS source,
        ('-' || s.ordered_qty::text) AS seq_token
      FROM sales s
      LEFT JOIN batches b ON b.id = s.batch_id
      WHERE COALESCE(s.order_date, s.estimated_delivery_date, s.created_at::date) IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM stock_movements sm
          WHERE sm.source_type = 'sale_create' AND sm.source_id = s.id::text
        )

      UNION ALL

      -- 5a. Legacy cancelled challans restoration (uses actual challans.restored_qty > 0, never mutable sales.ordered_qty)
      SELECT
        c.id::text AS sort_id,
        COALESCE(c.cancelled_at, c.updated_at, c.created_at::timestamp)::timestamptz AS sort_ts,
        COALESCE(c.batch_id, s.batch_id) AS batch_id,
        COALESCE(b.product_id, c.product_id, s.product_id) AS product_id,
        COALESCE(b.product_name, c.product, s.product) AS product_name,
        CASE
          WHEN b.id IS NOT NULL THEN COALESCE(NULLIF(TRIM(b.batch_number), ''), '0')
          ELSE COALESCE(NULLIF(TRIM(c.batch_no), ''), NULLIF(TRIM(s.batch_no), ''), 'UNRESOLVED') || ' (Unresolved)'
        END AS batch_no,
        COALESCE(b.category, s.category, 'Standard') AS category,
        COALESCE(NULLIF(TRIM(c.stock_category), ''), NULLIF(TRIM(s.stock_category), ''), 'Available') AS stock_category,
        COALESCE(c.cancelled_at::date, c.updated_at::date, c.created_at::date) AS tx_date,
        c.restored_qty::numeric AS add_qty,
        0::numeric AS sub_qty,
        'sale_cancel'::text AS source,
        ('+' || c.restored_qty::text) AS seq_token
      FROM challans c
      LEFT JOIN sales s ON s.id = c.sales_id
      LEFT JOIN batches b ON b.id = COALESCE(c.batch_id, s.batch_id)
      WHERE c.is_cancelled = TRUE
        AND c.restored_qty IS NOT NULL
        AND c.restored_qty > 0
        AND COALESCE(c.cancelled_at::date, c.updated_at::date, c.created_at::date) IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM stock_movements sm
          WHERE sm.source_id = c.id::text
            AND sm.source_type IN ('challan_cancel_restore', 'pending_cancel_restore', 'challan_delete_restore')
        )

      UNION ALL

      -- 5b. Legacy cancelled sales restoration fallback (only where no challan restored_qty or stock_movements exists)
      SELECT
        s.id::text AS sort_id,
        COALESCE(s.updated_at, s.created_at)::timestamptz AS sort_ts,
        s.batch_id,
        COALESCE(b.product_id, s.product_id) AS product_id,
        COALESCE(b.product_name, s.product) AS product_name,
        CASE
          WHEN b.id IS NOT NULL THEN COALESCE(NULLIF(TRIM(b.batch_number), ''), '0')
          ELSE COALESCE(NULLIF(TRIM(s.batch_no), ''), 'UNRESOLVED') || ' (Unresolved)'
        END AS batch_no,
        COALESCE(b.category, s.category) AS category,
        COALESCE(NULLIF(TRIM(s.stock_category), ''), 'Available') AS stock_category,
        COALESCE(s.updated_at::date, s.order_date, s.created_at::date) AS tx_date,
        s.ordered_qty::numeric AS add_qty,
        0::numeric AS sub_qty,
        'sale_cancel'::text AS source,
        ('+' || s.ordered_qty::text) AS seq_token
      FROM sales s
      LEFT JOIN batches b ON b.id = s.batch_id
      WHERE s.status = 'Cancelled'
        AND COALESCE(s.ordered_qty, 0) > 0
        AND COALESCE(s.updated_at::date, s.order_date, s.created_at::date) IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM challans c
          WHERE c.sales_id = s.id AND c.is_cancelled = TRUE AND c.restored_qty IS NOT NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM stock_movements sm
          WHERE sm.source_id = s.id::text
            AND sm.source_type IN ('sale_create', 'pending_cancel_restore', 'challan_cancel_restore', 'challan_delete_restore', 'sale_delete_restore')
        )
        AND NOT EXISTS (
          SELECT 1 FROM stock_movements sm
          JOIN challans c2 ON c2.id::text = sm.source_id
          WHERE c2.sales_id = s.id
            AND sm.source_type IN ('challan_cancel_restore', 'pending_cancel_restore')
        )

      UNION ALL

      -- 6. Legacy sales returns restoration on receive_date (pre-cutover)
      SELECT
        sr.id::text AS sort_id,
        sr.created_at::timestamptz AS sort_ts,
        sr.batch_id,
        COALESCE(b.product_id, sr.product_id) AS product_id,
        COALESCE(b.product_name, sr.product_name) AS product_name,
        CASE
          WHEN b.id IS NOT NULL THEN COALESCE(NULLIF(TRIM(b.batch_number), ''), '0')
          ELSE COALESCE(NULLIF(TRIM(sr.batch_no), ''), 'UNRESOLVED') || ' (Unresolved)'
        END AS batch_no,
        COALESCE(b.category, 'Standard') AS category,
        'Available'::text AS stock_category,
        COALESCE(sr.receive_date, sr.created_at::date) AS tx_date,
        sr.quantity::numeric AS add_qty,
        0::numeric AS sub_qty,
        'sales_return'::text AS source,
        ('+' || sr.quantity::text) AS seq_token
      FROM sales_returns sr
      LEFT JOIN batches b ON b.id = sr.batch_id
      WHERE COALESCE(sr.receive_date, sr.created_at::date) IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM stock_movements sm
          WHERE sm.source_type = 'sales_return' AND sm.source_id = sr.id::text
        )
    )
  `;

  let sql;
  if (viewMode === "product") {
    sql = `
      ${baseCtes},
      batch_current AS (
        SELECT
          COALESCE(product_id::text, LOWER(TRIM(product_name))) AS prod_key,
          MAX(product_id::text) AS product_id,
          MIN(product_name) AS product_name,
          MIN(category) AS category,
          BOOL_OR(COALESCE(is_dead_stock, FALSE)) AS is_dead_stock,
          BOOL_OR(COALESCE(is_nil, FALSE)) AS is_nil,
          BOOL_OR(COALESCE(is_cancelled, FALSE)) AS is_cancelled,
          SUM(COALESCE(available_qty, 0) + COALESCE(display_qty, 0) + COALESCE(damage_qty, 0))::numeric AS current_physical,
          SUM(COALESCE(hold_qty, 0))::numeric AS current_hold,
          SUM(COALESCE(display_qty, 0))::numeric AS current_display,
          SUM(COALESCE(damage_qty, 0))::numeric AS current_damage,
          COUNT(*)::int AS batch_count,
          ARRAY_AGG(DISTINCT COALESCE(NULLIF(TRIM(batch_number), ''), '0') ORDER BY COALESCE(NULLIF(TRIM(batch_number), ''), '0') ASC) AS batch_numbers,
          MIN(COALESCE(NULLIF(TRIM(batch_number), ''), '0')) AS single_batch_no
        FROM batches
        GROUP BY 1
      ),
      agg AS (
        SELECT
          COALESCE(m.product_id::text, LOWER(TRIM(m.product_name))) AS prod_key,
          MAX(m.product_id::text) AS product_id,
          MIN(m.product_name) AS product_name,
          MIN(m.category) AS category,
          SUM(CASE WHEN m.tx_date < $1::date THEN m.add_qty - m.sub_qty ELSE 0 END)::numeric AS opening_stock,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date THEN m.add_qty ELSE 0 END)::numeric AS period_additions,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date THEN m.sub_qty ELSE 0 END)::numeric AS period_subtractions,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source IN ('purchase', 'purchase_unresolved', 'batch') THEN m.add_qty ELSE 0 END)::numeric AS period_purchased,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'opening_stock' THEN m.add_qty ELSE 0 END)::numeric AS period_opening_stock,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'sales_return' THEN m.add_qty - m.sub_qty ELSE 0 END)::numeric AS period_returns,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'sale_cancel' THEN m.add_qty ELSE 0 END)::numeric AS period_cancel_restored,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'sale' THEN m.sub_qty ELSE 0 END)::numeric AS period_sales,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'manual_adjustment' THEN m.add_qty ELSE 0 END)::numeric AS period_manual_added,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'manual_adjustment' THEN m.sub_qty ELSE 0 END)::numeric AS period_manual_deducted,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'adjustment' THEN m.add_qty ELSE 0 END)::numeric AS period_other_adj_add,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'adjustment' THEN m.sub_qty ELSE 0 END)::numeric AS period_other_adj_sub,
          STRING_AGG(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date THEN m.seq_token END, ' ' ORDER BY m.tx_date ASC, m.batch_no ASC, m.sort_ts ASC NULLS LAST, m.sort_id ASC) AS sequence,
          BOOL_OR(m.batch_id IS NULL) AS has_unresolved,
          ARRAY_AGG(DISTINCT m.batch_no ORDER BY m.batch_no ASC) FILTER (WHERE m.batch_no IS NOT NULL) AS movement_batch_numbers,
          MIN(m.batch_no) AS fallback_batch_no
        FROM movements m
        GROUP BY 1
      ),
      movement_breakdown AS (
        SELECT
          prod_key,
          JSONB_AGG(
            JSONB_BUILD_OBJECT(
              'batchId', batch_id,
              'batchNo', batch_no,
              'stockCategory', stock_category,
              'addQty', add_qty,
              'subQty', sub_qty
            )
            ORDER BY
              CASE WHEN batch_no = '0' THEN 0 ELSE 1 END ASC,
              batch_no ASC,
              batch_id ASC NULLS LAST,
              CASE stock_category
                WHEN 'Available' THEN 1
                WHEN 'Hold' THEN 2
                WHEN 'Display' THEN 3
                WHEN 'Damage' THEN 4
                ELSE 5
              END ASC,
              stock_category ASC
          ) AS movement_summary
        FROM (
          SELECT
            COALESCE(m.product_id::text, LOWER(TRIM(m.product_name))) AS prod_key,
            m.batch_id::text AS batch_id,
            m.batch_no,
            m.stock_category,
            SUM(m.add_qty)::numeric AS add_qty,
            SUM(m.sub_qty)::numeric AS sub_qty
          FROM movements m
          WHERE m.tx_date BETWEEN $1::date AND $2::date
          GROUP BY 1, m.batch_id, m.batch_no, m.stock_category
        ) sub
        GROUP BY prod_key
      ),
      combined AS (
        SELECT
          COALESCE(a.product_id, bc.product_id) AS product_id,
          NULL::uuid AS batch_id,
          COALESCE(bc.product_name, a.product_name) AS product_name,
          CASE
            WHEN COALESCE(bc.batch_count, 0) > 1 THEN ('All Batches (' || bc.batch_count::text || ')')
            ELSE COALESCE(bc.single_batch_no, a.fallback_batch_no, '0')
          END AS batch_no,
          COALESCE(bc.batch_count, CASE WHEN a.prod_key IS NOT NULL THEN 1 ELSE 0 END)::int AS batch_count,
          COALESCE(bc.batch_numbers, a.movement_batch_numbers, ARRAY[]::text[]) AS batch_numbers,
          COALESCE(bc.category, a.category, 'Standard') AS category,
          COALESCE(bc.is_dead_stock, FALSE) AS is_dead_stock,
          COALESCE(bc.is_nil, FALSE) AS is_nil,
          COALESCE(bc.is_cancelled, FALSE) AS is_cancelled,
          COALESCE(a.opening_stock, 0)::numeric AS opening_stock,
          COALESCE(a.period_additions, 0)::numeric AS total_additions,
          COALESCE(a.period_subtractions, 0)::numeric AS total_subtractions,
          COALESCE(a.period_purchased, 0)::numeric AS purchased_qty,
          COALESCE(a.period_opening_stock, 0)::numeric AS opening_stock_qty,
          COALESCE(a.period_returns, 0)::numeric AS sales_return_qty,
          COALESCE(a.period_cancel_restored, 0)::numeric AS cancel_restored_qty,
          COALESCE(a.period_sales, 0)::numeric AS sales_qty,
          COALESCE(a.period_manual_added, 0)::numeric AS manual_added_qty,
          COALESCE(a.period_manual_deducted, 0)::numeric AS manual_deducted_qty,
          COALESCE(a.period_other_adj_add, 0)::numeric AS other_adjustment_add_qty,
          COALESCE(a.period_other_adj_sub, 0)::numeric AS other_adjustment_sub_qty,
          (COALESCE(a.period_additions, 0) - COALESCE(a.period_subtractions, 0))::numeric AS net_change,
          (COALESCE(a.opening_stock, 0) + COALESCE(a.period_additions, 0) - COALESCE(a.period_subtractions, 0))::numeric AS closing_stock,
          COALESCE(bc.current_physical, 0)::numeric AS current_physical,
          COALESCE(bc.current_hold, 0)::numeric AS current_hold,
          COALESCE(bc.current_display, 0)::numeric AS current_display,
          COALESCE(bc.current_damage, 0)::numeric AS current_damage,
          COALESCE(NULLIF(a.sequence, ''), '-') AS sequence,
          COALESCE(mb.movement_summary, '[]'::jsonb) AS movement_summary,
          COALESCE(a.has_unresolved, FALSE) AS is_unresolved
        FROM agg a
        FULL OUTER JOIN batch_current bc ON bc.prod_key = a.prod_key
        LEFT JOIN movement_breakdown mb ON mb.prod_key = a.prod_key
      )
      SELECT * FROM combined
      WHERE 1=1 ${filterSql}
      ORDER BY LOWER(product_name) ASC
    `;
  } else {
    sql = `
      ${baseCtes},
      agg AS (
        SELECT
          m.batch_id,
          COALESCE(m.batch_id::text, 'UNRESOLVED:' || COALESCE(m.product_id::text, LOWER(TRIM(m.product_name))) || ':' || LOWER(TRIM(COALESCE(m.batch_no, '')))) AS group_key,
          MAX(m.product_id::text) AS product_id,
          MIN(m.product_name) AS product_name,
          MIN(m.batch_no) AS batch_no,
          MIN(m.category) AS category,
          SUM(CASE WHEN m.tx_date < $1::date THEN m.add_qty - m.sub_qty ELSE 0 END)::numeric AS opening_stock,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date THEN m.add_qty ELSE 0 END)::numeric AS period_additions,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date THEN m.sub_qty ELSE 0 END)::numeric AS period_subtractions,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source IN ('purchase', 'purchase_unresolved', 'batch') THEN m.add_qty ELSE 0 END)::numeric AS period_purchased,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'opening_stock' THEN m.add_qty ELSE 0 END)::numeric AS period_opening_stock,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'sales_return' THEN m.add_qty - m.sub_qty ELSE 0 END)::numeric AS period_returns,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'sale_cancel' THEN m.add_qty ELSE 0 END)::numeric AS period_cancel_restored,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'sale' THEN m.sub_qty ELSE 0 END)::numeric AS period_sales,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'manual_adjustment' THEN m.add_qty ELSE 0 END)::numeric AS period_manual_added,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'manual_adjustment' THEN m.sub_qty ELSE 0 END)::numeric AS period_manual_deducted,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'adjustment' THEN m.add_qty ELSE 0 END)::numeric AS period_other_adj_add,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'adjustment' THEN m.sub_qty ELSE 0 END)::numeric AS period_other_adj_sub,
          STRING_AGG(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date THEN m.seq_token END, ' ' ORDER BY m.tx_date ASC, m.batch_no ASC, m.sort_ts ASC NULLS LAST, m.sort_id ASC) AS sequence
        FROM movements m
        GROUP BY 1, 2
      ),
      movement_breakdown AS (
        SELECT
          group_key,
          JSONB_AGG(
            JSONB_BUILD_OBJECT(
              'batchId', batch_id,
              'batchNo', batch_no,
              'stockCategory', stock_category,
              'addQty', add_qty,
              'subQty', sub_qty
            )
            ORDER BY
              CASE stock_category
                WHEN 'Available' THEN 1
                WHEN 'Hold' THEN 2
                WHEN 'Display' THEN 3
                WHEN 'Damage' THEN 4
                ELSE 5
              END ASC,
              stock_category ASC
          ) AS movement_summary
        FROM (
          SELECT
            COALESCE(m.batch_id::text, 'UNRESOLVED:' || COALESCE(m.product_id::text, LOWER(TRIM(m.product_name))) || ':' || LOWER(TRIM(COALESCE(m.batch_no, '')))) AS group_key,
            MAX(m.batch_id::text) AS batch_id,
            m.batch_no,
            m.stock_category,
            SUM(m.add_qty)::numeric AS add_qty,
            SUM(m.sub_qty)::numeric AS sub_qty
          FROM movements m
          WHERE m.tx_date BETWEEN $1::date AND $2::date
          GROUP BY 1, m.batch_no, m.stock_category
        ) sub
        GROUP BY group_key
      ),
      combined AS (
        SELECT
          COALESCE(b.product_id::text, a.product_id) AS product_id,
          b.id AS batch_id,
          COALESCE(b.product_name, a.product_name) AS product_name,
          CASE
            WHEN b.id IS NOT NULL THEN COALESCE(NULLIF(TRIM(b.batch_number), ''), '0')
            ELSE COALESCE(NULLIF(TRIM(a.batch_no), ''), 'UNRESOLVED (Unresolved)')
          END AS batch_no,
          CASE WHEN b.id IS NOT NULL THEN 1 ELSE 0 END::int AS batch_count,
          ARRAY[
            CASE
              WHEN b.id IS NOT NULL THEN COALESCE(NULLIF(TRIM(b.batch_number), ''), '0')
              ELSE COALESCE(NULLIF(TRIM(a.batch_no), ''), 'UNRESOLVED (Unresolved)')
            END
          ] AS batch_numbers,
          COALESCE(b.category, a.category, 'Standard') AS category,
          COALESCE(b.is_dead_stock, FALSE) AS is_dead_stock,
          COALESCE(b.is_nil, FALSE) AS is_nil,
          COALESCE(b.is_cancelled, FALSE) AS is_cancelled,
          COALESCE(a.opening_stock, 0)::numeric AS opening_stock,
          COALESCE(a.period_additions, 0)::numeric AS total_additions,
          COALESCE(a.period_subtractions, 0)::numeric AS total_subtractions,
          COALESCE(a.period_purchased, 0)::numeric AS purchased_qty,
          COALESCE(a.period_opening_stock, 0)::numeric AS opening_stock_qty,
          COALESCE(a.period_returns, 0)::numeric AS sales_return_qty,
          COALESCE(a.period_cancel_restored, 0)::numeric AS cancel_restored_qty,
          COALESCE(a.period_sales, 0)::numeric AS sales_qty,
          COALESCE(a.period_manual_added, 0)::numeric AS manual_added_qty,
          COALESCE(a.period_manual_deducted, 0)::numeric AS manual_deducted_qty,
          COALESCE(a.period_other_adj_add, 0)::numeric AS other_adjustment_add_qty,
          COALESCE(a.period_other_adj_sub, 0)::numeric AS other_adjustment_sub_qty,
          (COALESCE(a.period_additions, 0) - COALESCE(a.period_subtractions, 0))::numeric AS net_change,
          (COALESCE(a.opening_stock, 0) + COALESCE(a.period_additions, 0) - COALESCE(a.period_subtractions, 0))::numeric AS closing_stock,
          (COALESCE(b.available_qty, 0) + COALESCE(b.display_qty, 0) + COALESCE(b.damage_qty, 0))::numeric AS current_physical,
          COALESCE(b.hold_qty, 0)::numeric AS current_hold,
          COALESCE(b.display_qty, 0)::numeric AS current_display,
          COALESCE(b.damage_qty, 0)::numeric AS current_damage,
          COALESCE(NULLIF(a.sequence, ''), '-') AS sequence,
          COALESCE(mb.movement_summary, '[]'::jsonb) AS movement_summary,
          (b.id IS NULL) AS is_unresolved
        FROM batches b
        FULL OUTER JOIN agg a ON a.batch_id = b.id
        LEFT JOIN movement_breakdown mb ON mb.group_key = a.group_key
      )
      SELECT * FROM combined
      WHERE 1=1 ${filterSql}
      ORDER BY LOWER(product_name) ASC, batch_no ASC
    `;
  }

  const result = await db.query(sql, params);

  const items = result.rows.map((r) => {
    const openingStock = Number(r.opening_stock || 0);
    const totalAdditions = Number(r.total_additions || 0);
    const totalSubtractions = Number(r.total_subtractions || 0);
    const netChange = Number(r.net_change || 0);
    const closingStock = Number(r.closing_stock || 0);
    const currentPhysical = Number(r.current_physical || 0);
    const currentHold = Number(r.current_hold || 0);
    const currentDisplay = Number(r.current_display || 0);
    const currentDamage = Number(r.current_damage || 0);

    // For historical dates (< today), hold/display/damage breakdown cannot be reconstructed from dated logs
    const closingHoldAtEnd = isHistoricalEnd ? 0 : currentHold;
    const closingAvailableAtEnd = isHistoricalEnd
      ? closingStock
      : closingStock - currentHold - currentDisplay - currentDamage;

    const discrepancy = isHistoricalEnd
      ? 0
      : Number((closingStock - (currentPhysical + currentHold)).toFixed(4));
    const isMismatch = !isHistoricalEnd && discrepancy !== 0;

    const movementSummary = Array.isArray(r.movement_summary)
      ? r.movement_summary.map((ms) => ({
          batchId: ms.batchId || null,
          batchNo: ms.batchNo || "0",
          stockCategory: ms.stockCategory || "Available",
          addQty: Number(ms.addQty || 0),
          subQty: Number(ms.subQty || 0),
        }))
      : [];

    return {
      productId: r.product_id || null,
      batchId: r.batch_id || null,
      productName: r.product_name,
      batchNo: r.batch_no,
      batchCount: Number(r.batch_count || 0),
      batchNumbers: Array.isArray(r.batch_numbers) ? r.batch_numbers : [],
      category: r.category,
      isDeadStock: Boolean(r.is_dead_stock),
      isNil: Boolean(r.is_nil),
      isCancelled: Boolean(r.is_cancelled),
      isUnresolved: Boolean(r.is_unresolved),
      historicalCategoriesAvailable: !isHistoricalEnd,
      currentAvailable: currentPhysical,
      openingStock,
      closingStockAtEnd: closingStock,
      closingAvailableAtEnd,
      closingHoldAtEnd,
      totalAdditions,
      totalSubtractions,
      purchasedQty: Number(r.purchased_qty || 0),
      openingStockQty: Number(r.opening_stock_qty || 0),
      salesReturnQty: Number(r.sales_return_qty || 0),
      cancelRestoredQty: Number(r.cancel_restored_qty || 0),
      salesQty: Number(r.sales_qty || 0),
      manualAddedQty: Number(r.manual_added_qty || 0),
      manualDeductedQty: Number(r.manual_deducted_qty || 0),
      otherAdjustmentAddQty: Number(r.other_adjustment_add_qty || 0),
      otherAdjustmentSubQty: Number(r.other_adjustment_sub_qty || 0),
      currentDisplay: isHistoricalEnd ? 0 : currentDisplay,
      currentDamage: isHistoricalEnd ? 0 : currentDamage,
      netChange,
      expectedClosing: closingStock,
      isMismatch,
      discrepancy,
      sequence: r.sequence || "-",
      movementSummary,
      details: "",
      transactions: [],
    };
  });

  return {
    startDate,
    endDate,
    viewMode,
    isHistoricalEnd,
    items,
  };
}

/**
 * Fetches chronological transaction details for a specific batch_id or product_id
 * within [startDate, endDate] for the Transaction Ledger modal.
 */
async function getLedgerTransactions({
  batchId = null,
  batchNo = null,
  productId = null,
  productName = null,
  unresolvedOnly = false,
  startDate,
  endDate,
}) {
  const params = [startDate, endDate];
  let matchSql = "";

  if (batchId) {
    params.push(batchId);
    matchSql = `m.batch_id = $${params.length}::uuid`;
  } else if (productId) {
    params.push(productId);
    matchSql = unresolvedOnly
      ? `m.product_id = $${params.length}::uuid AND m.batch_id IS NULL`
      : `m.product_id = $${params.length}::uuid`;
  } else if (productName) {
    params.push(productName.trim().toLowerCase());
    matchSql = unresolvedOnly
      ? `LOWER(TRIM(m.product_name)) = $${params.length} AND m.batch_id IS NULL`
      : `LOWER(TRIM(m.product_name)) = $${params.length}`;
  } else {
    return [];
  }

  if (!batchId && unresolvedOnly && batchNo && batchNo.trim()) {
    params.push(batchNo.trim().toLowerCase());
    matchSql += ` AND LOWER(TRIM(m.batch_no)) = $${params.length}`;
  }

  const sql = `
    WITH batch_purchase_totals AS (
      SELECT batch_id, COALESCE(SUM(quantity), 0)::numeric AS purchased_total
      FROM purchases
      WHERE batch_id IS NOT NULL
      GROUP BY batch_id
    ),
    batch_manual_totals AS (
      SELECT
        batch_id,
        COALESCE(SUM(CASE WHEN movement_type = 'IN' THEN quantity::numeric ELSE -quantity::numeric END), 0)::numeric AS net_manual_qty
      FROM stock_movements
      WHERE source_type = 'manual_adjustment'
        AND stock_category != 'Hold'
        AND batch_id IS NOT NULL
      GROUP BY batch_id
    ),
    movements AS (
      SELECT
        sm.id::text AS id,
        sm.created_at::timestamptz AS sort_ts,
        sm.batch_id,
        COALESCE(b.product_id, sm.product_id) AS product_id,
        COALESCE(b.product_name, prod.name, 'Unresolved Product') AS product_name,
        CASE
          WHEN b.id IS NOT NULL THEN COALESCE(NULLIF(TRIM(b.batch_number), ''), '0')
          ELSE 'UNRESOLVED (Unresolved)'
        END AS batch_no,
        COALESCE(NULLIF(TRIM(sm.stock_category), ''), 'Available') AS stock_category,
        COALESCE(sm.effective_date, sm.created_at::date) AS tx_date,
        CASE WHEN sm.movement_type = 'IN' THEN 'Addition' ELSE 'Subtraction' END::text AS type,
        sm.quantity::numeric AS qty,
        COALESCE(
          NULLIF(TRIM(sm.notes), ''),
          sm.source_type || ' (Batch: ' || COALESCE(NULLIF(TRIM(b.batch_number), ''), '0') || ', Cat: ' || COALESCE(sm.stock_category, 'Available') || ')'
        ) AS description,
        CASE
          WHEN sm.source_type IN ('purchase', 'purchase_edit_add') THEN 'purchase'
          WHEN sm.source_type = 'opening_stock' THEN 'opening_stock'
          WHEN sm.source_type = 'batch_initial' THEN 'batch'
          WHEN sm.source_type IN ('sales_return', 'sales_return_edit_add', 'sales_return_edit_revert', 'sales_return_delete_revert', 'sales_return_cancel_revert') THEN 'sales_return'
          WHEN sm.source_type IN (
            'challan_cancel_restore', 'pending_cancel_restore', 'sale_delete_restore',
            'sale_amend_restore', 'order_group_remove_restore', 'order_group_edit_restore',
            'order_group_merge_restore', 'challan_group_edit_restore', 'challan_delete_restore',
            'delivered_edit_remove_restore', 'delivered_edit_restore'
          ) THEN 'sale_cancel'
          WHEN sm.source_type IN (
            'sale_create', 'sale_amend_deduct', 'order_group_edit_deduct',
            'challan_group_edit_deduct', 'delivered_edit_deduct'
          ) THEN 'sale'
          ELSE 'adjustment'
        END::text AS source
      FROM stock_movements sm
      LEFT JOIN batches b ON b.id = sm.batch_id
      LEFT JOIN products prod ON prod.id = COALESCE(b.product_id, sm.product_id)
      WHERE COALESCE(sm.effective_date, sm.created_at::date) IS NOT NULL
        AND sm.stock_category != 'Hold'
        AND sm.source_type NOT IN ('hold_allocate', 'hold_revert')
        AND (
          (
            sm.source_type NOT IN (
              'purchase_edit_add', 'purchase_edit_revert', 'purchase_delete_revert',
              'sales_return_edit_add', 'sales_return_edit_revert', 'sales_return_delete_revert',
              'sale_delete_restore', 'sale_amend_restore', 'sale_amend_deduct',
              'order_group_remove_restore', 'order_group_edit_restore', 'order_group_edit_deduct',
              'order_group_merge_restore', 'challan_group_edit_restore', 'challan_group_edit_deduct',
              'delivered_edit_remove_restore', 'delivered_edit_restore', 'delivered_edit_deduct'
            )
          )
          OR (
            sm.source_type IN ('purchase_edit_add', 'purchase_edit_revert', 'purchase_delete_revert')
            AND EXISTS (
              SELECT 1 FROM stock_movements base_m
              WHERE base_m.source_id = sm.source_id AND base_m.source_type = 'purchase'
            )
          )
          OR (
            sm.source_type IN ('sales_return_edit_add', 'sales_return_edit_revert', 'sales_return_delete_revert')
            AND EXISTS (
              SELECT 1 FROM stock_movements base_m
              WHERE base_m.source_id = sm.source_id AND base_m.source_type = 'sales_return'
            )
          )
          OR (
            sm.source_type IN (
              'sale_delete_restore', 'sale_amend_restore', 'sale_amend_deduct',
              'order_group_remove_restore', 'order_group_edit_restore', 'order_group_edit_deduct',
              'order_group_merge_restore', 'challan_group_edit_restore', 'challan_group_edit_deduct',
              'delivered_edit_remove_restore', 'delivered_edit_restore', 'delivered_edit_deduct'
            )
            AND EXISTS (
              SELECT 1 FROM stock_movements base_m
              WHERE base_m.source_id = sm.source_id AND base_m.source_type = 'sale_create'
            )
          )
        )

      UNION ALL

      SELECT
        p.id::text AS id,
        p.date::timestamptz AS sort_ts,
        p.batch_id,
        COALESCE(b.product_id, p.product_id) AS product_id,
        COALESCE(b.product_name, p.product_name) AS product_name,
        CASE
          WHEN b.id IS NOT NULL THEN COALESCE(NULLIF(TRIM(b.batch_number), ''), '0')
          ELSE COALESCE(NULLIF(TRIM(p.batch_number), ''), 'UNRESOLVED') || ' (Unresolved)'
        END AS batch_no,
        'Available'::text AS stock_category,
        p.date::date AS tx_date,
        'Addition'::text AS type,
        p.quantity::numeric AS qty,
        ('Purchase from ' || COALESCE(p.supplier_name, 'Supplier') || ' (Batch: ' || COALESCE(NULLIF(TRIM(p.batch_number), ''), b.batch_number, '0') || ')') AS description,
        'purchase'::text AS source
      FROM purchases p
      LEFT JOIN batches b ON b.id = p.batch_id
      WHERE p.date IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM stock_movements sm
          WHERE sm.source_type = 'purchase' AND sm.source_id = p.id::text
        )

      UNION ALL

      SELECT
        ('batch-init-' || b.id::text) AS id,
        b.date::timestamptz AS sort_ts,
        b.id AS batch_id,
        b.product_id,
        b.product_name,
        COALESCE(NULLIF(TRIM(b.batch_number), ''), '0') AS batch_no,
        'Available'::text AS stock_category,
        b.date::date AS tx_date,
        'Addition'::text AS type,
        GREATEST(0, COALESCE(b.quantity, 0)::numeric - COALESCE(bpt.purchased_total, 0) - COALESCE(bmt.net_manual_qty, 0)) AS qty,
        ('Initial / Manual Stock Entry (Batch: ' || COALESCE(
          (SELECT brh.old_batch_number FROM batch_rename_history brh WHERE brh.batch_id = b.id ORDER BY brh.changed_at ASC LIMIT 1),
          NULLIF(TRIM(b.batch_number), ''),
          '0'
        ) || ')') AS description,
        'batch'::text AS source
      FROM batches b
      LEFT JOIN batch_purchase_totals bpt ON bpt.batch_id = b.id
      LEFT JOIN batch_manual_totals bmt ON bmt.batch_id = b.id
      WHERE b.date IS NOT NULL
        AND GREATEST(0, COALESCE(b.quantity, 0)::numeric - COALESCE(bpt.purchased_total, 0) - COALESCE(bmt.net_manual_qty, 0)) > 0
        AND NOT EXISTS (
          SELECT 1 FROM stock_movements sm
          WHERE sm.source_type IN ('batch_initial', 'opening_stock') AND sm.source_id = b.id::text
        )

      UNION ALL

      SELECT
        s.id::text AS id,
        s.created_at::timestamptz AS sort_ts,
        s.batch_id,
        COALESCE(b.product_id, s.product_id) AS product_id,
        COALESCE(b.product_name, s.product) AS product_name,
        CASE
          WHEN b.id IS NOT NULL THEN COALESCE(NULLIF(TRIM(b.batch_number), ''), '0')
          ELSE COALESCE(NULLIF(TRIM(s.batch_no), ''), 'UNRESOLVED') || ' (Unresolved)'
        END AS batch_no,
        'Available'::text AS stock_category,
        COALESCE(s.order_date, s.estimated_delivery_date, s.created_at::date) AS tx_date,
        'Subtraction'::text AS type,
        s.ordered_qty::numeric AS qty,
        ('Sale to ' || COALESCE(s.customer, 'Customer') || ' (Order: ' || COALESCE(s.order_no, 'N/A') || ', Batch: ' || COALESCE(NULLIF(TRIM(s.batch_no), ''), b.batch_number, '0') || ', Status: ' || COALESCE(s.status, 'Pending') || ')') AS description,
        'sale'::text AS source
      FROM sales s
      LEFT JOIN batches b ON b.id = s.batch_id
      WHERE COALESCE(s.order_date, s.estimated_delivery_date, s.created_at::date) IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM stock_movements sm
          WHERE sm.source_type = 'sale_create' AND sm.source_id = s.id::text
        )

      UNION ALL

      SELECT
        ('cancel-ch-' || c.id::text) AS id,
        COALESCE(c.cancelled_at, c.updated_at, c.created_at::timestamp)::timestamptz AS sort_ts,
        COALESCE(c.batch_id, s.batch_id) AS batch_id,
        COALESCE(b.product_id, c.product_id, s.product_id) AS product_id,
        COALESCE(b.product_name, c.product, s.product) AS product_name,
        CASE
          WHEN b.id IS NOT NULL THEN COALESCE(NULLIF(TRIM(b.batch_number), ''), '0')
          ELSE COALESCE(NULLIF(TRIM(c.batch_no), ''), NULLIF(TRIM(s.batch_no), ''), 'UNRESOLVED') || ' (Unresolved)'
        END AS batch_no,
        'Available'::text AS stock_category,
        COALESCE(c.cancelled_at::date, c.updated_at::date, c.created_at::date) AS tx_date,
        'Addition'::text AS type,
        c.restored_qty::numeric AS qty,
        ('Cancelled Challan Restored: ' || COALESCE(c.challan_no, 'N/A') || ' - ' || COALESCE(c.customer, s.customer, 'Customer') || ' (Batch: ' || COALESCE(NULLIF(TRIM(c.batch_no), ''), b.batch_number, '0') || ')') AS description,
        'sale_cancel'::text AS source
      FROM challans c
      LEFT JOIN sales s ON s.id = c.sales_id
      LEFT JOIN batches b ON b.id = COALESCE(c.batch_id, s.batch_id)
      WHERE c.is_cancelled = TRUE
        AND c.restored_qty IS NOT NULL
        AND c.restored_qty > 0
        AND COALESCE(c.cancelled_at::date, c.updated_at::date, c.created_at::date) IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM stock_movements sm
          WHERE sm.source_id = c.id::text
            AND sm.source_type IN ('challan_cancel_restore', 'pending_cancel_restore', 'challan_delete_restore')
        )

      UNION ALL

      SELECT
        ('cancel-' || s.id::text) AS id,
        COALESCE(s.updated_at, s.created_at)::timestamptz AS sort_ts,
        s.batch_id,
        COALESCE(b.product_id, s.product_id) AS product_id,
        COALESCE(b.product_name, s.product) AS product_name,
        CASE
          WHEN b.id IS NOT NULL THEN COALESCE(NULLIF(TRIM(b.batch_number), ''), '0')
          ELSE COALESCE(NULLIF(TRIM(s.batch_no), ''), 'UNRESOLVED') || ' (Unresolved)'
        END AS batch_no,
        'Available'::text AS stock_category,
        COALESCE(s.updated_at::date, s.order_date, s.created_at::date) AS tx_date,
        'Addition'::text AS type,
        s.ordered_qty::numeric AS qty,
        ('Cancelled Sale Restored: ' || COALESCE(s.customer, 'Customer') || ' (Order: ' || COALESCE(s.order_no, 'N/A') || ', Batch: ' || COALESCE(NULLIF(TRIM(s.batch_no), ''), b.batch_number, '0') || ')') AS description,
        'sale_cancel'::text AS source
      FROM sales s
      LEFT JOIN batches b ON b.id = s.batch_id
      WHERE s.status = 'Cancelled'
        AND COALESCE(s.ordered_qty, 0) > 0
        AND COALESCE(s.updated_at::date, s.order_date, s.created_at::date) IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM challans c
          WHERE c.sales_id = s.id AND c.is_cancelled = TRUE AND c.restored_qty IS NOT NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM stock_movements sm
          WHERE sm.source_id = s.id::text
            AND sm.source_type IN ('sale_create', 'pending_cancel_restore', 'challan_cancel_restore', 'challan_delete_restore', 'sale_delete_restore')
        )
        AND NOT EXISTS (
          SELECT 1 FROM stock_movements sm
          JOIN challans c2 ON c2.id::text = sm.source_id
          WHERE c2.sales_id = s.id
            AND sm.source_type IN ('challan_cancel_restore', 'pending_cancel_restore')
        )

      UNION ALL

      SELECT
        sr.id::text AS id,
        sr.created_at::timestamptz AS sort_ts,
        sr.batch_id,
        COALESCE(b.product_id, sr.product_id) AS product_id,
        COALESCE(b.product_name, sr.product_name) AS product_name,
        CASE
          WHEN b.id IS NOT NULL THEN COALESCE(NULLIF(TRIM(b.batch_number), ''), '0')
          ELSE COALESCE(NULLIF(TRIM(sr.batch_no), ''), 'UNRESOLVED') || ' (Unresolved)'
        END AS batch_no,
        'Available'::text AS stock_category,
        COALESCE(sr.receive_date, sr.created_at::date) AS tx_date,
        'Addition'::text AS type,
        sr.quantity::numeric AS qty,
        ('Sales Return from ' || COALESCE(sr.client_name, 'Client') || ' (Batch: ' || COALESCE(NULLIF(TRIM(sr.batch_no), ''), b.batch_number, '0') || ')') AS description,
        'sales_return'::text AS source
      FROM sales_returns sr
      LEFT JOIN batches b ON b.id = sr.batch_id
      WHERE COALESCE(sr.receive_date, sr.created_at::date) IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM stock_movements sm
          WHERE sm.source_type = 'sales_return' AND sm.source_id = sr.id::text
        )
    )
    SELECT
      id,
      tx_date::text AS date,
      type,
      qty::int AS qty,
      description,
      source,
      batch_id::text AS "batchId",
      batch_no AS "batchNo",
      product_id::text AS "productId",
      product_name AS "productName",
      stock_category AS "stockCategory"
    FROM movements m
    WHERE ${matchSql}
      AND m.tx_date BETWEEN $1::date AND $2::date
    ORDER BY m.tx_date ASC, m.batch_no ASC, m.sort_ts ASC NULLS LAST, m.id ASC
  `;

  const res = await db.query(sql, params);
  return res.rows;
}

module.exports = {
  getDailyExportLedger,
  getLedgerTransactions,
};
