# Sonaply ERP — Developer Knowledge Transfer (KT) Documentation

This document provides a complete technical and functional walkthrough of **Sonaply ERP** (Plywood & Laminates Inventory, Sales, Challans & Ledger Management System) so a new developer can understand the architecture, database schema, module-by-module button-to-API-to-DB workflows, and cross-module dependencies.

---

## 1. Tech Stack & Project Structure

- **Frontend:** React 18 + TypeScript + Vite + Tailwind CSS + shadcn/ui (`src/`)
- **Backend:** Node.js + Express 5 (`server/index.js`)
- **Database:** PostgreSQL (`pg` Pool in `server/db.js`, schema in `server/schema.sql`, migrations in `server/migrate.js` & `server/migrations/`)
- **API Client:** `src/lib/store.ts` (centralized typed `fetch` wrapper, data mappers, and helpers)

### Key Directories & Files

| Path | Purpose |
|---|---|
| `src/App.tsx` | Router, Auth gate (`LoginPage`), global `Alt+S/C/P/L` shortcuts, Enter-to-next-field navigation |
| `src/lib/store.ts` | Frontend API client, TypeScript interfaces, snake_case ↔ camelCase mappers, date & CSV helpers |
| `src/pages/*.tsx` | Individual ERP modules (15 pages) |
| `server/index.js` | Express API server, stock deduction/restoration/hold helpers, audit logging |
| `server/ledgerService.js` | PostgreSQL forward historical stock ledger & transaction detail queries |
| `server/db.js` | PostgreSQL connection pool + `withTransaction()` helper |
| `server/auditLogger.js` | Unified `audit_logs` writer (`logAudit`, `resolveActor`) |
| `server/schema.sql` | Canonical PostgreSQL schema & indexes |
| `server/migrate.js` | Idempotent startup/CLI migration runner (`npm run migrate`) |
| `server/migrations/milestone1_batch_identity.js` | Permanent `product_id` & `batch_id` migration (`--preview`, `--apply`, `--verify`) |

### Running Locally

```bash
# 1. Install dependencies (root + server)
npm install
cd server && npm install && cd ..

# 2. Configure server/.env (DB_USER, DB_HOST, DB_NAME, DB_PASSWORD, DB_PORT, PORT)

# 3. Run database migrations
npm run migrate

# 4. Start backend (port 5000 by default)
npm run server

# 5. Start frontend (Vite dev server)
npm run dev
```

---

## 2. Database Schema & Core Relationships

### Core Tables (`server/schema.sql`)

| Table | Primary Key | Key Columns & Foreign Keys | Role |
|---|---|---|---|
| `users` | `id (UUID)` | `name`, `role ('Admin'\|'Staff')`, `email`, `password` | User login & role gating |
| `products` | `id (UUID)` | `name`, `category`, `size`, `barcode`, `status` | Product master |
| `batches` | `id (UUID)` | `product_id → products(id)`, `product_name`, `category`, `batch_number`, `quantity`, `available_qty`, `damage_qty`, `display_qty`, `hold_qty`, `stock_maintain`, `is_nil`, `is_cancelled`, `is_dead_stock`, `date`, `status` | Physical inventory lots; `batches.id` is the **permanent batch identity** |
| `purchases` | `id (UUID)` | `product_id → products(id)`, `batch_id → batches(id)`, `supplier_name`, `product_name`, `batch_number`, `quantity`, `rate`, `total_amount`, `date` | Inward stock purchases |
| `sales` | `id (UUID)` | `product_id → products(id)`, `batch_id → batches(id)`, `order_no`, `customer`, `product`, `batch_no`, `ordered_qty`, `delivered_qty`, `pending_qty`, `stock_category`, `status`, `is_order`, `order_date` | Authoritative stock-deducting orders/sales |
| `challans` | `id (UUID)` | `product_id → products(id)`, `batch_id → batches(id)`, `sales_id → sales(id)`, `challan_no` (`CH-*` or `P-*`), `quantity`, `status`, `is_cancelled`, `is_built`, `bill_no`, `delivery_date` | Delivery & shortage tracking linked to `sales` |
| `sales_returns` | `id (UUID)` | `product_id → products(id)`, `batch_id → batches(id)`, `client_name`, `product_name`, `batch_no`, `quantity`, `receive_date`, `notes` | Customer returns restoring `available_qty` |
| `holds` | `id (UUID)` | `product_id → products(id)`, `batch_id → batches(id)`, `client_name`, `product_name`, `batch_no`, `quantity`, `held_qty`, `hold_date`, `status` | Stock reservations (`available_qty` ↔ `hold_qty`) |
| `clients` | `id (UUID)` | `name (UNIQUE)`, `name_gujarati`, `phone`, `price_category` | Customer master (with Gujarati transliteration for challan printing) |
| `challan_notes` | `id (UUID)` | `note`, `status ('Pending'\|'Completed')`, `created_by` | Internal notes widget on Challans |
| `batch_rename_history` | `id (UUID)` | `batch_id → batches(id)`, `product_id → products(id)`, `old_batch_number`, `new_batch_number`, `is_consumed`, `consumed_sale_id` | Audit trail of batch renames & one-time Sales dropdown notification flag |
| `audit_logs` | `id (BIGSERIAL)` | `user_id`, `username`, `module`, `action`, `entity_type`, `entity_id`, `summary`, `old_data (JSONB)`, `new_data (JSONB)` | System-wide change log |

