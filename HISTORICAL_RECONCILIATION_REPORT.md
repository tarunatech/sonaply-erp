# Historical Inventory & Challan Reconciliation Report (Read-Only)

**Status:** Read-Only Diagnostic & Triage Playbook  
**Policy Constraints:**
- Do **not** automatically alter historical `batches` stock balances.
- Do **not** backfill or fabricate historical `stock_movements` rows from incomplete legacy state.
- Preserve existing negative-stock behavior (`batches.available_qty < 0` is intentionally permitted by business operations).

---

## 1. Why Current Batch Balances Cannot Prove Historical P/CH Impact Alone

Before the Milestone 2 (`stock_movements`) cutover, stock mutations directly updated mutable aggregate counters (`available_qty`, `display_qty`, `damage_qty`, `hold_qty`) on `batches` rows without writing an append-only ledger:

1. **Cumulative balance overwrite:** Current `batches.*_qty` balances reflect the sum of all historical purchases, sales, edits, cancellations, returns, manual adjustments, and legacy `reconcileAllProductStocks()` runs. A single current number cannot distinguish which specific pre-cutover `P-` or `CH-` cancellation happened once, twice, or was skipped.
2. **Legacy `restored_qty IS NULL` on cancelled challans:** Prior versions of `handleCancelChallanGroup` ran a broad `UPDATE challans SET is_cancelled = TRUE ... WHERE challan_no = $1` after skipping already-cancelled rows, leaving `restored_qty = NULL` or mixed across siblings.
3. **Corrupted pre-cutover `sales.ordered_qty = 0`:** Legacy cancellations overwrote `sales.ordered_qty = 0` and `total_price = 0`. Daily Export previously used `sales.ordered_qty` for `sale_cancel`, hiding actual restorations (for example, `P-3769` where `challans.restored_qty = 2` while `sales.ordered_qty = 0`).
4. **Uncertain P-/CH- historical overlap:** Under normal ERP split fulfillment, `CH-` holds the immediately fulfillable allocation and `P-` holds the shortage draft for the same `sales_id`. However, legacy edits and `PUT /api/pending-orders/group/:groupKey/cancel` could cancel `sales.pending_qty` or duplicate `P-` rows alongside active `CH-` rows. Current batch totals cannot prove without paper/audit-log review whether both or only one row actually modified stock at the time.

Because of these factors, Milestone 2 treats `stock_movements` as authoritative **from cutover forward**, while legacy Daily Export cancellation rows use explicit `challans.restored_qty` (when non-null and `> 0`) and never fabricate missing historical movements.

---

## 2. How Historical Cases Should Be Triaged

When reviewing historical discrepancies (such as `P-3769`, `CH-1374 / P-1323`, `CH-1425 / P-1425`, `CH-1297 / P-1297`, `CH-1022 / CH-1376 / P-0135`, `CH-1416`, or any similar pre-cutover challan pairs):

1. **Do NOT run blind `UPDATE` scripts** setting `restored_qty = quantity` across all `NULL` rows — some `NULL` rows represent already-cancelled duplicates where stock was not restored twice.
2. **Verify against physical count & signed challan slips:** Check `audit_logs` (if present for the period), physical stock count sheets, and customer/challan vouchers.
3. **Classify each case** using the SQL diagnostics below into:
   - **Legacy `ordered_qty = 0` with recorded `restored_qty > 0` (`P-3769` pattern):** Already fixed cleanly in Daily Export reporting by reading `challans.restored_qty`; only restore `sales.ordered_qty` manually if accounting/invoicing reports require original order quantity restoration after confirming signed order slip.
   - **Duplicate active `P-` challans on the same `sales_id`:** Resolve/cancel redundant duplicates manually after confirming with warehouse staff before enabling strict partial unique index `idx_challans_unique_active_p` (note: `milestone2_stock_movements.js` automatically skips creating that index and warns if duplicate active `P-` rows exist).
   - **Physical stock variance vs cumulative ledger:** Resolve only via an explicit physical stock count adjustment (`PUT /api/batches/:id`), which cleanly records a dated `'manual_adjustment'` row in `stock_movements` from today forward without rewriting history.

---

## 3. Read-Only Production / Staging Diagnostic SQL Queries

Run these `SELECT`-only queries via `psql` or a read-only database session. None of these queries modify data.

### Query A — Cancelled Challans With Missing `restored_qty` (`NULL`)

Identifies pre-cutover cancelled challans alongside sibling challans on the same `sales_id` and any audit log context.

