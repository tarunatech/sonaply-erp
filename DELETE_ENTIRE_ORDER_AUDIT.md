# Sonaply ERP — Read-Only Audit: Delete Entire Sales Order

**Date:** 2026-12-24  
**Mode:** Strictly Read-Only Code & Schema Audit (no source edits, no migrations, no database writes)  
**Subject:** `Delete Entire Order` workflow & `ORD-MY1J2UQ9` / `CH-0190` post-cancellation deletion analysis

---

## 1. Executive Summary

Deleting an already-cancelled, single-item, **post-cutover** order without prior sales returns (such as the reported `ORD-MY1J2UQ9` / `CH-0190` test case) appears clean on the UI: `DELETE /api/sales/:id` skips cancelled challans (`is_cancelled = FALSE`), hard-deletes the `challans` and `sales` rows, leaves `stock_movements` intact, and does not change batch `available_qty` or trigger extra Daily Export entries.

However, source-code and schema inspection establishes that **Delete Entire Order is UNSAFE** across security, multi-item atomicity, database foreign keys, pre-cutover ledger accounting, and sales-return allocation tracking:

1. **Zero Backend Authorization (CRITICAL):** Admin password validation (`password !== 'admin'`) exists **only in browser JavaScript** ([src/pages/SalesPage.tsx](file:///e:/Codes/sonaply-erp/src/pages/SalesPage.tsx#L961-L965)). `DELETE /api/sales/:id` ([server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L4004-L4089)) has no authentication, session/JWT verification, role check, or password verification.
2. **Destruction of Return-Allocation Accounting & Double Deduction of `sales_returns` (CRITICAL):** `DELETE /api/sales/:id` hard-deletes `challans` rows (including `is_cancelled = TRUE` rows whose `quantity - COALESCE(restored_qty, quantity)` records returns already absorbed) while leaving `sales_returns` rows intact. Subsequent cancellations or deletions for the same customer/product/batch re-subtract the same `sales_returns` quantity, **permanently under-restoring stock**. Even within a single multi-challan `Delivered` order, the `for` loop in `DELETE /api/sales/:id` subtracts the same unapplied returns from every `Delivered` challan row, and uses un-normalized exact string matching (`client_name = $1 ... batch_no = $3`).
3. **Non-Atomic Multi-Item Order Deletion (HIGH):** `handleDelete` loops in parallel on the frontend (`Promise.all(group.items.map(item => deleteSale(item.id)))`, [src/pages/SalesPage.tsx](file:///e:/Codes/sonaply-erp/src/pages/SalesPage.tsx#L969)) because there is no group-level `DELETE /api/orders/group/:orderNo` endpoint. Partial failure deletes some order lines while leaving others intact.
4. **Hard Foreign-Key Deletion Blocker on `batch_rename_history` (HIGH):** `batch_rename_history.consumed_sale_id UUID REFERENCES sales(id)` ([server/schema.sql](file:///e:/Codes/sonaply-erp/server/schema.sql#L169)) has no `ON DELETE SET NULL`. Any order that consumed a batch-rename notification ([server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L2989), [L3203](file:///e:/Codes/sonaply-erp/server/index.js#L3203), [L9740-L9751](file:///e:/Codes/sonaply-erp/server/index.js#L9740-L9751)) fails `DELETE /api/sales/:id` with PostgreSQL FK violation `23503` (HTTP 500), leaving multi-line orders partially deleted.
5. **Pre-Cutover Cancelled Order Deletion Creates Phantom Stock in Daily Export (HIGH):** If an order was created pre-cutover (no `sale_create` in `stock_movements`, relying on Branch 4 `FROM sales s`) and cancelled post-cutover (`challan_cancel_restore` in `stock_movements`), deleting the order erases the `-ordered_qty` side (Branch 4) while keeping the `+restored_qty` `challan_cancel_restore` movement in Branch 0 — inflating Daily Export closing stock by `+ordered_qty`.

**Final Verdict:** **UNSAFE**

---

## 2. Exact Frontend-to-Backend Execution Flow

1. **UI Trigger:** In Sales History, each grouped order row renders a trash icon button (`title="Delete Sale Order"`) calling `onClick={() => handleDelete(group)}` ([src/pages/SalesPage.tsx](file:///e:/Codes/sonaply-erp/src/pages/SalesPage.tsx#L2619)).
   - `group` comes from `groupedSales` ([src/pages/SalesPage.tsx](file:///e:/Codes/sonaply-erp/src/pages/SalesPage.tsx#L728-L743)), which filters `allGroupedSales` ([src/pages/SalesPage.tsx](file:///e:/Codes/sonaply-erp/src/pages/SalesPage.tsx#L682-L726)) — meaning `group.items` contains **all** `sales` rows for `orderNo`, even when product search is active.
2. **Client-Side Password Prompt & Confirmation (`handleDelete`, [src/pages/SalesPage.tsx](file:///e:/Codes/sonaply-erp/src/pages/SalesPage.tsx#L961-L975)):**
   - Prompts via `window.prompt("Please enter admin password to delete entire order:")`.
   - Compares strictly against hardcoded literal `'admin'` (`if (password !== 'admin')`). (Notice seeded admin DB password in [server/schema.sql](file:///e:/Codes/sonaply-erp/server/schema.sql#L206) is `'admin123'`; this client check neither consults the DB user nor matches the DB password.)
   - Prompts `window.confirm("Delete order ${group.orderNo}? Associated items and challans will also be deleted.")`.
3. **API Dispatch ([src/lib/store.ts](file:///e:/Codes/sonaply-erp/src/lib/store.ts#L197-L220), [L716-L717](file:///e:/Codes/sonaply-erp/src/lib/store.ts#L716-L717)):**
   - Frontend executes `await Promise.all(group.items.map((item: any) => deleteSale(item.id)))`.
   - `deleteSale(id)` calls `request('/sales/${id}', { method: "DELETE" })`.
   - `request()` attaches `Content-Type: application/json` plus unauthenticated metadata headers `x-user-id`, `x-username`, `x-user-role` read from `localStorage.getItem("erp_currentUser")` ([src/lib/store.ts](file:///e:/Codes/sonaply-erp/src/lib/store.ts#L198-L206), [L1043-L1049](file:///e:/Codes/sonaply-erp/src/lib/store.ts#L1043-L1049)). No bearer token, cookie, or admin password is sent.
4. **Post-Response UI Handling:**
   - **Not optimistic:** `refreshSales()` and success toast run only after `Promise.all` resolves ([src/pages/SalesPage.tsx](file:///e:/Codes/sonaply-erp/src/pages/SalesPage.tsx#L969-L971)).
   - **Failure gap:** On `catch`, shows a destructive toast **without** calling `refreshSales()` (so if 1 of 2 items was already deleted before the other failed, the UI remains stale until manual refresh), and **never** dispatches `window.dispatchEvent(new CustomEvent('erp-stock-updated'))` after success (unlike `handleEditSave` at [src/pages/SalesPage.tsx](file:///e:/Codes/sonaply-erp/src/pages/SalesPage.tsx#L989) or `DailyExport.tsx` at [src/pages/DailyExport.tsx](file:///e:/Codes/sonaply-erp/src/pages/DailyExport.tsx#L1645)).
5. **Secondary Callers of `deleteSale`:**
   - Hold conversion rollback in [src/pages/SalesPage.tsx](file:///e:/Codes/sonaply-erp/src/pages/SalesPage.tsx#L1296-L1298) (`await deleteSale(sId).catch(() => {})`).
   - Ledger transaction delete in [src/pages/DailyExport.tsx](file:///e:/Codes/sonaply-erp/src/pages/DailyExport.tsx#L1606-L1636) (`password !== "admin"`, calling `await deleteSale(t.id)` when `t.source === "sale"` — note that for post-cutover movements returned by `getLedgerTransactions`, `t.id` is `sm.id` (`stock_movements.id`), **not** `sales.id`, causing `DELETE /api/sales/:id` to match 0 rows and silently succeed without deleting anything).

---

## 3. Files and Functions Inspected

| File | Symbol / Scope | Purpose Inspected |
|---|---|---|
| [src/pages/SalesPage.tsx](file:///e:/Codes/sonaply-erp/src/pages/SalesPage.tsx#L682-L743) | `allGroupedSales`, `groupedSales` | Order grouping & filter independence |
| [src/pages/SalesPage.tsx](file:///e:/Codes/sonaply-erp/src/pages/SalesPage.tsx#L961-L975), [L2619](file:///e:/Codes/sonaply-erp/src/pages/SalesPage.tsx#L2619) | `handleDelete`, Delete button | Client password prompt, `Promise.all` loop, UI refresh |
| [src/pages/SalesPage.tsx](file:///e:/Codes/sonaply-erp/src/pages/SalesPage.tsx#L1296-L1298) | Convert-to-hold cleanup | `deleteSale` error swallowing |
| [src/pages/DailyExport.tsx](file:///e:/Codes/sonaply-erp/src/pages/DailyExport.tsx#L1606-L1657) | `handleDeleteTransaction` | Secondary caller of `deleteSale` |
| [src/lib/store.ts](file:///e:/Codes/sonaply-erp/src/lib/store.ts#L197-L220), [L716-L717](file:///e:/Codes/sonaply-erp/src/lib/store.ts#L716-L717), [L1043-L1049](file:///e:/Codes/sonaply-erp/src/lib/store.ts#L1043-L1049) | `request`, `deleteSale`, `getCurrentUser` | Request headers, auth, error handling |
| [server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L17-L21), [L405-L443](file:///e:/Codes/sonaply-erp/server/index.js#L405-L443) | Express app setup, `POST /api/login` | Auth middleware & login contract |
| [server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L825-L910) | `GET /api/batches` (`soldFormula`) | Stock List `Sold` / `Available` computation |
| [server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L4004-L4089) | `app.delete("/api/sales/:id")` | Backend deletion, locking, return deduction, cleanup |
| [server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L7086-L7175), [L8490-L8575](file:///e:/Codes/sonaply-erp/server/index.js#L8490-L8575) | `handleCancelChallanGroup`, `DELETE /api/challans/:id` | Contrast return matching & cancellation preservation |
| [server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L9740-L9751) | `consumeBatchUpdateNotifications` | `batch_rename_history.consumed_sale_id` writer |
| [server/auditLogger.js](file:///e:/Codes/sonaply-erp/server/auditLogger.js#L49-L116) | `resolveActor`, `logAudit` | Header trust model & deleted data logging |
| [server/stockService.js](file:///e:/Codes/sonaply-erp/server/stockService.js#L312-L500) | `restoreStock` | Batch resolution, idempotency, negative stock rebalance, movement inserts |
| [server/ledgerService.js](file:///e:/Codes/sonaply-erp/server/ledgerService.js#L25-L278), [L525-L738](file:///e:/Codes/sonaply-erp/server/ledgerService.js#L525-L738) | `getDailyExportLedger`, `getLedgerTransactions` | Branch 0 vs Branch 4/5a/5b interactions after deletion |
| [server/schema.sql](file:///e:/Codes/sonaply-erp/server/schema.sql#L55-L207), [server/migrate.js](file:///e:/Codes/sonaply-erp/server/migrate.js#L850-L888) | DDL & migrations | Tables, FKs, `ON DELETE` clauses, indexes |

---

## 4. Database Tables Affected by `DELETE /api/sales/:id`

| Table | Direct Operation | Indirect / Referential Impact |
|---|---|---|
| `sales` | `SELECT ... FOR UPDATE`, then `DELETE FROM sales WHERE id = $1` | Row permanently removed (`ordered_qty`, `delivered_qty`, `cancelled_qty`, `pending_qty`, pricing, timestamps lost from table) |
| `challans` | `SELECT ... WHERE sales_id = $1 AND is_cancelled = FALSE FOR UPDATE`, then `DELETE FROM challans WHERE sales_id = $1` | **All** challans (`Delivered`, `Confirmed`, `Pending`, **and `Cancelled` / `is_cancelled = TRUE`**) permanently deleted |
| `batches` | `UPDATE batches SET "<col>" = "<col>" + qty` via `restoreStock()` (and possibly `resolveNegativeStock()` transfers) | Only incremented for non-cancelled challans when `restoreQty > 0` |
| `stock_movements` | `INSERT` (`source_type = 'sale_delete_restore'`, `source_id = sales.id`) only when `restoreQty > 0`; existing rows untouched | Previously recorded `sale_create`, `order_group_edit_*`, `challan_cancel_restore` rows remain with dangling `source_id` references |
| `audit_logs` | `INSERT` (`action = 'DELETE'`, `module = 'sales'`, `old_data = deletedSale`) | Logs deleted `sales` row JSONB; does **not** snapshot the deleted `challans` rows (`old_data` omits `challans`) |
| `sales_returns` | **Read-only (`SELECT`)** during `Delivered` challan restore calculation | Return rows remain untouched, but prior `is_cancelled = TRUE` absorption proof in `challans` is deleted |
| `batch_rename_history` | Untouched by `DELETE /api/sales/:id` | FK `consumed_sale_id UUID REFERENCES sales(id)` (no `ON DELETE`) **blocks deletion (`23503`)** if referenced |

---

## 5. Actual Deletion Sequence (`DELETE /api/sales/:id`)

Inside `db.withTransaction(async (client) => ...)` ([server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L4009-L4068)):

1. Lock parent sale row: `SELECT * FROM sales WHERE id = $1 FOR UPDATE`. If absent, return early (`res.json({ success: true })`).
2. Lock active challans only: `SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE ORDER BY id ASC FOR UPDATE`. (Note: cancelled challans `is_cancelled = TRUE` are not queried in this step.)
3. Loop over `challansRes.rows`:
   - `restoreQty = Number(item.quantity || 0)`
   - If `item.status === "Delivered"`: query `SUM(quantity)` from `sales_returns` using raw equality (`client_name = $1 AND product_name = $2 AND batch_no = $3`), subtract `SUM(quantity - COALESCE(restored_qty, quantity))` from `challans WHERE ... is_cancelled = TRUE`, and clamp `restoreQty = Math.max(0, restoreQty - unappliedReturns)`.
   - If `restoreQty > 0`: call `restoreStock(item.product, item.batch_no || "0", restoreQty, stockCategory, client, { sourceType: "sale_delete_restore", sourceId: id, idempotencyPrefix: \`sale_delete:${item.id}\`, ... })`.
4. Execute `DELETE FROM challans WHERE sales_id = $1` (removes both active and already-cancelled challans).
5. Execute `DELETE FROM sales WHERE id = $1`.
6. Commit transaction; outside transaction call `logAudit(...)` (swallows errors) and respond `{ success: true }`.

---

## 6. Transaction and Rollback Analysis

- **Single `sales.id` atomicity:** All DB locks, `batches` updates, `stock_movements` inserts, and `challans`/`sales` deletes for one `id` execute inside a single `db.withTransaction` callback ([server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L4009-L4068)). If step 3, 4, or 5 throws (for instance, `23503` FK failure on `batch_rename_history`), the single-sale transaction rolls back cleanly.
- **Multi-item Order Non-Atomicity (Confirmed Defect):** Because `handleDelete(group)` calls `Promise.all(group.items.map(item => deleteSale(item.id)))` ([src/pages/SalesPage.tsx](file:///e:/Codes/sonaply-erp/src/pages/SalesPage.tsx#L969)), a 2+ line order spans **N separate transactions**. If line 1 commits and line 2 fails (e.g. `batch_rename_history.consumed_sale_id` references line 2, or transient DB error), line 1 (`sales` + `challans`) is permanently deleted while line 2 stays alive, corrupting the order (`ERR` partial state).
- **Concurrency on Same `id`:** Two simultaneous `DELETE /api/sales/:id` requests serialize cleanly on `SELECT ... FOR UPDATE` ([server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L4010-L4013)); the second request sees 0 rows and returns `{ success: true }` without double-restoration.
- **Concurrency Across `Promise.all` on Same Client/Product/Batch:** Two items in the same order sharing client+product+batch execute concurrent transactions; neither sees the other's `Delivered` return consumption until commit, and neither commits an `is_cancelled = TRUE` marker afterward anyway.

---

## 7. Stock Restoration Analysis (`CH-0190` / `ORD-MY1J2UQ9` vs General Cases)

- **Why `CH-0190` (`ORD-MY1J2UQ9`) did not restore stock on deletion:**
  - `CH-0190` was cancelled prior to deletion (`is_cancelled = TRUE`), which had already restored `80` back into `batches.available_qty` (`= 125`) and recorded `challan_cancel_restore` (`IN 80`) in `stock_movements`.
  - When `DELETE /api/sales/:id` ran, `challansRes` filtered `is_cancelled = FALSE` ([server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L4018-L4019)), returning 0 rows -> **no additional restoration ran**.
  - Why Stock List showed `Sold = 0, Available = 125`: When no date filter is active (`!isPeriodFilter`), `GET /api/batches` calculates `Sold` as `GREATEST(0, batches.quantity - available_qty - display_qty - damage_qty - hold_qty)` ([server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L909)). When a period filter IS active (`isPeriodFilter`), `period_sold_qty` sums `sales WHERE status != 'Cancelled'` ([server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L857)). So Stock List stays unaffected by deleting an already-cancelled order.
- **Active Challan Restoration on Delete:**
  - For uncancelled challans (`is_cancelled = FALSE`), `restoreStock` restores `item.quantity` using `batchId` -> `product_name + batch_number` -> `batch_rename_history` -> creates new batch fallback if batch was deleted ([server/stockService.js](file:///e:/Codes/sonaply-erp/server/stockService.js#L338-L467)), records `sale_delete_restore` with `source_id = sales.id` and `idempotency_key = sale_delete:${item.id}:${batchId}:${partIdx}`, and calls `resolveNegativeStock()` ([server/stockService.js](file:///e:/Codes/sonaply-erp/server/stockService.js#L492)).
- **Shortage / Missing Challan Gap:** Because `DELETE /api/sales/:id` only restores `challansRes.rows` quantities (`is_cancelled = FALSE`), if a legacy/corrupted sale had uncancelled pending stock where no `P-` or `CH-` row covered the full `ordered_qty - cancelled_qty`, deleting the sale would delete the `sales` record without restoring the un-challaned difference.

---

## 8. Daily Export and Ledger Integrity

### 8.1 Post-Cutover Cancelled Order (`ORD-MY1J2UQ9` / `CH-0190` when created after Milestone 2)
- `stock_movements` has **no** foreign key to `sales` or `challans`, only `batch_id -> batches(id)` ([server/schema.sql](file:///e:/Codes/sonaply-erp/server/schema.sql#L172-L186)).
- No `DELETE` statements exist against `stock_movements` anywhere in `server/*.js`.
- Therefore, all prior movements (`sale_create`, `order_group_edit_*` / `challan_group_edit_*`, `challan_cancel_restore +80`) remain in `stock_movements`.
- Daily Export Branch 0 ([server/ledgerService.js](file:///e:/Codes/sonaply-erp/server/ledgerService.js#L57-L127)) retains all additions and subtractions (`net = 0`, `discrepancy = 0`).
- Transaction Ledger modal (`getLedgerTransactions`, [server/ledgerService.js](file:///e:/Codes/sonaply-erp/server/ledgerService.js#L525-L613)) continues displaying historical `notes` text (`"Order ORD-..."`, `"Challan CH-0190"`), even though `source_id` (`sales.id` / `challans.id`) now points to deleted UUIDs.

### 8.2 Pre-Cutover Order Cancelled Post-Cutover, Then Deleted (CONFIRMED HIGH DEFECT)
- Suppose order `S` was created **before** Milestone 2 (`ordered_qty = 80`, **no** `sale_create` movement in `stock_movements`), then cancelled **after** Milestone 2 (`challan_cancel_restore` `+80` written to `stock_movements` with `source_id = challan.id`):
  - Before deletion: Branch 4 (`FROM sales s WHERE NOT EXISTS sale_create`, [server/ledgerService.js](file:///e:/Codes/sonaply-erp/server/ledgerService.js#L198-L216)) contributes `-80`; Branch 0 (`challan_cancel_restore`, unconditionally included per [server/ledgerService.js](file:///e:/Codes/sonaply-erp/server/ledgerService.js#L71-L97)) contributes `+80`. Net = `0`.
  - **After `DELETE /api/sales/:id`:** `sales` row `S` is deleted, so Branch 4 drops to `0`, while Branch 0's `challan_cancel_restore` (`+80`) stays unconditionally included -> **Daily Export Closing Stock jumps by `+80` (`discrepancy = +80`)**.

### 8.3 Pre-Cutover Active Sale Deleted
- `sale_delete_restore` (`source_id = sales.id`) requires `EXISTS (base_m.source_type = 'sale_create')` ([server/ledgerService.js](file:///e:/Codes/sonaply-erp/server/ledgerService.js#L123)). Since neither `sales` (Branch 4) nor `sale_create` exists after deletion, net ledger impact is `0` — unless the pre-cutover sale previously had a post-cutover `challan_cancel_restore` / `pending_cancel_restore` (partial cancellation), which remains in Branch 0 as phantom stock.

### 8.4 Provenance Loss After Deletion
- Because `DELETE /api/sales/:id` hard-deletes both `sales` and `challans`, operational records of original `ordered_qty`, `cancelled_qty`, `CH-0190.is_cancelled`, `cancelled_at`, and `restored_qty` are **permanently erased** from `sales`/`challans` (surviving only implicitly in `stock_movements.notes`/quantities and `audit_logs.old_data` for `sales`, without `challans` snapshot).

---

## 9. Sales Return and Allocation Risks

1. **Loss of Return Absorption Proof (`is_cancelled = TRUE` rows wiped) — CRITICAL:**
   - Cancellation (`handleCancelChallanGroup`, [server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L7140-L7151)) tracks returns already absorbed against prior deliveries via `SUM(quantity - COALESCE(restored_qty, quantity)) FROM challans WHERE is_cancelled = TRUE`.
   - `DELETE FROM challans WHERE sales_id = $1` ([server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L4066)) **erases those `is_cancelled = TRUE` rows** (as well as any `Delivered` challan whose returns were subtracted during `DELETE /api/sales/:id`), while leaving all `sales_returns` rows untouched.
   - **Result:** Next time any other order/challan for the same `(customer, product, batch)` is cancelled or deleted, `appliedRes` evaluates `totalApplied = 0` and subtracts the same `sales_returns` quantity **a second time**, permanently under-restoring stock.
   - Note: `DELETE /api/challans/:id` ([server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L8490-L8575)) shares the same hard-delete drawback across multiple orders for the same client/product/batch (whereas `handleCancelChallanGroup` avoids it by keeping cancelled `challans` rows with `is_cancelled = TRUE`).
2. **Duplicate Deduction Inside One Multi-Challan Order Loop — CRITICAL:**
   - In `DELETE /api/sales/:id` ([server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L4020-L4064)), if one `sales` row has 2 `Delivered` challans (`CH-1` qty 10, `CH-2` qty 10) and 4 units returned, both loop iterations query the unchanged DB state (`totalApplied = 0`) and each subtracts 4, restoring `6 + 6 = 12` instead of `16` (`4` units lost).
3. **Un-normalized Return & Challan Matching — MEDIUM:**
   - `DELETE /api/sales/:id` ([server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L4024-L4040)) checks `client_name = $1 AND product_name = $2 AND batch_no = $3` verbatim instead of `LOWER(TRIM(...))` and `COALESCE(NULLIF(batch_no, ''), '0')` used by `handleCancelChallanGroup` ([server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L7135-L7151)) and `DELETE /api/challans/:id` ([server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L8519-L8536)). Case/whitespace differences or `''` vs `'0'` cause `totalReturns` or `totalApplied` mismatches, risking double restoration of returned stock.
4. **Return Record Preservation vs Attribution:**
   - `sales_returns` rows are never deleted when an order is deleted (`sales_returns` has `product_id`/`batch_id`, **no** `sales_id`/`challan_id` FK, [server/schema.sql](file:///e:/Codes/sonaply-erp/server/schema.sql#L84-L96)), so return quantities remain in Daily Export Additions.

---

## 10. Multiple-Challan and Partial-Fulfilment Risks

| Scenario | Current Behavior in `DELETE /api/sales/:id` + Frontend | Outcome / Risk |
|---|---|---|
| Single `Cancelled` challan (`CH-0190`) | `challansRes` (`is_cancelled = FALSE`) empty; deletes challan + sale | **No extra stock restore**; post-cutover Daily Export clean; **breaks pre-cutover cancelled Daily Export**; loses `challans` audit data |
| Partially delivered + partially cancelled + pending (`100 = 40 Del + 20 Canc + 40 Pend`) | Skips cancelled `20`; restores `CH 40` (minus returns) + `P 40`; deletes all rows | **Stock correct post-cutover** if no returns & post-cutover; **wipes `20` cancelled history** (`is_cancelled = TRUE`) and loses return proof if `40` had returns |
| One `sales` item with 2+ `Delivered` challans + `sales_returns` | Both loop iterations read `totalApplied = 0` | **CRITICAL:** Subtracts unapplied returns multiple times -> **stock under-restored** |
| Multiple amendments before cancel (`10 -> 50 -> 80 -> Cancel`), then Delete | Post-cutover `sale_create` + `edit_*` + `challan_cancel_restore` net `0` | Daily Export net `0` post-cutover; **if original order was pre-cutover**, deleted `sales` breaks `-qty` while `challan_cancel_restore` `+80` remains |
| Multi-product order (`2+` `sales` rows) | Frontend runs `Promise.all` N separate `DELETE /api/sales/:id` calls | **HIGH:** No order-level DB transaction; partial failure leaves order half-deleted; parallel `Delivered` deletes race on `sales_returns` |
| Order whose creation consumed a batch rename notification | `batch_rename_history.consumed_sale_id` references `sales(id)` | **HIGH:** PG FK `23503` throws HTTP 500 and blocks deletion |

---

## 11. Security Analysis

| Check | Result | Evidence |
|---|---|---|
| Backend admin password check on `DELETE /api/sales/:id` | **FAIL (CRITICAL)** | [server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L4004-L4089) accepts any unauthenticated `DELETE /api/sales/:id` without checking credentials or role. |
| Global auth / RBAC middleware on API | **FAIL (CRITICAL)** | [server/index.js](file:///e:/Codes/sonaply-erp/server/index.js#L17-L21) mounts `compression`, `cors`, `express.json`, and no auth middleware. `POST /api/login` ([L405-L443](file:///e:/Codes/sonaply-erp/server/index.js#L405-L443)) returns user metadata with no session/JWT token. |
| Bypassability by normal/Staff user or raw HTTP client | **FAIL (CRITICAL)** | A direct HTTP call (`DELETE /api/sales/<id>`) or browser devtools edit bypasses `window.prompt` in [SalesPage.tsx](file:///e:/Codes/sonaply-erp/src/pages/SalesPage.tsx#L962-L963) completely. `resolveActor` ([auditLogger.js](file:///e:/Codes/sonaply-erp/server/auditLogger.js#L58-L74)) trusts client-forged `x-user-id` / `x-username` / `x-user-role` headers. |
| Hardcoded client secret mismatch | **FAIL (MEDIUM)** | Client prompts for literal `'admin'` ([SalesPage.tsx](file:///e:/Codes/sonaply-erp/src/pages/SalesPage.tsx#L963), [DailyExport.tsx](file:///e:/Codes/sonaply-erp/src/pages/DailyExport.tsx#L1612)), shipped in frontend bundle, unrelated to DB user password (`'admin123'` seed in [schema.sql](file:///e:/Codes/sonaply-erp/server/schema.sql#L206)). |
| Password logging / exposure | **PASS (backend) / FAIL (frontend bundle)** | Password prompt value is not sent to backend or written to `audit_logs`, though literal `'admin'` is visible in client bundle. |
| Repeated / concurrent delete requests | **PASS** | `SELECT * FROM sales WHERE id = $1 FOR UPDATE` serializes concurrent calls on the same `sales.id`; second request sees 0 rows and performs no double restore. |

---

## 12. Classified Findings Summary

| ID | Severity | Finding | Status / Scope |
|---|---|---|---|
| **F-01** | **CRITICAL** | Unauthenticated `DELETE /api/sales/:id` with client-only hardcoded `'admin'` prompt bypassable via direct API or Staff session | Confirmed by code inspection |
| **F-02** | **CRITICAL** | Hard-deleting `challans` destroys `is_cancelled = TRUE` return-absorption records while keeping `sales_returns`, causing duplicate stock deduction on subsequent cancellations/deletions; plus intra-loop multi-challan double-subtraction inside `DELETE /api/sales/:id` | Confirmed by code inspection |
| **F-03** | **HIGH** | Non-atomic frontend `Promise.all` N-request order deletion (`SalesPage.tsx:969`); no transactional `DELETE /api/orders/group/:orderNo` endpoint; missing `erp-stock-updated` dispatch & error `refreshSales()` | Confirmed by code inspection |
| **F-04** | **HIGH** | `batch_rename_history.consumed_sale_id REFERENCES sales(id)` lacks `ON DELETE SET NULL`, causing HTTP 500 (`23503` FK failure) when deleting orders that consumed a batch-rename notification | Confirmed by schema & code inspection |
| **F-05** | **HIGH** | Deleting a pre-cutover order that had post-cutover `challan_cancel_restore` / `pending_cancel_restore` leaves phantom `+qty` in Daily Export (`Branch 0` retained while `Branch 4` deleted) | Confirmed by SQL inspection |
| **F-06** | **MEDIUM** | `DELETE /api/sales/:id` return query uses un-normalized exact `client_name`/`product_name`/`batch_no` matching (unlike normalized `handleCancelChallanGroup` and `DELETE /api/challans/:id`) | Confirmed by code inspection |
| **F-07** | **MEDIUM** | `audit_logs` entry on `DELETE /api/sales/:id` snapshots only `deletedSale`, erasing `challans` history (`challan_no`, `is_cancelled`, `cancelled_at`, `restored_qty`) without snapshot | Confirmed by code inspection |
| **F-08** | **MEDIUM** | `DailyExport.tsx:1631` `handleDeleteTransaction` calls `deleteSale(t.id)` using `stock_movements.id` for post-cutover sales, silently matching 0 rows | Confirmed by code inspection |
| **F-09** | **LOW** | Hard delete leaves dangling `source_id` UUIDs in `stock_movements` (mitigated by readable `notes` text and zero FK blocking) | Confirmed by schema & code inspection |
| **P-01** | **PASS** | Post-cutover single-item cancelled order without returns (`CH-0190` / `ORD-MY1J2UQ9` pattern) triggers no duplicate stock restore and retains balanced `stock_movements` | Code inspection (+ UI observation) |
| **P-02** | **PASS** | Concurrent duplicate `DELETE /api/sales/:id` calls on the same `sales.id` serialize via `FOR UPDATE` without double restoration | Code inspection + PostgreSQL test (`PG Blocker 1` tests single post-cutover delete) |

---

## 13. Verification Basis Distinction

- **Verified by source-code inspection:** All findings F-01 through F-09 and P-01, exact transaction SQL, `restoreStock`, `ledgerService.js` branches, `schema.sql` / `migrate.js` FK constraints, and React components.
- **Verified by existing automated tests:** [server/test/postgresIntegration.test.js](file:///e:/Codes/sonaply-erp/server/test/postgresIntegration.test.js#L1049-L1169) (`PG Blocker 1`) tests `DELETE /api/sales/:id` on a single active **post-cutover** sale line with 1 uncancelled challan and 0 sales returns against `sonaply_erp_test`. **No existing automated test** covers cancelled-order deletion, `sales_returns`-bearing order deletion, multi-challan order deletion, `batch_rename_history.consumed_sale_id` FK conflicts, pre-cutover cancelled deletion, multi-item atomic group deletion, or backend admin authorization.
- **Verified only through manual UI testing (reported by user):** `ORD-MY1J2UQ9` / `CH-0190` UI observations (`Sold = 0`, `Available = 125`, search empty, Daily Export movements preserved).
- **Verified by actual database evidence / Not verified:** Direct inspection of live/production database records for `ORD-MY1J2UQ9` and `CH-0190` was **not performed** (strict read-only no-production-DB rule). Pre-cutover vs. post-cutover origin of `ORD-MY1J2UQ9` in production is inferred from the reported clean Daily Export observation, not queried from production.

---

## 14. Recommended Fixes (For Consolidated Implementation Phase)

1. **Create Atomic Group Endpoint & Enforce Server-Side Admin Authorization (F-01, F-03):**
   - Implement `DELETE /api/orders/group/:orderNo` wrapped in a single `db.withTransaction` locking all `sales` and `challans` for `order_no` (and deprecate/protect `DELETE /api/sales/:id`).
   - Verify admin authorization and admin password on the backend (compare hashed or DB-backed `users.password` for an `'Admin'` user / authenticated session rather than trusting `'admin'` in client JS or unverified `x-user-*` headers).
   - Update `SalesPage.tsx` `handleDelete` to send one request with `{ adminPassword }` (or authenticated session token), dispatch `erp-stock-updated`, and always call `refreshSales()` when state may have changed.
2. **Preserve Return-Allocation & Cancellation Accounting Instead of Hard-Deleting Ledger History (F-02, F-05, F-06, F-07):**
   - **Preferred architectural fix:** Prevent hard-deleting `sales` or `challans` once deliveries, cancellations, or `sales_returns` exist (soft-archive / hide from active lists via `is_deleted = TRUE` or a dedicated `deleted_orders_archive` / `return_allocations` table), **OR** record explicit unapplied/applied return-consumption ledger links (`challan_id` / `sale_id`) on `sales_returns` / a return-allocation table so deleting an order never makes `appliedRes` drop to `0`.
   - Fix `DELETE /api/sales/:id` (and new group delete) to track cumulative returns consumed within the multi-challan loop, lock matching `sales_returns`, and use normalized `LOWER(TRIM(...))` and `COALESCE(NULLIF(batch_no, ''), '0')`.
   - For pre-cutover orders that had post-cutover `challan_cancel_restore` / `pending_cancel_restore`, record a paired offsetting adjustment (or block hard deletion of historical pre-cutover orders unless soft-archived / gated via `sale_create` parity) so Daily Export does not retain orphaned `+qty` restoration without `-qty`.
   - Snapshot all deleted `challans` rows alongside `deletedSale` inside `audit_logs.old_data`.
3. **Fix `batch_rename_history` FK Constraint (F-04):**
   - Clear `consumed_sale_id = NULL` on `batch_rename_history` inside the delete transaction **before** deleting `sales`, and alter the schema/migration FK to `ON DELETE SET NULL`.
4. **Fix Daily Export Transaction Delete Target (`F-08`):**
   - In `getLedgerTransactions`, return the domain `source_id` cleanly (or block transaction-row deletion from Daily Export for post-cutover `stock_movements` in favor of proper edit/cancel flows) rather than passing `sm.id` to `DELETE /api/sales/:id`.

---

## 15. Required Regression Test Cases Before Implementation Completes

1. **Auth / Security:** Unauthenticated `DELETE /api/orders/group/:orderNo` and `DELETE /api/sales/:id` reject with HTTP 401/403; wrong admin password returns 403; valid admin credentials succeed.
2. **Cancelled Order Deletion (`ORD-MY1J2UQ9` / `CH-0190` model):** Post-cutover order amended multiple times -> cancelled (`restored_qty = 80`) -> deleted -> asserts `batches.available_qty` unchanged, no extra `stock_movements`, Daily Export `discrepancy = 0`, and `audit_logs` captures both `sales` and `challans` snapshot.
3. **Pre-Cutover Cancelled Order Deletion:** Pre-cutover sale (`no sale_create`) -> post-cutover cancel -> delete entire order -> asserts Daily Export `discrepancy = 0` (no phantom `+qty` surplus).
4. **Multi-Product Order Atomicity:** 2-product order where line 2 fails midway rolls back line 1 completely (`0` rows deleted, stock unchanged).
5. **`batch_rename_history` FK Safety:** Order that set `batch_rename_history.consumed_sale_id` deletes cleanly without HTTP 500 `23503`, preserving the history row (`consumed_sale_id = NULL`).
6. **Sales Return Allocation Preservation:**
   - Order A (`Delivered` 10) -> return 4 -> cancel Order A (`restored_qty = 6`) -> delete Order A -> later cancel Order B (`Delivered` 10, same client/product/batch) -> asserts Order B restores full `10` (does **not** re-subtract the 4 already absorbed by Order A).
   - Single sale with two `Delivered` challans (`10` + `10`) and `4` returned -> delete entire order -> asserts total restored is `16`, not `12`, with normalized case/empty batch matching.
7. **Mixed Partial Fulfilment Order:** `100` ordered (`40 Delivered CH`, `20 Cancelled P`, `40 Pending P`) -> delete entire order restores `80` (not `100`), leaves `stock_movements` reconciled (`discrepancy = 0`).
8. **Concurrent Delete Idempotency:** Simultaneous duplicate delete calls restore stock at most once (`discrepancy = 0`).