### Stock Quantities & How They Interact

On every row in `batches`:
- **`quantity`**: Cumulative total inward quantity (initial stock + purchases + manual positive adjustments − deleted/reduced purchases).
- **`available_qty`**: Unreserved sellable stock.
- **`hold_qty`**: Stock reserved for clients via Holds (physically in warehouse, not sellable to others).
- **`display_qty`**: Showroom/display stock (used for `Display` sales or flagged as `Not next Folder`).
- **`damage_qty`**: Damaged stock (used for `Damage` sales).
- **`stock_maintain`**: Minimum stock threshold for low-stock alerts/filtering.
- **Total Physical Stock**: `available_qty + hold_qty + display_qty + damage_qty`.

---

## 3. End-to-End Module Architecture & Link Map

```
[Stock Entry] ──────────────────────┐
                                    ▼
[Purchases] ──(+qty, +avail)──▶ [batches] ◀──(rename / manual edit)── [Stock List]
                                    │   ▲
         ┌──────────────────────────┤   │ (restore on cancel / return)
         ▼                          ▼   │
     [Holds]                     [Sales] ──(creates CH- / P- challans)──┐
  (-avail, +hold)             (-avail/-disp/-dmg)                       │
         │                          │                                   ▼
         │ (release to sale)        ├──────────────▶ [Pending Deliveries (P-)]
         └──────────────────────────┤                       │ (generate CH-)
                                    ▼                       ▼
                            [Challan Page (CH-)] ◀──────────┘
                                    │ (Deliver)
                                    ▼
                        [Delivered Deliveries]
                                    │
                                    ▼
                            [Sales Returns] ──(+avail)──▶ [batches]
                                    │
                                    ▼
    [Daily Export / Ledger] ◀── aggregates purchases, batches, sales, sales_returns by product_id & batch_id
```

---

## 4. Module-by-Module Workflow Guide

### 4.1 Authentication & Users (`LoginPage.tsx`, `UserManagement.tsx`)
- **Routes:** Login gate when `!user`; `/users` (Admin only)
- **How it works:**
  - `LoginPage.tsx` calls `login(email, password)` in `src/lib/store.ts` (sends `POST /api/login` or checks user credentials and stores current user in `localStorage`).
  - Every API request in `src/lib/store.ts` attaches `x-user-id`, `x-username`, and `x-user-role` headers so `server/auditLogger.js` (`resolveActor`) records who made each change.
  - In `UserManagement.tsx` (`/users`):
    - **Add User button** → `addUser()` → `POST /api/users` → inserts into `users` + `audit_logs`.
    - **Delete button** → `deleteUser(id)` → `DELETE /api/users/:id`.

---

### 4.2 Dashboard (`Dashboard.tsx`)
- **Route:** `/`
- **How it works:**
  - On load, calls `getDashboardStats()` → `GET /api/dashboard/stats`.
  - Backend aggregates today's sales, today's purchases, today's active challans, category-wise stock pie chart, and 6-month sales vs purchase trends directly in PostgreSQL.
  - Clicking KPI cards navigates to `/stock`, `/sales`, `/purchases`, or `/challans`.

---

### 4.3 Stock Entry (`StockEntry.tsx`)
- **Route:** `/stock-entry`
- **How it works:**
  - Used for adding initial/manual stock batches directly without creating a supplier purchase invoice.
  - **Submit button:**
    - Calls `addBatch()` (`POST /api/batches`) or `updateBatch()` (`PUT /api/batches/:id`) if matching existing batch.
    - Backend auto-creates the product in `products` (if missing via `resolveProductId`), inserts into `batches` with `product_id`, `quantity`, `available_qty`, `date`, and logs `CREATE` in `audit_logs`.
  - **Reflects in:** `Stock List`, `Sales` dropdown, `Daily Export` (as `Initial / Manual Stock Entry` on `batches.date`).