```sql
SELECT
  c.id AS challan_id,
  c.challan_no,
  c.sales_id,
  s.order_no,
  c.customer,
  c.product,
  c.batch_no,
  c.quantity AS challan_qty,
  c.restored_qty,
  c.stock_category,
  c.status,
  c.is_cancelled,
  c.cancelled_at,
  s.ordered_qty AS sale_ordered_qty,
  s.delivered_qty AS sale_delivered_qty,
  s.pending_qty AS sale_pending_qty,
  s.status AS sale_status,
  (
    SELECT COUNT(*)
    FROM challans sib
    WHERE sib.sales_id = c.sales_id
      AND sib.is_cancelled = TRUE
  ) AS cancelled_siblings_on_sale
FROM challans c
LEFT JOIN sales s ON s.id = c.sales_id
WHERE c.is_cancelled = TRUE
  AND c.restored_qty IS NULL
ORDER BY COALESCE(c.cancelled_at, c.updated_at, c.created_at) DESC NULLS LAST,
         c.challan_no ASC;
```

### Query B — Cancelled Challans With Recorded `restored_qty > 0` Whose Parent `sales.ordered_qty` Is `0` or Understated (`P-3769` Pattern)

```sql
WITH challan_totals AS (
  SELECT
    sales_id,
    COALESCE(SUM(CASE WHEN status = 'Delivered' AND is_cancelled = FALSE THEN quantity ELSE 0 END), 0) AS active_delivered_sum,
    COALESCE(SUM(CASE WHEN status != 'Delivered' AND is_cancelled = FALSE THEN quantity ELSE 0 END), 0) AS active_open_sum,
    COALESCE(SUM(CASE WHEN is_cancelled = TRUE THEN COALESCE(restored_qty, 0) ELSE 0 END), 0) AS recorded_restored_sum,
    STRING_AGG(DISTINCT challan_no, ', ' ORDER BY challan_no) AS challan_numbers
  FROM challans
  WHERE sales_id IS NOT NULL
  GROUP BY sales_id
)
SELECT
  s.id AS sales_id,
  s.order_no,
  s.customer,
  s.product,
  s.batch_no,
  s.order_date,
  s.status AS sale_status,
  s.ordered_qty,
  s.delivered_qty,
  s.pending_qty,
  ct.challan_numbers,
  ct.active_delivered_sum,
  ct.active_open_sum,
  ct.recorded_restored_sum
FROM sales s
JOIN challan_totals ct ON ct.sales_id = s.id
WHERE ct.recorded_restored_sum > 0
  AND (
    s.ordered_qty = 0
    OR s.ordered_qty < (ct.active_delivered_sum + ct.active_open_sum + ct.recorded_restored_sum)
  )
ORDER BY s.order_date DESC NULLS LAST, s.order_no ASC;
```

### Query C — Overlapping Active `P-` Draft Challans Check (Required Before `idx_challans_unique_active_p`)

Checks whether any `sales_id` currently has multiple active (non-cancelled, non-delivered) `P-` rows.

```sql
SELECT
  sales_id,
  COUNT(*) AS active_p_count,
  STRING_AGG(challan_no || ' (qty=' || quantity || ')', ', ' ORDER BY created_at, id) AS active_p_rows
FROM challans
WHERE challan_no LIKE 'P-%'
  AND is_cancelled = FALSE
  AND status != 'Delivered'
  AND sales_id IS NOT NULL
GROUP BY sales_id
HAVING COUNT(*) > 1
ORDER BY active_p_count DESC;
```

### Query D — Overlapping Active `CH-` and `P-` Pairs Exceeding `sales.ordered_qty`

Finds active or mixed orders where combined active challan quantities exceed `sales.ordered_qty`.

```sql
SELECT
  s.id AS sales_id,
  s.order_no,
  s.customer,
  s.product,
  s.batch_no,
  s.ordered_qty,
  s.delivered_qty,
  s.pending_qty,
  s.status AS sale_status,
  COALESCE(SUM(c.quantity) FILTER (WHERE c.is_cancelled = FALSE), 0) AS total_active_challan_qty,
  STRING_AGG(
    c.challan_no || ':' || c.status || '(qty=' || c.quantity || ',cancelled=' || c.is_cancelled || ',restored=' || COALESCE(c.restored_qty::text, 'NULL') || ')',
    ' | ' ORDER BY c.created_at, c.id
  ) AS challan_breakdown
FROM sales s
JOIN challans c ON c.sales_id = s.id
GROUP BY s.id, s.order_no, s.customer, s.product, s.batch_no, s.ordered_qty, s.delivered_qty, s.pending_qty, s.status
HAVING COALESCE(SUM(c.quantity) FILTER (WHERE c.is_cancelled = FALSE), 0) > COALESCE(s.ordered_qty, 0)
ORDER BY s.order_date DESC NULLS LAST;
```

