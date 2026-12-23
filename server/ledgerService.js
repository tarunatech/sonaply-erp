const db = require("./db");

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
  const todayStr = new Date().toISOString().slice(0, 10);
  const isHistoricalEnd = endDate < todayStr;

  const params = [startDate, endDate];
  let filterSql = "";

  if (category && category !== "all") {
    params.push(category.trim().toLowerCase());
    filterSql += ` AND LOWER(TRIM(category)) = $${params.length}`;
  }

  if (search && search.trim()) {
    params.push(`%${search.trim().toLowerCase()}%`);
    filterSql += ` AND (LOWER(product_name) LIKE $${params.length} OR LOWER(COALESCE(batch_no, '')) LIKE $${params.length})`;
  }

  // Unified movement CTEs keyed by permanent batch_id (and unresolved NULL batch_id separately)
  const baseCtes = `
    WITH batch_purchase_totals AS (
      SELECT batch_id, COALESCE(SUM(quantity), 0)::numeric AS purchased_total
      FROM purchases
      WHERE batch_id IS NOT NULL
      GROUP BY batch_id
    ),
    movements AS (
      -- 1. Purchases linked to a permanent batch_id
      SELECT
        b.id AS batch_id,
        COALESCE(b.product_id, p.product_id) AS product_id,
        b.product_name,
        b.batch_number AS batch_no,
        b.category,
        p.date::date AS tx_date,
        p.quantity::numeric AS add_qty,
        0::numeric AS sub_qty,
        'purchase'::text AS source,
        ('+' || p.quantity::text) AS seq_token
      FROM purchases p
      JOIN batches b ON b.id = p.batch_id
      WHERE p.date IS NOT NULL

      UNION ALL

      -- 2. Unresolved purchases (batch_id IS NULL) - kept separate, never merged into another batch
      SELECT
        NULL::uuid AS batch_id,
        p.product_id,
        p.product_name,
        COALESCE(NULLIF(TRIM(p.batch_number), ''), 'UNRESOLVED') || ' (Unresolved)' AS batch_no,
        p.category,
        p.date::date AS tx_date,
        p.quantity::numeric AS add_qty,
        0::numeric AS sub_qty,
        'purchase_unresolved'::text AS source,
        ('+' || p.quantity::text) AS seq_token
      FROM purchases p
      WHERE p.batch_id IS NULL AND p.date IS NOT NULL

      UNION ALL

      -- 3. Manual initial batch stock (batches.quantity - linked purchases) on batch creation date
      SELECT
        b.id AS batch_id,
        b.product_id,
        b.product_name,
        b.batch_number AS batch_no,
        b.category,
        b.date::date AS tx_date,
        GREATEST(0, COALESCE(b.quantity, 0)::numeric - COALESCE(bpt.purchased_total, 0)) AS add_qty,
        0::numeric AS sub_qty,
        'batch'::text AS source,
        ('+' || GREATEST(0, COALESCE(b.quantity, 0)::numeric - COALESCE(bpt.purchased_total, 0))::text) AS seq_token
      FROM batches b
      LEFT JOIN batch_purchase_totals bpt ON bpt.batch_id = b.id
      WHERE b.date IS NOT NULL
        AND GREATEST(0, COALESCE(b.quantity, 0)::numeric - COALESCE(bpt.purchased_total, 0)) > 0

      UNION ALL

      -- 4. Sales deductions on order_date (authoritative deduction; challans do NOT deduct again)
      SELECT
        s.batch_id,
        COALESCE(b.product_id, s.product_id) AS product_id,
        COALESCE(b.product_name, s.product) AS product_name,
        COALESCE(b.batch_number, NULLIF(TRIM(s.batch_no), ''), 'UNRESOLVED') AS batch_no,
        COALESCE(b.category, s.category) AS category,
        COALESCE(s.order_date, s.estimated_delivery_date, s.created_at::date) AS tx_date,
        0::numeric AS add_qty,
        s.ordered_qty::numeric AS sub_qty,
        'sale'::text AS source,
        ('-' || s.ordered_qty::text) AS seq_token
      FROM sales s
      LEFT JOIN batches b ON b.id = s.batch_id
      WHERE COALESCE(s.order_date, s.estimated_delivery_date, s.created_at::date) IS NOT NULL

      UNION ALL

      -- 5. Cancelled sales restoration on cancellation/update date
      SELECT
        s.batch_id,
        COALESCE(b.product_id, s.product_id) AS product_id,
        COALESCE(b.product_name, s.product) AS product_name,
        COALESCE(b.batch_number, NULLIF(TRIM(s.batch_no), ''), 'UNRESOLVED') AS batch_no,
        COALESCE(b.category, s.category) AS category,
        COALESCE(s.updated_at::date, s.order_date, s.created_at::date) AS tx_date,
        s.ordered_qty::numeric AS add_qty,
        0::numeric AS sub_qty,
        'sale_cancel'::text AS source,
        ('+' || s.ordered_qty::text) AS seq_token
      FROM sales s
      LEFT JOIN batches b ON b.id = s.batch_id
      WHERE s.status = 'Cancelled'
        AND COALESCE(s.updated_at::date, s.order_date, s.created_at::date) IS NOT NULL

      UNION ALL

      -- 6. Sales returns restoration on receive_date
      SELECT
        sr.batch_id,
        COALESCE(b.product_id, sr.product_id) AS product_id,
        COALESCE(b.product_name, sr.product_name) AS product_name,
        COALESCE(b.batch_number, NULLIF(TRIM(sr.batch_no), ''), 'UNRESOLVED') AS batch_no,
        COALESCE(b.category, 'Standard') AS category,
        COALESCE(sr.receive_date, sr.created_at::date) AS tx_date,
        sr.quantity::numeric AS add_qty,
        0::numeric AS sub_qty,
        'sales_return'::text AS source,
        ('+' || sr.quantity::text) AS seq_token
      FROM sales_returns sr
      LEFT JOIN batches b ON b.id = sr.batch_id
      WHERE COALESCE(sr.receive_date, sr.created_at::date) IS NOT NULL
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
          (ARRAY_AGG(batch_number ORDER BY date DESC NULLS LAST, id DESC))[1] AS latest_batch_no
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
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'sales_return' THEN m.add_qty ELSE 0 END)::numeric AS period_returns,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'sale_cancel' THEN m.add_qty ELSE 0 END)::numeric AS period_cancel_restored,
          STRING_AGG(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date THEN m.seq_token END, ' ' ORDER BY m.tx_date ASC) AS sequence,
          BOOL_OR(m.batch_id IS NULL) AS has_unresolved,
          (ARRAY_AGG(m.batch_no ORDER BY m.tx_date DESC NULLS LAST))[1] AS fallback_batch_no
        FROM movements m
        GROUP BY 1
      ),
      combined AS (
        SELECT
          COALESCE(a.product_id, bc.product_id) AS product_id,
          NULL::uuid AS batch_id,
          COALESCE(bc.product_name, a.product_name) AS product_name,
          COALESCE(bc.latest_batch_no, a.fallback_batch_no, '0') AS batch_no,
          COALESCE(bc.category, a.category, 'Standard') AS category,
          COALESCE(bc.is_dead_stock, FALSE) AS is_dead_stock,
          COALESCE(bc.is_nil, FALSE) AS is_nil,
          COALESCE(bc.is_cancelled, FALSE) AS is_cancelled,
          COALESCE(a.opening_stock, 0)::numeric AS opening_stock,
          COALESCE(a.period_additions, 0)::numeric AS total_additions,
          COALESCE(a.period_subtractions, 0)::numeric AS total_subtractions,
          COALESCE(a.period_purchased, 0)::numeric AS purchased_qty,
          COALESCE(a.period_returns, 0)::numeric AS sales_return_qty,
          COALESCE(a.period_cancel_restored, 0)::numeric AS cancel_restored_qty,
          (COALESCE(a.period_additions, 0) - COALESCE(a.period_subtractions, 0))::numeric AS net_change,
          (COALESCE(a.opening_stock, 0) + COALESCE(a.period_additions, 0) - COALESCE(a.period_subtractions, 0))::numeric AS closing_stock,
          COALESCE(bc.current_physical, 0)::numeric AS current_physical,
          COALESCE(bc.current_hold, 0)::numeric AS current_hold,
          COALESCE(bc.current_display, 0)::numeric AS current_display,
          COALESCE(bc.current_damage, 0)::numeric AS current_damage,
          COALESCE(NULLIF(a.sequence, ''), '-') AS sequence,
          COALESCE(a.has_unresolved, FALSE) AS is_unresolved
        FROM agg a
        FULL OUTER JOIN batch_current bc ON bc.prod_key = a.prod_key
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
          COALESCE(m.batch_id::text, 'UNRESOLVED:' || LOWER(TRIM(m.product_name)) || ':' || LOWER(TRIM(COALESCE(m.batch_no, '')))) AS group_key,
          MAX(m.product_id::text) AS product_id,
          MIN(m.product_name) AS product_name,
          MIN(m.batch_no) AS batch_no,
          MIN(m.category) AS category,
          SUM(CASE WHEN m.tx_date < $1::date THEN m.add_qty - m.sub_qty ELSE 0 END)::numeric AS opening_stock,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date THEN m.add_qty ELSE 0 END)::numeric AS period_additions,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date THEN m.sub_qty ELSE 0 END)::numeric AS period_subtractions,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source IN ('purchase', 'purchase_unresolved', 'batch') THEN m.add_qty ELSE 0 END)::numeric AS period_purchased,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'sales_return' THEN m.add_qty ELSE 0 END)::numeric AS period_returns,
          SUM(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date AND m.source = 'sale_cancel' THEN m.add_qty ELSE 0 END)::numeric AS period_cancel_restored,
          STRING_AGG(CASE WHEN m.tx_date BETWEEN $1::date AND $2::date THEN m.seq_token END, ' ' ORDER BY m.tx_date ASC) AS sequence
        FROM movements m
        GROUP BY 1, 2
      ),
      combined AS (
        SELECT
          COALESCE(b.product_id::text, a.product_id) AS product_id,
          b.id AS batch_id,
          COALESCE(b.product_name, a.product_name) AS product_name,
          COALESCE(b.batch_number, a.batch_no, '0') AS batch_no,
          COALESCE(b.category, a.category, 'Standard') AS category,
          COALESCE(b.is_dead_stock, FALSE) AS is_dead_stock,
          COALESCE(b.is_nil, FALSE) AS is_nil,
          COALESCE(b.is_cancelled, FALSE) AS is_cancelled,
          COALESCE(a.opening_stock, 0)::numeric AS opening_stock,
          COALESCE(a.period_additions, 0)::numeric AS total_additions,
          COALESCE(a.period_subtractions, 0)::numeric AS total_subtractions,
          COALESCE(a.period_purchased, 0)::numeric AS purchased_qty,
          COALESCE(a.period_returns, 0)::numeric AS sales_return_qty,
          COALESCE(a.period_cancel_restored, 0)::numeric AS cancel_restored_qty,
          (COALESCE(a.period_additions, 0) - COALESCE(a.period_subtractions, 0))::numeric AS net_change,
          (COALESCE(a.opening_stock, 0) + COALESCE(a.period_additions, 0) - COALESCE(a.period_subtractions, 0))::numeric AS closing_stock,
          (COALESCE(b.available_qty, 0) + COALESCE(b.display_qty, 0) + COALESCE(b.damage_qty, 0))::numeric AS current_physical,
          COALESCE(b.hold_qty, 0)::numeric AS current_hold,
          COALESCE(b.display_qty, 0)::numeric AS current_display,
          COALESCE(b.damage_qty, 0)::numeric AS current_damage,
          COALESCE(NULLIF(a.sequence, ''), '-') AS sequence,
          (b.id IS NULL) AS is_unresolved
        FROM batches b
        FULL OUTER JOIN agg a ON a.batch_id = b.id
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

    return {
      productId: r.product_id || null,
      batchId: r.batch_id || null,
      productName: r.product_name,
      batchNo: r.batch_no,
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
      salesReturnQty: Number(r.sales_return_qty || 0),
      cancelRestoredQty: Number(r.cancel_restored_qty || 0),
      currentDisplay: isHistoricalEnd ? 0 : currentDisplay,
      currentDamage: isHistoricalEnd ? 0 : currentDamage,
      netChange,
      expectedClosing: closingStock,
      isMismatch: false,
      discrepancy: 0,
      sequence: r.sequence || "-",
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

  const sql = `
    WITH batch_purchase_totals AS (
      SELECT batch_id, COALESCE(SUM(quantity), 0)::numeric AS purchased_total
      FROM purchases
      WHERE batch_id IS NOT NULL
      GROUP BY batch_id
    ),
    movements AS (
      SELECT
        p.id::text AS id,
        p.batch_id,
        COALESCE(b.product_id, p.product_id) AS product_id,
        COALESCE(b.product_name, p.product_name) AS product_name,
        p.date::date AS tx_date,
        'Addition'::text AS type,
        p.quantity::numeric AS qty,
        ('Purchase from ' || COALESCE(p.supplier_name, 'Supplier') || ' (Batch: ' || COALESCE(NULLIF(TRIM(p.batch_number), ''), b.batch_number, '0') || ')') AS description,
        'purchase'::text AS source
      FROM purchases p
      LEFT JOIN batches b ON b.id = p.batch_id
      WHERE p.date IS NOT NULL

      UNION ALL

      SELECT
        ('batch-init-' || b.id::text) AS id,
        b.id AS batch_id,
        b.product_id,
        b.product_name,
        b.date::date AS tx_date,
        'Addition'::text AS type,
        GREATEST(0, COALESCE(b.quantity, 0)::numeric - COALESCE(bpt.purchased_total, 0)) AS qty,
        ('Initial / Manual Stock Entry (Batch: ' || COALESCE(
          (SELECT brh.old_batch_number FROM batch_rename_history brh WHERE brh.batch_id = b.id ORDER BY brh.changed_at ASC LIMIT 1),
          NULLIF(TRIM(b.batch_number), ''),
          '0'
        ) || ')') AS description,
        'batch'::text AS source
      FROM batches b
      LEFT JOIN batch_purchase_totals bpt ON bpt.batch_id = b.id
      WHERE b.date IS NOT NULL
        AND GREATEST(0, COALESCE(b.quantity, 0)::numeric - COALESCE(bpt.purchased_total, 0)) > 0

      UNION ALL

      SELECT
        s.id::text AS id,
        s.batch_id,
        COALESCE(b.product_id, s.product_id) AS product_id,
        COALESCE(b.product_name, s.product) AS product_name,
        COALESCE(s.order_date, s.estimated_delivery_date, s.created_at::date) AS tx_date,
        'Subtraction'::text AS type,
        s.ordered_qty::numeric AS qty,
        ('Sale to ' || COALESCE(s.customer, 'Customer') || ' (Order: ' || COALESCE(s.order_no, 'N/A') || ', Batch: ' || COALESCE(NULLIF(TRIM(s.batch_no), ''), b.batch_number, '0') || ', Status: ' || COALESCE(s.status, 'Pending') || ')') AS description,
        'sale'::text AS source
      FROM sales s
      LEFT JOIN batches b ON b.id = s.batch_id
      WHERE COALESCE(s.order_date, s.estimated_delivery_date, s.created_at::date) IS NOT NULL

      UNION ALL

      SELECT
        ('cancel-' || s.id::text) AS id,
        s.batch_id,
        COALESCE(b.product_id, s.product_id) AS product_id,
        COALESCE(b.product_name, s.product) AS product_name,
        COALESCE(s.updated_at::date, s.order_date, s.created_at::date) AS tx_date,
        'Addition'::text AS type,
        s.ordered_qty::numeric AS qty,
        ('Cancelled Sale Restored: ' || COALESCE(s.customer, 'Customer') || ' (Order: ' || COALESCE(s.order_no, 'N/A') || ', Batch: ' || COALESCE(NULLIF(TRIM(s.batch_no), ''), b.batch_number, '0') || ')') AS description,
        'sale_cancel'::text AS source
      FROM sales s
      LEFT JOIN batches b ON b.id = s.batch_id
      WHERE s.status = 'Cancelled'
        AND COALESCE(s.updated_at::date, s.order_date, s.created_at::date) IS NOT NULL

      UNION ALL

      SELECT
        sr.id::text AS id,
        sr.batch_id,
        COALESCE(b.product_id, sr.product_id) AS product_id,
        COALESCE(b.product_name, sr.product_name) AS product_name,
        COALESCE(sr.receive_date, sr.created_at::date) AS tx_date,
        'Addition'::text AS type,
        sr.quantity::numeric AS qty,
        ('Sales Return from ' || COALESCE(sr.client_name, 'Client') || ' (Batch: ' || COALESCE(NULLIF(TRIM(sr.batch_no), ''), b.batch_number, '0') || ')') AS description,
        'sales_return'::text AS source
      FROM sales_returns sr
      LEFT JOIN batches b ON b.id = sr.batch_id
      WHERE COALESCE(sr.receive_date, sr.created_at::date) IS NOT NULL
    )
    SELECT id, tx_date::text AS date, type, qty::int AS qty, description, source
    FROM movements m
    WHERE ${matchSql}
      AND m.tx_date BETWEEN $1::date AND $2::date
    ORDER BY m.tx_date ASC, m.id ASC
  `;

  const res = await db.query(sql, params);
  return res.rows;
}

module.exports = {
  getDailyExportLedger,
  getLedgerTransactions,
};
