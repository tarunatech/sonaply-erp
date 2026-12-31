# Sonaply ERP — Developer Knowledge Transfer (KT) Documentation

Complete technical and functional reference for **Sonaply ERP** (Plywood & Laminates Inventory, Sales Orders, Challans, Returns, Holds, and Historical Stock Ledger). Designed so a new engineer can understand the architecture, database schema, business invariants, module-by-module UI → API → DB flows, migrations, and automated test suites from day one.

---

## 1. Tech Stack & Project Structure

- **Frontend:** React 18 + TypeScript + Vite 5 + Tailwind CSS + shadcn/ui + React Query + Recharts + SheetJS (`xlsx`) (`src/`)
- **Backend:** Node.js + Express 5 (`server/index.js`)
- **Database:** PostgreSQL via `pg` connection pool (`server/db.js`, schema in `server/schema.sql`, migrations in `server/migrate.js` & `server/migrations/`)
- **Testing:** Vitest 3 + React Testing Library (`src/test/`) and Node built-in test runner `node:test` (`server/test/`)

### Complete File & Directory Map

| Path | Responsibility |
|---|---|
| [src/App.tsx](file:///e:/Codes/sonaply-erp/src/App.tsx) | React Router setup, localStorage login gate (`LoginPage`), role-gated `/users` route, global `Alt+S/C/P/L` shortcuts, global `Enter`-to-next-field keyboard navigation |
| [src/components/AppSidebar.tsx](file:///e:/Codes/sonaply-erp/src/components/AppSidebar.tsx) | Left navigation sidebar (hides `/users` unless `user.role === 'Admin'`) |
| [src/components/CancelOrderDialog.tsx](file:///e:/Codes/sonaply-erp/src/components/CancelOrderDialog.tsx) | Whole-order cancellation dialog with CH/P summary, linked returns, optional independent-return allocation selector, and restoration preview |
| [src/lib/store.ts](file:///e:/Codes/sonaply-erp/src/lib/store.ts) | Typed API client (`request()`), snake_case ↔ camelCase mappers, actor header injection, CSV export helpers (`exportCSV`), IST/local date formatters, WhatsApp link builder |
| [src/lib/openingStockImport.ts](file:///e:/Codes/sonaply-erp/src/lib/openingStockImport.ts) | 11-column Opening Stock Excel/CSV template generator & strict SheetJS parser (preserves batch `'0'`, `/`, `,` without splitting; handles Excel serial dates & `dd-mm-yyyy`) |
| [src/lib/print.ts](file:///e:/Codes/sonaply-erp/src/lib/print.ts) | Challan & order print window helper |
| [src/pages/*.tsx](file:///e:/Codes/sonaply-erp/src/pages) | 15 ERP workflow pages (`LoginPage`, `Dashboard`, `StockList`, `StockEntry`, `PurchasePage`, `SalesPage`, `SalesReturnPage`, `HoldPage`, `ChallanPage`, `PendingDeliveries`, `DeliveredDeliveries`, `DailyExport`, `ClientsPage`, `UserManagement`, `NotFound`) |
| [server/index.js](file:///e:/Codes/sonaply-erp/server/index.js) | Express API server, group contract validators (`validateOrderGroupContract`, `validateChallanGroupContract`), order/challan/return workflows, cancellation & allocation logic |
| [server/stockService.js](file:///e:/Codes/sonaply-erp/server/stockService.js) | Transactional stock mutation helpers (`deductStock`, `restoreStock`, `resolveNegativeStock`, `recordStockMovement`, `hasRecordedMovement`, IST date helper) |
| [server/openingStockImportService.js](file:///e:/Codes/sonaply-erp/server/openingStockImportService.js) | Opening stock validation, conflict/active-hold detection, and atomic transactional import (`previewOpeningStockImport`, `executeOpeningStockImport`) |
| [server/ledgerService.js](file:///e:/Codes/sonaply-erp/server/ledgerService.js) | PostgreSQL CTE engine for Daily Export Date Range Ledger (`getDailyExportLedger`) and chronological Movement Details (`getLedgerTransactions`) |
| [server/db.js](file:///e:/Codes/sonaply-erp/server/db.js) | PostgreSQL `Pool` and `withTransaction()` wrapper (automatically supports reusing an existing client/transaction) |
| [server/auditLogger.js](file:///e:/Codes/sonaply-erp/server/auditLogger.js) | `resolveActor()` & `logAudit()` writer for `audit_logs` |
| [server/schema.sql](file:///e:/Codes/sonaply-erp/server/schema.sql) | Canonical PostgreSQL DDL (tables, constraints, seeded default Admin user, indexes) |
| [server/migrate.js](file:///e:/Codes/sonaply-erp/server/migrate.js) | Sequential startup/CLI migration runner (`npm run migrate`) invoking Milestones 1–3 and Milestone 5 (Step 20) |
| [server/migrations/](file:///e:/Codes/sonaply-erp/server/migrations) | Dedicated milestone scripts (`milestone1_batch_identity.js`, `milestone2_stock_movements.js`, `milestone3_sales_returns_linking.js`, `milestone4_return_allocations.js`, `milestone5_sales_returns_cancellation.js`), each supporting `--preview`, `--apply`, `--verify` |
| [DELETE_ENTIRE_ORDER_AUDIT.md](file:///e:/Codes/sonaply-erp/DELETE_ENTIRE_ORDER_AUDIT.md) | Read-only security & data-integrity audit of `DELETE /api/sales/:id` ("Delete Entire Order") |
| [HISTORICAL_RECONCILIATION_REPORT.md](file:///e:/Codes/sonaply-erp/HISTORICAL_RECONCILIATION_REPORT.md) | Read-only SQL playbook for triaging pre-cutover `restored_qty IS NULL`, `P-3769` patterns, and duplicate `P-` challans |

---

## 2. Environment Setup & Running Locally

### Configuration (`server/.env`)
`server/db.js` and migration scripts load environment variables from `server/.env`:
- `DB_USER`, `DB_HOST`, `DB_NAME`, `DB_PASSWORD`, `DB_PORT`
- `PORT` (Express API port; Vite proxies `/api` to `http://localhost:5000` in [vite.config.ts](file:///e:/Codes/sonaply-erp/vite.config.ts))

### Setup & Run Commands

```bash
# 1. Install root (frontend) and server dependencies
npm install
cd server && npm install && cd ..

# 2. Run base & Milestone 1-3 + Milestone 5 migrations (or run Milestone 5 standalone)
npm run migrate

# 3. Preview / apply / verify Milestone 4 (sales_return_allocations) and Milestone 5 (return cancellation)
node server/migrations/milestone4_return_allocations.js --preview
node server/migrations/milestone4_return_allocations.js --apply
node server/migrations/milestone4_return_allocations.js --verify
node server/migrations/milestone5_sales_returns_cancellation.js --preview
node server/migrations/milestone5_sales_returns_cancellation.js --apply
node server/migrations/milestone5_sales_returns_cancellation.js --verify

# 4. Start Express backend (port 5000) & Vite frontend (port 8080)
npm run server
npm run dev
```

### Build & Test Commands

```bash
npm test                  # Run frontend Vitest test suite (jsdom)
npm run test:watch        # Interactive Vitest watch mode
npm run build             # Production Vite bundle into dist/
npm run lint              # Repository ESLint check

# Server mocked safety tests (19 tests, no PostgreSQL connection required)
node --test server/test/orderGroupUpdateSafety.test.js

# Real PostgreSQL integration tests (33 tests; creates/resets isolated `sonaply_erp_test` DB ONLY)
node --test server/test/postgresIntegration.test.js
```

> **Database Isolation Warning:** Never point `postgresIntegration.test.js` at a business database. It reads `DB_HOST` (must be `localhost`/`127.0.0.1`) and explicitly creates/resets `sonaply_erp_test` before running its 33 tests.

---

## 3. Core Accounting & Business Invariants

Understanding these invariants prevents nearly every accidental regression in Sonaply ERP:

1. **Authoritative Stock Deduction Happens at Sale Creation (`sales`), Not Challan Delivery:**
   - Creating a Sales Order immediately deducts stock via `deductStock()` on `batches` (`available_qty`, `display_qty`, or `damage_qty`).
   - Generating or delivering `CH-` or `P-` challans transfers order progress (`pending_qty` → `delivered_qty`) **without** deducting inventory a second time.
2. **Negative `available_qty` Is Intentionally Permitted:**
   - If a customer orders 15 units when only 10 are in stock, **Delivery/Order fulfillment is never blocked**:
     - `POST /api/sales/bulk` (and `POST /api/sales`) creates `CH-` for fulfillable stock (up to 10) and `P-` for shortage (5) on bulk orders, while `batches.available_qty` becomes `-5` immediately so Stock List `Sold` and `Daily Export` stay aligned.
     - Subsequent purchases, sales returns, or cancellations run `resolveNegativeStock()`, which shifts positive stock across lots sharing `(product_name, normalized batch_number)` and writes paired `batch_transfer` `stock_movements`.
3. **Permanent Identities (`product_id` & `batch_id` UUIDs):**
   - Product/batch names and batch numbers are mutable labels (`StockList` can rename batch `'0'` → `'1'`).
   - Every table stores foreign keys `product_id → products(id)` and `batch_id → batches(id)`. Always match/aggregate by UUIDs first, falling back to normalized name/batch only when handling legacy unlinked rows.
4. **Physical Stock Columns & Sold Formula on `batches`:**
   - `quantity`: Cumulative inward baseline (opening stock + initial manual entry + purchases + non-hold manual adjustments − deleted purchases).
   - `available_qty`: Unreserved sellable units.
   - `hold_qty`: Reserved units physically in warehouse (`Holds` move `available_qty` ↔ `hold_qty`; **Total Stock = `available_qty + hold_qty + display_qty + damage_qty`**).
   - `display_qty`: Showroom/display stock.
   - `damage_qty`: Damaged stock.
   - **Stock List Sold Formula (`GET /api/batches` & [StockList.tsx](file:///e:/Codes/sonaply-erp/src/pages/StockList.tsx)):**
     $$\text{Sold} = \max\Big(0,\; \text{quantity} + \text{independent\_returned\_qty} - \text{available\_qty} - \text{display\_qty} - \text{damage\_qty} - \text{hold\_qty}\Big)$$
     *Why `independent_returned_qty` is added:* An `independent` sales return increases `available_qty` when physically returned, without changing `batches.quantity`. Adding unallocated independent return quantities keeps `Sold` accurate (instead of showing a false negative `Sold`) until that independent return is explicitly allocated to an order/challan via `sales_return_allocations`.
5. **Cancellation Preserves Original `sales.ordered_qty`:**
   - Cancelling a challan or order increments `sales.cancelled_qty` and sets `sales.pending_qty = GREATEST(0, ordered_qty - delivered_qty - cancelled_qty)` rather than zeroing `ordered_qty`.
   - Restoration is guarded by `challans.restored_qty`, `is_cancelled`, `sales.status`, and `stock_movements.idempotency_key` so repeated/concurrent cancellation requests **never restore stock twice**.
6. **Sales Returns Subtract Prior Restorations Before Cancellation:**
   - Returns are classified as `'sales_linked'`, `'independent'`, or `'legacy_unallocated'`.
   - When cancelling a challan or whole order, already-recorded `sales_linked` returns + `sales_return_allocations` are subtracted first so only `delivered_qty − already_returned_or_allocated_qty` is restored to stock.
7. **Opening Stock vs Purchases:**
   - Opening stock imported via `Opening Stock Import` sets `stock_movements.source_type = 'opening_stock'` and **never inserts into `purchases`**. Daily Export shows it separately in `Opening Stock` rather than inflating `Purchases` or `Manual Adjustments`.
8. **Current Auth Model Limitation (Known Gap):**
   - Route/action checks (`Admin` password `'admin'` prompt on delete actions, hiding `/users` from `Staff`) execute client-side (`App.tsx`, `AppSidebar.tsx`, page delete handlers), while Express trusts `x-user-id` / `x-username` / `x-user-role` headers in `resolveActor()` without JWT/session middleware yet. Keep this in mind before exposing APIs outside a trusted LAN.

---

## 4. Database Schema & Migrations

### 4.1 Tables (`server/schema.sql`)

| Table | Primary Key | Key Columns & Relationships | Notes |
|---|---|---|---|
| `users` | `id (UUID)` | `name`, `role ('Admin'\|'Staff')`, `email (UNIQUE)`, `password` | Default seeded Admin: `admin@erp.com` / `admin123` |
| `products` | `id (UUID)` | `name`, `category`, `size`, `barcode`, `status` | Product master; `status` stays `'Active'` while ≥1 batch is active |
| `batches` | `id (UUID)` | `product_id → products(id)`, `product_name`, `category`, `batch_number`, `quantity`, `available_qty`, `damage_qty`, `display_qty`, `hold_qty`, `stock_maintain`, `is_nil`, `is_cancelled`, `is_dead_stock`, `date`, `status` | Permanent physical lot identity (`batches.id`) |
| `purchases` | `id (UUID)` | `product_id`, `batch_id → batches(id)`, `supplier_name`, `product_name`, `batch_number`, `quantity`, `rate`, `total_amount`, `date` | Supplier purchases (never used for Opening Stock) |
| `sales` | `id (UUID)` | `product_id`, `batch_id`, `order_no`, `customer`, `product`, `batch_no`, `ordered_qty`, `delivered_qty`, `pending_qty`, `cancelled_qty`, `stock_category`, `status ('Pending'\|'Confirmed'\|'Partial'\|'Delivered'\|'Cancelled')`, `order_date` | Authoritative sales order line & stock-deducting entity |
| `challans` | `id (UUID)` | `product_id`, `batch_id`, `sales_id → sales(id)`, `challan_no` (`CH-*`/`P-*`), `quantity`, `status`, `is_cancelled`, `cancelled_at`, `restored_qty`, `is_built`, `bill_no`, `delivery_date` | Physical dispatch & shortage tracking (`idx_challans_unique_active_p` prevents duplicate active `P-` per `sales_id`) |
| `sales_returns` | `id (UUID)` | `product_id`, `batch_id`, `sales_id → sales(id)`, `challan_id → challans(id)`, `challan_no`, `return_type ('sales_linked'\|'independent'\|'legacy_unallocated')`, `status ('Active'\|'Cancelled')`, `cancelled_at`, `cancelled_by`, `cancel_notes`, `idempotency_key (UNIQUE)`, `client_name`, `product_name`, `batch_no`, `quantity`, `receive_date` | Customer returns increasing `available_qty`; non-destructive cancellation preserves history with `idx_sales_returns_active` |
| `sales_return_allocations` | `id (UUID)` | `sales_return_id → sales_returns(id) ON DELETE CASCADE`, `sales_id → sales(id)`, `challan_id → challans(id)`, `challan_no`, `product_id`, `batch_id`, `allocated_qty > 0`, `idempotency_key (UNIQUE)` | Metadata link attributing part/all of an `independent` return to a specific `sales`/`challan` before cancellation (zero stock movement) |
| `holds` | `id (UUID)` | `product_id`, `batch_id`, `client_name`, `product_name`, `category`, `quantity`, `held_qty`, `batch_no`, `hold_date`, `status` | Client reservations moving stock from `available_qty` → `hold_qty` |
| `stock_movements` | `id (UUID)` | `movement_type ('IN'\|'OUT')`, `source_type`, `source_id`, `idempotency_key (UNIQUE)`, `product_id`, `batch_id → batches(id)`, `stock_category ('Available'\|'Display'\|'Damage'\|'Hold')`, `quantity > 0`, `balance_before`, `balance_after`, `effective_date`, `actor_id`, `actor_name` | Append-only movement ledger powering post-cutover cancellation safety & Daily Export |
| `batch_rename_history` | `id (UUID)` | `batch_id → batches(id)`, `product_id`, `old_batch_number`, `new_batch_number`, `changed_by`, `is_consumed`, `consumed_sale_id → sales(id)` | Batch rename audit log + one-time `Recently Updated` badge state in Sales |
| `clients` | `id (UUID)` | `name (UNIQUE)`, `name_gujarati`, `phone`, `price_category` | Customer profiles + Gujarati transliteration |
| `challan_notes` | `id (UUID)` | `note`, `status ('Pending'\|'Completed')`, `created_by` | Dispatch reminders on `ChallanPage` |
| `audit_logs` | `id (BIGSERIAL)` | `user_id`, `username`, `user_role`, `module`, `action`, `entity_type`, `entity_id`, `summary`, `old_data (JSONB)`, `new_data (JSONB)` | System-wide mutation audit trail |

### 4.2 Milestone Migrations Summary (`server/migrations/`)

All 4 milestone scripts support `--preview` (read-only JSON report), `--apply`, and `--verify`:
1. **`milestone1_batch_identity.js`**: Adds `product_id` and `batch_id` FKs/indexes across `batches`, `purchases`, `sales`, `sales_returns`, `challans`, `holds` and backfills UUIDs cleanly (leaves ambiguous/missing batches unlinked cleanly instead of guessing).
2. **`milestone2_stock_movements.js`**: Adds `sales.cancelled_qty DEFAULT 0`, creates `stock_movements` table & indexes, and creates partial unique index `idx_challans_unique_active_p` (when duplicate active `P-` rows don't exist). Invoked by `server/migrate.js` Step 18.
3. **`milestone3_sales_returns_linking.js`**: Adds `sales_returns.sales_id`, `challan_id`, `challan_no`, `return_type`, `idempotency_key`; classifies historical unlinked returns as `'legacy_unallocated'` and sets future default to `'independent'`. Invoked by `server/migrate.js` Step 19.
4. **`milestone4_return_allocations.js`**: Creates `sales_return_allocations` table & indexes (run standalone via CLI; not auto-run by `migrate.js`, though backend code checks `hasReturnAllocationsTable()` safely).
5. **`milestone5_sales_returns_cancellation.js`**: Strictly additive migration adding `status` (`DEFAULT 'Active' NOT NULL` + `sales_returns_status_check CHECK (status IN ('Active', 'Cancelled'))`), `cancelled_at`, `cancelled_by`, `cancel_notes`, and partial index `idx_sales_returns_active`. Leaves all existing returns as `'Active'` and never rewrites `stock_movements`. Invoked by `server/migrate.js` Step 20.

---

## 5. End-to-End Lifecycle & Data-Flow Diagram

```mermaid
flowchart LR
    OE["Opening Stock Import / Stock Entry"] -->|"opening_stock / batch_initial IN"| B["batches (UUID)"]
    PUR["Purchases"] -->|"+qty, +available_qty (purchase IN)"| B
    SL["Stock List (Edit / Rename / Status)"] -->|"rename -> batch_rename_history; adjust -> manual_adjustment"| B

    B <-->|"allocateHoldStock / revertHoldStock (Hold bucket)"| H["Holds"]
    H -->|"Release -> Sale (no double deduct)"| S["Sales Order (sales)"]

    B -->|"Sale Creation: deductStock (sale_create OUT)"| S
    S -->|"Fulfillable Qty"| CH["Challan Page (CH-*)"]
    S -->|"Shortage / Remaining Pending"| P["Pending Deliveries (P-*)"]
    P -->|"Generate CH- (if stock/pending > 0)"| CH

    CH -->|"Deliver (revalidates eligible qty, sets Delivered)"| DEL["Delivered Deliveries"]
    DEL -->|"Return (sales_linked) / Independent Return"| SR["Sales Returns (+available_qty IN)"]
    SR -.->|"Metadata-only Allocation (0 stock move)"| S

    CH -->|"Cancel Challan"| CAN["Cancel Restoration (remaining after linked/alloc returns -> IN)"]
    S -->|"Cancel Order (CancelOrderDialog + allocations)"| CAN
    CAN -->|"+available/display/damage IN"| B

    B --> DE["Daily Export & Historical Ledger (server/ledgerService.js)"]
    PUR --> DE
    S --> DE
    SR --> DE
```

---

## 6. Module-by-Module Functional Workflows

### 6.1 Authentication & Users (`LoginPage.tsx`, `UserManagement.tsx`)
- **`LoginPage.tsx`:** `handleLogin` is `async`, validates empty fields before calling `login(email, password)` (`POST /api/login`), disables submit while pending, and writes `erp_currentUser` to `localStorage`.
- **`POST /api/login` (`server/index.js`):** Validates non-empty `email` and `password` (`400`), matches lowercase trimmed `email` + `password`, logs `LOGIN` / `LOGIN_FAILED` to `audit_logs`, and returns `{ id, name, role, email }`.
- **`UserManagement.tsx` (`/users`):** Visible only when `user.role === 'Admin'`. Uses `GET /api/users` (omits passwords), `POST /api/users` (validates fields & role `'Admin'|'Staff'`, returns `409` on duplicate email), and `DELETE /api/users/:id`.

### 6.2 Dashboard (`Dashboard.tsx`)
- **Route:** `/`
- Calls `GET /api/dashboard/stats` which aggregates active product total available stock, pending delivery count, today's sales/purchases/challans counts, category distribution, and 6-month sales vs purchases trend data.

### 6.3 Opening Stock Excel Import (`StockList.tsx` + `openingStockImport.ts` + `openingStockImportService.js`)
- **Trigger:** Stock List → **Template** (downloads `.xlsx` with exact 11 headers: `productName`, `category`, `batchNum`, `supplier`, `date`, `availableQty`, `damageQty`, `displayQty`, `description`, `isNil`, `isCancelled`) and **Import Opening Stock** (`.xlsx`, `.xls`, `.csv`).
- **Two-Step Preview & Atomic Import:**
  1. `parseOpeningStockFile()` trims product names, preserves numeric/string batch `'0'`, never splits batch numbers on `/`, `,`, `|`, `;`, and converts Excel serial dates or `dd-mm-yyyy` → `yyyy-mm-dd`.
  2. `POST /api/opening-stock/preview` validates every row (`availableQty` required, integer ≥ 0; consistent category per product; no duplicate rows in file) and checks PostgreSQL for conflicting existing batches or active holds **without writing anything**.
  3. Any validation error or conflict blocks the confirm button. Clicking **Confirm** calls `POST /api/opening-stock/import`, which runs inside one transaction (`FOR UPDATE` conflict re-check → resolve/create product → insert batch → record positive `opening_stock` rows in `stock_movements` for Available/Display/Damage → audit log). Zero rows are inserted into `purchases`.

### 6.4 Stock Entry & Stock List (`StockEntry.tsx`, `StockList.tsx`)
- **Stock Entry (`/stock-entry`):** Manual batch creation (`POST /api/batches`, merges into matching batch via `PUT /api/batches/:id` if `(productName, category, batchNumber)` matches). Allows `quantity = 0` or negative initial balance cleanly; rejects missing `product_name`/`category` with `400`.
- **Stock List (`/stock`, `Alt+L`):**
  - Default filter is `selectedStatus = "active"` (`Active Products`).
  - **Batch-Only Status Toggle:** Marking one batch `Inactive` (e.g., `S-3`) updates only that batch row. Backend recalculates `products.status`: keeps parent product `Active` if any sibling batch (e.g., `S-31`) remains active, setting product `Inactive` only when *all* its batches are inactive.
  - **Rename Batch (`PUT /api/batches/:id`):** Locks batch `FOR UPDATE`, rejects duplicate `(product_id, batch_number)` with `409` (no silent merge), preserves `batches.id` and `batches.date`, inserts `batch_rename_history` (`is_consumed = FALSE` to show the amber `Recently Updated` badge in `SalesPage`), and leaves quantities untouched unless explicitly edited.
  - **Manual Stock Adjustment (`PUT /api/batches/:id`):** Re-syncs `batches.quantity` and records `manual_adjustment` `IN`/`OUT` rows in `stock_movements` per bucket (`Available`, `Display`, `Damage`, `Hold`).
  - **Delete Batch (`DELETE /api/batches/:id`):** Returns `409` if the batch has `stock_movements`, sales, challans, purchases, returns, or holds; removes safely only if unused.
  - **Period Sold Filtering:** Optional date range calculates period sold quantities directly from `sales` while showing per-batch Sold drill-down modals.

### 6.5 Purchases (`PurchasePage.tsx`)
- **Route:** `/purchases` (`Alt+P`)
- **Product Details Preview:** Selecting an existing product displays its batch category, current `Avail | Disp | Dmg` breakdown, status badge, and `Desc:` card inline (consistent with `SalesPage.tsx`).
- **`POST /api/purchases`:** Validates `supplier_name`, `product_name`, `quantity > 0` (`400`). Inside transaction: resolves `product_id`, increments or creates matching `batches` row (`available_qty` & `quantity`), inserts `purchases`, records `'purchase'` `IN` `stock_movements`, runs `resolveNegativeStock()`, and logs audit.
- **Edit / Delete (`PUT /api/purchases/:id`, `DELETE /api/purchases/:id`):** Reverts old batch balance and records `purchase_edit_revert` / `purchase_edit_add` / `purchase_delete_revert` using the original `purchase.id` as `source_id` so Daily Export nets historical edits accurately.

### 6.6 Holds (`HoldPage.tsx`)
- **Route:** `/holds`
- **`POST /api/holds`:** `allocateHoldStock()` deducts `available_qty` and adds `hold_qty`, logging `hold_allocate` (`Available` `OUT` & `Hold` `IN`). *Excluded from Daily Export inward/outward sales/purchase totals.*
- **`PUT /api/holds/group`:** Reverts existing group holds (`revertHoldStock`) and re-allocates updated items atomically.
- **`DELETE /api/holds/cancel/:id`:** Moves `hold_qty` back to `available_qty` (`hold_revert`).
- **`DELETE /api/holds/:id` (Release to Sale):** Converts held qty directly into a `sales` row + `CH-`/`P-` `challans` rows inheriting `product_id`/`batch_id`, clearing `hold_qty` **without** double-deducting `available_qty`.

### 6.7 Sales Orders & Edit Safety (`SalesPage.tsx`)
- **Route:** `/sales` (`Alt+S`)
- **Create Order (`POST /api/sales/bulk` & `POST /api/sales`):**
  - Consolidates identical `(product, batch, stockCategory)` lines, validates customer (`400` if empty), deducts stock immediately (`deductStock`), inserts `sales`, creates `CH-` challans for fulfillable stock and `P-` challans for remaining shortage, and marks `batch_rename_history.is_consumed = TRUE` **only after commit-ready success**.
- **Group Grouping & Filter-Safe Edit Contract (`PUT /api/orders/group/:orderNo`):**
  - Sales History groups all lines sharing `orderNo` **before** applying product/customer/category filters so searching for one product (e.g., `ACR 145`) never strips sibling lines (e.g., `E 202`) when clicking Edit.
  - Explicit removals are tracked in `removedSalesIds`; `validateOrderGroupContract` mandates complete `originalSalesIds`, rejects omitted/stale/duplicate IDs with **HTTP 409**, protects delivered quantities against reduction or deletion, and updates `challans` (`CH-` / `P-`) & `sales.pending_qty` atomically inside `db.withTransaction`.
- **Whole-Order Cancellation (`CancelOrderDialog.tsx` → `PUT /api/sales/:id/cancel` or `PUT /api/orders/group/:orderNo/cancel`):**
  - Works for `Pending`, `Confirmed`, `Partial`, and `Delivered` orders.
  - Pre-checks `/cancel-preview`, cancels all active `CH-` and `P-` challans together, optionally allocates selected `independent` returns inline (`allocations`), restores only outstanding net unreturned quantity (`restored_qty`), sets `sales.status = 'Cancelled'` & `cancelled_qty`, and is idempotent under concurrent calls.
- **Delete Entire Order (`DELETE /api/sales/:id`):** Hard administrative delete requiring client-side `'admin'` password prompt. *(See [DELETE_ENTIRE_ORDER_AUDIT.md](file:///e:/Codes/sonaply-erp/DELETE_ENTIRE_ORDER_AUDIT.md) for documented limitations regarding multi-item non-atomicity, FK `consumed_sale_id`, and pre-cutover ledger interaction.)*

### 6.8 Pending Deliveries (`PendingDeliveries.tsx`), Challans (`ChallanPage.tsx`), & Delivered Deliveries (`DeliveredDeliveries.tsx`)
- **Pending Deliveries (`/pending-orders`):**
  - `computeSalePendingAllocation()` computes authoritative remaining unhandled qty as $\min(\text{pendingQty},\; \max(0, \text{orderedQty} - \text{deliveredQty} - \text{cancelledQty})) - \text{active non-delivered CH/Confirmed challans}$.
  - Hides **Generate** whenever `unhandledPendingQty <= 0` or order is `Cancelled`.
  - Backend `POST /api/challans` & `POST /api/challans/group/generate-pending` lock the parent `sales` row `FOR UPDATE` and re-enforce the exact same formula + single-active-`P-` uniqueness (`409` on violation).
- **Challans (`/challans`, `Alt+C`):**
  - Confirm (`PUT /api/challans/group/:challanNumber/confirm`), Edit (`PUT /api/challans/group/:challanNumber`), Deliver (`PUT /api/challans/deliver/:id`, `PUT /api/challans/group/:challanNumber/deliver`), Cancel (`PUT /api/challans/group/:challanNumber/cancel`), Bill (`PUT /api/challans/group/:challanNumber/bill`), Delete cancelled challans (`DELETE /api/challans/group/:challanNumber`), and **Challan Notes** (`/api/challan-notes`).
  - **Delivery Quantity Revalidation & Print Slip (`printChallan`):** Both single and group deliver endpoints lock `sales` + `challans` in canonical order (`sales` → `challans`) and reject delivery with **HTTP 409** if parent order/challan is cancelled or if challan quantity exceeds currently eligible delivery quantity (`ordered_qty - delivered_qty - cancelled_qty - other_active_challans`). Thermal receipt prints (`printChallan`) omit stock/batch `Desc:` lines under products and render narration (`notes` / `remarks`, whether entered at sale creation or added later via Edit) in Gujarati transliteration under the bottom `વિગત / Narration:` section when present.
- **Delivered Deliveries (`/delivered-orders`):**
  - Displays completed `Delivered` challans (`quantity > 0`, not cancelled), supports **Cancel Order** (`CancelOrderDialog`), and **Edit Delivered Group** (`PUT /api/delivered-orders/group/:challanNumber`) which rejects omitted delivered lines, delivered-row deletion (`removedChallanIds`), or quantity reductions with **HTTP 409** while supporting order increases (`delivered_edit_deduct`).

### 6.9 Sales Returns, Allocation, Editing & Cancellation (`SalesReturnPage.tsx`)
- **Route:** `/sales-returns`
- **Submission & Date-Scoped Return History Grouping (`groupedReturns`):** Groups multi-product returns by submission (`retgrp:<groupId>:<index>` or legacy burst window) scoped per `(receiveDate, clientName, clientPhone, priceCategory, returnType)` so separate same-day or different-day returns for the same customer never merge silently. Group headers distinguish Active, Cancelled, and Total recorded quantities (`N products • Active: X Qty • Cancelled: Y Qty • Total: Z Qty`).
- **Three Return Types:**
  - `sales_linked`: Linked to a specific non-cancelled challan (`challan_id` & `sales_id`). Validates `qty <= challan.quantity - already_linked - already_allocated` (`409` if exceeded). Increases `available_qty` via `restoreStock()`.
  - `independent`: Increases `available_qty` immediately without touching `sales`/`challans`, included in `GET /api/batches` `independent_returned_qty` (for `Active` returns only) so Stock List `Sold` does not drop negative.
  - `legacy_unallocated`: Historical returns predating Milestone 3; can be resolved via metadata-only Edit Return (`PUT /api/sales-returns/:id`, linking cleanly to a historical/cancelled challan without calling `deductStock`/`restoreStock`).
- **Edit Return & Movement History (`PUT /api/sales-returns/:id`):** Product and batch fields (`product_id`, `product_name`, `batch_id`, `batch_no`) are immutable on existing returns (`409` if modified; cancel the return and create a new one instead). Quantity/date changes append `sales_return_edit_revert` / `sales_return_edit_add` movements carrying descriptive move notes (`moved to <new_date>, Qty: <new_quantity>`), protected by `edit_idempotency_key`.
- **Non-Destructive Return Cancellation (`POST /api/sales-returns/:id/cancel`):**
  - Supports both `sales_linked` (recovers historical `stock_category` from the original `'sales_return'` `IN` movement and rejects `409` if linked challan or parent sale is already cancelled) and `independent` returns (rejects `409` if allocated in `sales_return_allocations`).
  - Acquires locks in canonical order (`sales → challans → sales_returns → sales_return_allocations → batches`), appends compensating `OUT` (`sales_return_cancel_revert`, idempotency prefix `sales_return_cancel:<id>`), sets `status = 'Cancelled'`, `cancelled_at`, `cancelled_by`, `cancel_notes`, resolves negative stock across shared-identity lots, and writes `audit_logs` inside the **same transaction** (`throwOnError: true`).
  - Idempotent on repeat calls (`alreadyCancelled: true, reversedQty: 0`). Cancelled returns remain visible in Return History & historical CSV (`buildSalesReturnCsvRows`, preserving `Status`, `Linked Challan`, `Cancellation Date`, `Cancellation Reason`), are excluded from all active calculations (`GET /api/batches`, `reconcileAllProductStocks()`, `GET /api/challans`, cancellation restoration), and reject subsequent Edit/Delete/Allocate with **HTTP 409** (hard `DELETE /api/sales-returns/:id` is also blocked whenever movement or allocation history exists).
- **Explicit Allocation (`POST /api/sales-returns/:id/allocate`):** Allocates part or all of an `Active`, unallocated `independent` return to a specific `sales`/`challan` (`sales_return_allocations` row) with zero stock movement, protecting against double restoration on later challan/order cancellation.

### 6.10 Daily Export & Historical Stock Ledger (`DailyExport.tsx` + `server/ledgerService.js`)
- **Route:** `/export`
- **Section A — Category Overview:** Groups figures into **Stock Position**, **Stock Added** (`openingStockQty`, `purchasedQty`, `salesReturnQty`, `cancelRestoredQty`, `manualAddedQty`), **Stock Deducted** (`salesQty`, `manualDeductedQty`), and **Current Stock Breakdown** (`Total Stock = Available + Hold + Display + Damage`). Cancellation-only date ranges keep `salesReturnQty < 0` visible in Product List Breakdown (`-5`, `+5`, `-`) and `hasAnyActivity` (`salesReturnQty !== 0`).
- **Section B — Date Range Stock Ledger & Totals (`GET /api/daily-export/ledger`):**
  - Supports **Ledger View**: `Product` (aggregates all batches per product once) vs `Product + Batch` (strictly scoped by `(product_id, batch_id)`; separates `batch_id IS NULL` into `(Unresolved)` rows).
  - Includes `'sales_return_cancel_revert'` under `source = 'sales_return'` so original dates reflect `+qty`, cancellation dates reflect `−qty` (`Net Movement` `-qty`), and combined ranges net cleanly to `0` (`discrepancy = 0`).
  - Columns: `Opening Stock` (`< fromDate`), `Inward`, `Outward`, `Net Movement` (`Inward − Outward`), `Closing Stock` (`Opening + Inward − Outward`), plus **Movement Details** (compact signed badge summary + expandable chronological rows fetched from `GET /api/daily-export/ledger/transactions`).
  - Uses ASCII minus `-` in CSV exports for Excel compatibility and labels historical (`endDate < today`) per-bucket columns (`Hold`, `Display`, `Damage`) as unavailable instead of fabricated zeros.

### 6.11 Audit Logs & Clients (`ClientsPage.tsx`)
- **Clients (`/clients`):** CRUD + duplicate name/phone checks + Excel/CSV template & bulk import (`POST /api/clients/bulk`) + automatic Gujarati transliteration (`server/migrate.js` / store helpers) for printed challans.
- **Audit Logs (`GET /api/audit-logs`):** Records actor metadata, module, action, summary, `old_data`, and `new_data` JSONB snapshots across all mutations.

---

## 7. Complete Backend API Reference (`server/index.js`)

| Domain | Endpoints |
|---|---|
| **Auth & Users** | `POST /api/login`, `GET /api/users`, `POST /api/users`, `DELETE /api/users/:id`, `GET /api/audit-logs` |
| **Dashboard & Ledger** | `GET /api/dashboard/stats`, `GET /api/daily-export/ledger`, `GET /api/daily-export/ledger/transactions` |
| **Products & Batches** | `GET /api/products`, `POST /api/products`, `GET /api/batches`, `GET /api/batches/distinct-column-values`, `POST /api/batches`, `PUT /api/batches/:id`, `DELETE /api/batches/:id` |
| **Opening Stock** | `POST /api/opening-stock/preview`, `POST /api/opening-stock/import` |
| **Purchases** | `GET /api/purchases`, `POST /api/purchases`, `PUT /api/purchases/:id`, `DELETE /api/purchases/:id` |
| **Holds** | `GET /api/holds`, `POST /api/holds`, `PUT /api/holds/group`, `DELETE /api/holds/cancel/:id`, `DELETE /api/holds/:id` |
| **Sales & Orders** | `GET /api/sales`, `GET /api/sales/recent-batch-updates`, `POST /api/sales`, `POST /api/sales/bulk`, `PUT /api/sales/:id`, `PUT /api/sales/classify-order`, `PUT /api/orders/group/:orderNo`, `PUT /api/sales/:id/confirm`, `PUT /api/sales/:id/deliver`, `GET /api/sales/:id/cancel-preview`, `GET /api/orders/group/:orderNo/cancel-preview`, `PUT /api/sales/:id/cancel`, `PUT /api/orders/group/:orderNo/cancel`, `DELETE /api/sales/:id` |
| **Challans & Pending / Delivered** | `GET /api/challans`, `POST /api/challans`, `PUT /api/challans/:id`, `PUT /api/challans/deliver/:id`, `PUT /api/challans/group/:challanNumber`, `PUT /api/challans/group/:challanNumber/confirm`, `PUT /api/challans/group/:challanNumber/deliver`, `PUT /api/challans/group/:challanNumber/bill`, `PUT /api/challans/group/:challanNumber/cancel`, `PUT /api/challans/cancel/:challanNumber`, `DELETE /api/challans/:id`, `DELETE /api/challans/group/:challanNumber`, `POST /api/challans/group/generate-pending`, `PUT /api/pending-orders/group/:groupKey/cancel`, `PUT /api/delivered-orders/group/:challanNumber` |
| **Challan Notes** | `GET /api/challan-notes`, `POST /api/challan-notes`, `PATCH /api/challan-notes/:id`, `DELETE /api/challan-notes/:id` |
| **Sales Returns** | `GET /api/sales-returns`, `POST /api/sales-returns`, `PUT /api/sales-returns/:id`, `DELETE /api/sales-returns/:id`, `POST /api/sales-returns/:id/cancel`, `POST /api/sales-returns/:id/allocate` |
| **Clients** | `GET /api/clients`, `POST /api/clients`, `POST /api/clients/bulk`, `PUT /api/clients/:id`, `DELETE /api/clients/:id` |

---

## 8. Automated Test Suites Overview

| Test File | Environment | What It Verifies |
|---|---|---|
| [server/test/orderGroupUpdateSafety.test.js](file:///e:/Codes/sonaply-erp/server/test/orderGroupUpdateSafety.test.js) | Mocked DB (`node:test`) | Group update contracts (`409` on omitted/stale IDs & delivered reductions), `P-` / `CH-` cancellation idempotency, `P-3769` legacy restoration ledger, `DELETE /api/batches/:id` conflict guards |
| [server/test/postgresIntegration.test.js](file:///e:/Codes/sonaply-erp/server/test/postgresIntegration.test.js) | Isolated PostgreSQL `sonaply_erp_test` (`node:test`) | 33 integration tests covering rollbacks, canonical row locking & concurrency (Generate/Deliver/Cancel/Edit/Allocate/Return Cancel), delivery revalidation hardening, Hold matrix, Independent Return Sold formula, Milestone 3/4 return allocation, Opening Stock import & rollback, Daily Export Product vs Product+Batch isolation, Sales Return Edit (9 cases), and Milestone 5 return cancellation & rollback |
| [src/test/salesOrderSafety.test.tsx](file:///e:/Codes/sonaply-erp/src/test/salesOrderSafety.test.tsx) | Vitest (`jsdom`) | 30 UI tests covering Product-search filter-safe Sales History editing, `mergedSalesIds` preservation, `PendingDeliveries` Generate guards, `CancelOrderDialog` allocation retention, `SalesReturnPage` date/submission grouping, Edit immutability, Cancel Return UI & historical CSV, and `ChallanPage` print narration formatting |
| [src/test/dailyExport.test.tsx](file:///e:/Codes/sonaply-erp/src/test/dailyExport.test.tsx) | Vitest (`jsdom`) | 8 UI/helper tests covering Category Overview groupings, negative cancellation return rendering (`-5`, `+5`, `-`), Date Range Ledger Totals sync, Product vs Product+Batch movement summaries, expandable Movement Details, historical bucket caveats, and ASCII CSV export |
| [src/test/openingStockImport.test.tsx](file:///e:/Codes/sonaply-erp/src/test/openingStockImport.test.tsx) | Vitest (`jsdom`) | 11-column XLSX/CSV template & parser (batch `'0'`, `/`, `,`, Excel serial dates), StockList preview conflict blocking, atomic confirm without `addPurchase` |
| [src/test/example.test.ts](file:///e:/Codes/sonaply-erp/src/test/example.test.ts) | Vitest (`jsdom`) | Baseline test harness sanity check |

---

## 9. Quick Reference: Developer Conventions & Events
- **`"erp-stock-updated"` Window Event:** Dispatched across pages (`StockList`, `SalesPage`, etc.) so open views stay synchronized after stock-affecting edits.
- **Database Transactions & Canonical Lock Order:** Always wrap multi-row stock mutations in `db.withTransaction()`, avoid querying before acquiring `FOR UPDATE`, and acquire locks in canonical order (**`sales` → `challans` → `sales_returns` → `sales_return_allocations` → `batches`**) to prevent deadlocks under concurrent requests. Sales-return endpoints map PostgreSQL `40P01` / `40001` transaction conflicts cleanly to HTTP `409 Conflict` via `sendSalesReturnError`.
- **Audit Logging:** Use `logAudit(req, ...)` after committed writes so every change appears in `audit_logs` with actor identity and JSON diffs.
- **Keyboard Shortcuts:** `Alt+S` (Sales), `Alt+C` (Challans), `Alt+P` (Purchases), `Alt+L` (Stock List), and `Enter` advances focus through form inputs/buttons globally ([src/App.tsx](file:///e:/Codes/sonaply-erp/src/App.tsx)).