### Query E — Physical vs Ledger Batch Discrepancy Inspection (`isMismatch` Candidate List)

Compares current `batches` stock (`available + display + damage + hold`) against pre-cutover + `stock_movements` cumulative closing balance per batch.

```sql
WITH batch_purchase_totals AS (
  SELECT batch_id, COALESCE(SUM(quantity), 0)::numeric AS purchased_total
  FROM purchases
  WHERE batch_id IS NOT NULL
  GROUP BY batch_id
),
movements AS (
  SELECT
    sm.batch_id,
    CASE WHEN sm.movement_type = 'IN' THEN sm.quantity::numeric ELSE -sm.quantity::numeric END AS delta
  FROM stock_movements sm
  WHERE sm.stock_category != 'Hold'

  UNION ALL

  SELECT b.id AS batch_id, GREATEST(0, COALESCE(b.quantity, 0)::numeric - COALESCE(bpt.purchased_total, 0)) AS delta
  FROM batches b
  LEFT JOIN batch_purchase_totals bpt ON bpt.batch_id = b.id
  WHERE b.date IS NOT NULL
    AND GREATEST(0, COALESCE(b.quantity, 0)::numeric - COALESCE(bpt.purchased_total, 0)) > 0
    AND NOT EXISTS (SELECT 1 FROM stock_movements sm WHERE sm.source_type = 'batch_initial' AND sm.source_id = b.id::text)

  UNION ALL

  SELECT p.batch_id, p.quantity::numeric AS delta
  FROM purchases p
  WHERE p.batch_id IS NOT NULL AND p.date IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM stock_movements sm WHERE sm.source_type = 'purchase' AND sm.source_id = p.id::text)

  UNION ALL

  SELECT s.batch_id, -s.ordered_qty::numeric AS delta
  FROM sales s
  WHERE s.batch_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM stock_movements sm WHERE sm.source_type = 'sale_create' AND sm.source_id = s.id::text)

  UNION ALL

  SELECT COALESCE(c.batch_id, s.batch_id) AS batch_id, c.restored_qty::numeric AS delta
  FROM challans c
  LEFT JOIN sales s ON s.id = c.sales_id
  WHERE c.is_cancelled = TRUE
    AND c.restored_qty IS NOT NULL
    AND c.restored_qty > 0
    AND NOT EXISTS (
      SELECT 1 FROM stock_movements sm
      WHERE sm.source_id = c.id::text
        AND sm.source_type IN ('challan_cancel_restore', 'pending_cancel_restore', 'challan_delete_restore')
    )

  UNION ALL

  SELECT sr.batch_id, sr.quantity::numeric AS delta
  FROM sales_returns sr
  WHERE sr.batch_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM stock_movements sm WHERE sm.source_type = 'sales_return' AND sm.source_id = sr.id::text)
),
ledger_totals AS (
  SELECT batch_id, COALESCE(SUM(delta), 0)::numeric AS expected_closing
  FROM movements
  WHERE batch_id IS NOT NULL
  GROUP BY batch_id
)
SELECT
  b.id AS batch_id,
  b.product_name,
  b.batch_number,
  COALESCE(lt.expected_closing, 0) AS ledger_expected_closing,
  (COALESCE(b.available_qty, 0) + COALESCE(b.display_qty, 0) + COALESCE(b.damage_qty, 0) + COALESCE(b.hold_qty, 0))::numeric AS current_total_on_hand,
  (COALESCE(lt.expected_closing, 0) - (COALESCE(b.available_qty, 0) + COALESCE(b.display_qty, 0) + COALESCE(b.damage_qty, 0) + COALESCE(b.hold_qty, 0)))::numeric AS discrepancy
FROM batches b
LEFT JOIN ledger_totals lt ON lt.batch_id = b.id
WHERE COALESCE(lt.expected_closing, 0) != (COALESCE(b.available_qty, 0) + COALESCE(b.display_qty, 0) + COALESCE(b.damage_qty, 0) + COALESCE(b.hold_qty, 0))
ORDER BY ABS(COALESCE(lt.expected_closing, 0) - (COALESCE(b.available_qty, 0) + COALESCE(b.display_qty, 0) + COALESCE(b.damage_qty, 0) + COALESCE(b.hold_qty, 0))) DESC;
```