---

### 4.4 Stock List (`StockList.tsx`)
- **Route:** `/stock` (Shortcut: `Alt+L`)
- **Default Filter:** Initializes `selectedStatus` to `"active"` (`Active Products`) on initial page load.
- **Data Fetching:** Calls `getBatchesPaginated()` (`GET /api/batches?page=1&limit=50&...`), `getDistinctColumnValues()`, and `getSales({ pendingOnly: true })`.
- **Key Actions & Button Flows:**
  1. **Edit Batch / Rename Batch (`Save Changes` button → `handleEditSave`):**
     - Calls `updateBatch(id, finalBatch)` → `PUT /api/batches/:id`.
     - **Important:** `StockList.tsx` preserves the original `batches.date` (never overwrites creation date to today).
     - Backend locks the batch row with `SELECT ... FOR UPDATE`:
       - If `batch_number` changed: checks for duplicate `batch_number` on the same `product_id` and returns **HTTP 409** if another batch already uses that number (preventing silent merging).
       - Preserves `batches.id` (UUID) and `batches.date`.
       - Inserts into `batch_rename_history` with `is_consumed = FALSE` (which triggers the one-time **Recently Updated** badge in the Sales Module).
       - Logs `RENAME` and/or manual stock correction `UPDATE` in `audit_logs`.
     - Dispatches `window.dispatchEvent(new Event("erp-stock-updated"))` so other open views stay in sync.
  2. **Status / Flag Toggles (`Active`/`Inactive`, `Not next Folder` (`is_nil`), `Dead Stock` (`is_cancelled`), `Nil` (`is_dead_stock`)):**
     - Updating `status` syncs `status` to `products` and all `batches` of that product without altering `date`.
  3. **CSV Import (`Import CSV` button → `handleImportFile`):**
     - Loops rows calling `addPurchase()` (`POST /api/purchases`) and `updateBatch()` (`PUT /api/batches/:id`).
  4. **CSV Export:** Downloads filtered batches via `exportCSV()`.

---

### 4.5 Purchase Module (`PurchasePage.tsx`)
- **Route:** `/purchases` (Shortcut: `Alt+P`)
- **Key Actions & Button Flows:**
  1. **Add Purchase (`Save Purchase` button):**
     - Calls `addPurchase()` → `POST /api/purchases`.
     - Inside `db.withTransaction`:
       - Resolves/creates `product_id` via `resolveProductId()`.
       - Looks up matching batch by `(product_id / product_name, normalized batch_number)` (`'0'` fallback).
       - If 1 batch matches: increments `available_qty` and `quantity` on that `batches` row.
       - If 0 batches match: inserts a new `batches` row with `product_id`, `quantity`, `available_qty`, `date`.
       - Inserts into `purchases` with `product_id` and `batch_id`.
       - Runs `resolveNegativeStock()` to offset any prior negative stock on that product.
  2. **Edit Purchase (`Update` button):**
     - Calls `updatePurchase(id, ...)` → `PUT /api/purchases/:id`.
     - Reverts old purchase quantity from the old batch (preferring `oldPurchase.batch_id`), applies new quantity to the new batch, updates `purchases.product_id` & `batch_id`, and runs `resolveNegativeStock()`.
  3. **Delete Purchase (`Delete` button):**
     - Calls `deletePurchase(id)` → `DELETE /api/purchases/:id`.
     - Subtracts `quantity` from `batches.available_qty` and `batches.quantity`, deletes the `purchases` row, and logs `DELETE` in `audit_logs`.
- **Reflects in:** `Stock List` (increases `quantity` & `available_qty`), `Daily Export` (Addition on `purchases.date`).

---

### 4.6 Sales Module (`SalesPage.tsx`)
- **Route:** `/sales` (Shortcut: `Alt+S`)
- **Product Dropdown & "Recently Updated" Badge:**
  - Fetches `getBatches()` and `getRecentBatchUpdateProducts()` (`GET /api/sales/recent-batch-updates`).
  - When searching/selecting a product whose batch was renamed in Stock List (`batch_rename_history.is_consumed = FALSE`), a compact amber **Recently Updated** badge renders beside `Batch: <number>`.
  - Opening, searching, selecting, cancelling, or failing a sale **never** consumes the badge.
- **Key Actions & Button Flows:**
  1. **Record Sale (`Save Sale` button → `handleSubmit`):**
     - Merges duplicate `(product, batch, stockCategory)` lines, then calls `addSaleBulk()` → `POST /api/sales/bulk` (single-item API `POST /api/sales` also exists).
     - Inside `db.withTransaction`:
       - Calls `deductStock(product, batchNo, orderedQty, stockCategory, client)` **immediately at sale creation** (FIFO across matching batches, allowing negative stock if insufficient).
       - Resolves `product_id` and `batch_id` via `resolveBatchIdentity()`.
       - Inserts into `sales` with `product_id`, `batch_id`, `ordered_qty`, `delivered_qty = 0`, `pending_qty = ordered_qty`.
       - Splits fulfillment into `challans` (without deducting stock again!):
         - `fulfillableQty > 0` → creates `CH-xxxx` challan (visible in **Challan Page**).
         - `pendingRemaining > 0` → creates `P-xxxx` draft challan (visible in **Pending Deliveries**).
       - Calls `consumeBatchUpdateNotifications(productId, saleId, client)` to mark `batch_rename_history.is_consumed = TRUE` **only after** the sale succeeds.
     - Frontend refreshes sales, clients, and `refreshRecentBatchUpdates()` so the **Recently Updated** badge disappears immediately after the first successful sale.
  2. **History Tab:**
     - Groups sales by `orderNo`. Allows editing (`PUT /api/orders/group/:orderNo`), confirming (`PUT /api/sales/:id/confirm`), delivering (`PUT /api/sales/:id/deliver`), deleting (`DELETE /api/sales/:id`), or sending WhatsApp reminders.
- **Reflects in:** `Stock List` (immediately deducts `available_qty`/`display_qty`/`damage_qty`), `Challan Page` (`CH-`), `Pending Deliveries` (`P-`), `Daily Export` (Subtraction on `sales.order_date`).

---

### 4.7 Holds Module (`HoldPage.tsx`)
- **Route:** `/holds`
- **Key Actions & Button Flows:**
  1. **Create Hold (`Add Hold`):**
     - Calls `addHold()` → `POST /api/holds`.
     - `allocateHoldStock()` deducts `available_qty` FIFO and increments `hold_qty` on `batches`. Inserts into `holds` with `product_id` and `batch_id`.
     - *Note:* Total physical stock is unchanged because `hold_qty` is still physically in the warehouse.
  2. **Edit Hold Group:**
     - Calls `updateHoldGroup()` → `PUT /api/holds/group` → reverts old holds via `revertHoldStock()`, deletes old rows, and allocates new holds.
  3. **Cancel Hold:**
     - Calls `cancelHold(id)` → `DELETE /api/holds/cancel/:id` → `revertHoldStock()` moves `hold_qty` back to `available_qty`.
  4. **Release Hold to Sale (`Release` button):**
     - Calls `releaseHold(id)` → `DELETE /api/holds/:id` → decrements `hold_qty` on `batches` and creates a `sales` row + `CH-`/`P-` `challans` rows (inheriting `product_id` and `batch_id`) without double-deducting `available_qty`.

---

### 4.8 Challans (`ChallanPage.tsx`), Pending Deliveries (`PendingDeliveries.tsx`), & Delivered Deliveries (`DeliveredDeliveries.tsx`)
- **Routes:** `/challans` (`Alt+C`), `/pending-orders`, `/delivered-orders`
- **Important Business Rule:** **Sales creation** is the authoritative stock deduction. Challans track physical dispatch and do **not** deduct stock again on creation or delivery.
- **Key Flows:**
  1. **Challan Page (`/challans`):**
     - Lists active `CH-` challans.
     - **Confirm Group:** `PUT /api/challans/group/:challanNumber/confirm` (status `Pending` → `Confirmed`).
     - **Deliver Group:** `PUT /api/challans/group/:challanNumber/deliver` (updates `sales.delivered_qty`, `sales.pending_qty`, `sales.status` to `Partial` or `Delivered`, and `challans.status = 'Delivered'`, `delivery_date`).
     - **Cancel Group:** `PUT /api/challans/group/:challanNumber/cancel` (`handleCancelChallanGroup`) → restores stock via `restoreStock()`, marks `challans.is_cancelled = TRUE`, and updates parent `sales`.
     - **Mark Built / Bill No:** `PUT /api/challans/group/:challanNumber/bill`.
     - **Challan Notes:** `GET/POST/PUT/DELETE /api/challan-notes`.
  2. **Pending Deliveries (`/pending-orders`):**
     - Lists `P-` draft challans / unfulfilled sales where stock was insufficient at sale time.
     - **Generate Challan:** `POST /api/challans/group/generate-pending` or converts shortage into `CH-` when stock becomes available.
     - **Cancel Pending Group:** `PUT /api/pending-orders/group/:groupKey/cancel` → restores deducted stock via `restoreStock()`.
  3. **Delivered Deliveries (`/delivered-orders`):**
     - Lists completed `Delivered` challans; allows editing delivered items (`PUT /api/delivered-orders/group/:challanNumber`), which restores old delivered qty and deducts new qty.

---

### 4.9 Sales Returns (`SalesReturnPage.tsx`)
- **Route:** `/sales-returns`
- **Key Actions & Button Flows:**
  1. **Record Return (`Save Return`):**
     - Calls `addSalesReturn()` → `POST /api/sales-returns`.
     - Calls `restoreStock(product_name, batch_no, qty, "Available", client)`, resolves `product_id` & `batch_id`, inserts into `sales_returns`, and runs `reconcileAllProductStocks()` + `resolveNegativeStock()`.
  2. **Edit / Delete Return:**
     - `PUT /api/sales-returns/:id` / `DELETE /api/sales-returns/:id` → reverts old return via `deductStock()` (and re-applies on edit).
- **Reflects in:** `Stock List` (increases `available_qty`), `Daily Export` (Addition on `sales_returns.receive_date`).

---

### 4.10 Daily Export & Historical Stock Ledger (`DailyExport.tsx` + `server/ledgerService.js`)
- **Route:** `/export`
- **How it works:**
  1. **Date Range Stock Ledger (`GET /api/daily-export/ledger`):**
     - Uses PostgreSQL CTEs (`server/ledgerService.js`) to compute forward historical balances:
       - $\text{Opening Stock} = \text{Additions}(< \text{startDate}) - \text{Subtractions}(< \text{startDate})$
       - $\text{Period Additions} = \text{Purchases} + \text{Initial/Manual Batch Stock} + \text{Cancelled Sale Restorations} + \text{Sales Returns}$ within `[\text{startDate}, \text{endDate}]`
       - $\text{Period Subtractions} = \text{Sales}$ (`order_date` within `[\text{startDate}, \text{endDate}]`; challans are not double-counted)
       - $\text{Closing Stock} = \text{Opening Stock} + \text{Period Additions} - \text{Period Subtractions}$
     - Default `product` mode displays **one row per product** with its current/latest `Batch No` (e.g., `1` after renaming `0` → `1`).
     - `product_batch` mode groups by `product_id + batch_id` (surfacing any `batch_id IS NULL` legacy records as `(Unresolved)` without inventing links).
  2. **View / Clean Transaction Modal (`GET /api/daily-export/ledger/transactions`):**
     - Fetches chronological transactions for the selected product/batch within `[startDate, endDate]`.
     - Preserves each transaction's **historical batch number** (`p.batch_number`, `s.batch_no`, `sr.batch_no`, and earliest `batch_rename_history.old_batch_number` for initial batch entries), so pre-rename entries display `Batch: 0` and post-rename entries display `Batch: 1`.
  3. **CSV Exports:**
     - `Export Ledger Totals` / `Export Batch Ledger` (`handleExportLedger`), `Daily Sales`, `Daily Purchases`, `Daily Stock Updates`, `All Daily Data`, and `Category Closing Stock Summary`.

---

### 4.11 Clients (`ClientsPage.tsx`)
- **Route:** `/clients`
- **Key Actions & Button Flows:**
  - **Add / Edit / Delete Client:** `POST /api/clients`, `PUT /api/clients/:id`, `DELETE /api/clients/:id`.
  - **Bulk Excel/CSV Import:** `POST /api/clients/bulk` + `downloadClientTemplate()`.
  - **Gujarati Name Transliteration:** Auto-transliterates client names (`transliterateToGujarati`) for Gujarati challan printing.
- **Reflects in:** `SalesPage`, `ChallanPage`, `PendingDeliveries`, `SalesReturnPage` client autocomplete.

---

## 5. Quick Reference: Cross-Module Events & Conventions
- **`"erp-stock-updated"` Window Event:** Dispatched after stock-changing mutations (`StockList`, `SalesPage`, etc.) so open components refresh their data and notification badges.
- **Transactions & Concurrency:** Backend stock mutations use `db.withTransaction` (`server/db.js`) and row-level locking (`FOR UPDATE`) on critical batch/hold updates.
- **Audit Trail:** Every create/update/delete/rename writes to `audit_logs` via `logAudit()` (`server/auditLogger.js`).
- **Keyboard Navigation:** `Alt+S` (Sales), `Alt+C` (Challans), `Alt+P` (Purchases), `Alt+L` (Stock List), and `Enter` moves focus to the next form field globally (`src/App.tsx`).
