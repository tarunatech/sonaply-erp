const { before, after, beforeEach, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { Client } = require("pg");
const dotenv = require("dotenv");

// Load base credentials from server/.env first WITHOUT overriding explicit overrides,
// then strictly isolate this suite to a dedicated ephemeral test database (`sonaply_erp_test`).
dotenv.config({ path: path.join(__dirname, "..", ".env") });

const TEST_DB_NAME = "sonaply_erp_test";
const targetHost = String(process.env.DB_HOST || "localhost").trim().toLowerCase();
if (targetHost !== "localhost" && targetHost !== "127.0.0.1") {
  throw new Error(
    `Refusing to run PostgreSQL integration tests against non-local host: ${targetHost}`,
  );
}
if (process.env.DB_NAME === TEST_DB_NAME) {
  // Already isolated
} else if (
  process.env.DB_NAME &&
  process.env.DB_NAME !== TEST_DB_NAME &&
  process.env.DB_NAME.toLowerCase().includes("prod")
) {
  throw new Error(`Refusing to touch DB_NAME=${process.env.DB_NAME}`);
}
process.env.DB_NAME = TEST_DB_NAME;

const pgAdminConfig = {
  user: process.env.DB_USER || "postgres",
  host: process.env.DB_HOST || "localhost",
  password: process.env.DB_PASSWORD || "password",
  port: Number(process.env.DB_PORT || 5432),
  database: "postgres",
};

let db;
let app;
let reconcilePendingChallans;
let reconcileAllProductStocks;
let server;
let ensureAuditLogsTable;
let getDailyExportLedger;
let getLedgerTransactions;
let getIstDateString;
let verifyMigration;

const IDS = {
  prodACR145: "10000000-0000-4000-8000-000000000001",
  prodE202: "10000000-0000-4000-8000-000000000002",
  batchACR145_S33: "20000000-0000-4000-8000-000000000001",
  batchACR145_S34: "20000000-0000-4000-8000-000000000002",
  batchE202_0: "20000000-0000-4000-8000-000000000003",
  saleE202: "30000000-0000-4000-8000-000000000001",
  saleACR145: "30000000-0000-4000-8000-000000000002",
  saleACR145_Dup: "30000000-0000-4000-8000-000000000003",
  saleUnresolved: "30000000-0000-4000-8000-000000000004",
  chE202: "40000000-0000-4000-8000-000000000001",
  chACR145: "40000000-0000-4000-8000-000000000002",
  chDelivered: "40000000-0000-4000-8000-000000000003",
};

function requestJson(httpServer, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const addr = httpServer.address();
    const payload = body !== undefined ? JSON.stringify(body) : "";
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: addr.port,
        path: urlPath,
        method,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          try {
            resolve({
              status: res.statusCode,
              body: data ? JSON.parse(data) : null,
            });
          } catch {
            resolve({ status: res.statusCode, body: data });
          }
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function seedStandardOrderFixture() {
  await db.query(
    `TRUNCATE TABLE stock_movements, batch_rename_history, challans, sales_returns, sales, purchases, holds, batches, products, clients, challan_notes, audit_logs RESTART IDENTITY CASCADE`,
  );

  await db.query(
    `INSERT INTO products (id, name, category, status) VALUES
      ($1, 'ACR 145', 'ACRIKA', 'Active'),
      ($2, 'E 202', 'ELITE LAM', 'Active')`,
    [IDS.prodACR145, IDS.prodE202],
  );

  await db.query(
    `INSERT INTO clients (name, phone, price_category) VALUES ('ansh', '7485667589', 'Regular')`,
  );

  await db.query(
    `INSERT INTO batches (id, product_id, product_name, category, batch_number, supplier, quantity, available_qty, display_qty, damage_qty, hold_qty, date, status) VALUES
      ($1, $4, 'ACR 145', 'ACRIKA', 'S-33', 'PALEX', 20, 10, 5, 3, 0, '2026-12-01', 'Active'),
      ($2, $4, 'ACR 145', 'ACRIKA', 'S-34', 'PALEX', 16, 16, 0, 0, 0, '2026-12-02', 'Active'),
      ($3, $5, 'E 202', 'ELITE LAM', '0', 'PALEX', 75, 65, 0, 0, 0, '2026-12-01', 'Active')`,
    [IDS.batchACR145_S33, IDS.batchACR145_S34, IDS.batchE202_0, IDS.prodACR145, IDS.prodE202],
  );

  await db.query(
    `INSERT INTO purchases (product_id, batch_id, supplier_name, product_name, category, quantity, rate, total_amount, batch_number, date) VALUES
      ($1, $3, 'PALEX', 'ACR 145', 'ACRIKA', 20, 0, 0, 'S-33', '2026-12-01'),
      ($1, $4, 'PALEX', 'ACR 145', 'ACRIKA', 16, 0, 0, 'S-34', '2026-12-02'),
      ($2, $5, 'PALEX', 'E 202', 'ELITE LAM', 75, 0, 0, '0', '2026-12-01')`,
    [IDS.prodACR145, IDS.prodE202, IDS.batchACR145_S33, IDS.batchACR145_S34, IDS.batchE202_0],
  );

  await db.query(
    `INSERT INTO sales (id, order_no, customer, client_phone, product, category, ordered_qty, delivered_qty, pending_qty, rate, "GST", total_price, order_date, value_category, batch_no, remarks, status, stock_category, damage_qty, product_id, batch_id) VALUES
      ($1, 'ORD-MXZNZAD6', 'ansh', '7485667589', 'E 202', 'Regular', 10, 0, 10, 0, 0, 0, '2026-12-23', 'Standard', '0', '', 'Pending', 'Available', 0, $3, $5),
      ($2, 'ORD-MXZNZAD6', 'ansh', '7485667589', 'ACR 145', 'Regular', 10, 0, 10, 0, 0, 0, '2026-12-23', 'Standard', 'S-33', '', 'Pending', 'Available', 0, $4, $6)`,
    [IDS.saleE202, IDS.saleACR145, IDS.prodE202, IDS.prodACR145, IDS.batchE202_0, IDS.batchACR145_S33],
  );

  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, stock_category, product_id, batch_id, is_printed, is_built, is_cancelled) VALUES
      ($1, 'CH-0184', $3, 'ansh', '7485667589', 'E 202', '0', 10, 'Confirmed', '2026-12-23', '', 'Available', $5, $7, FALSE, FALSE, FALSE),
      ($2, 'CH-0184', $4, 'ansh', '7485667589', 'ACR 145', 'S-33', 10, 'Confirmed', '2026-12-23', '', 'Available', $6, $8, FALSE, FALSE, FALSE)`,
    [IDS.chE202, IDS.chACR145, IDS.saleE202, IDS.saleACR145, IDS.prodE202, IDS.prodACR145, IDS.batchE202_0, IDS.batchACR145_S33],
  );
}

before(async () => {
  const admin = new Client(pgAdminConfig);
  await admin.connect();
  try {
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [TEST_DB_NAME],
    );
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB_NAME}`);
    await admin.query(`CREATE DATABASE ${TEST_DB_NAME}`);
  } finally {
    await admin.end();
  }

  const schemaSql = fs.readFileSync(
    path.join(__dirname, "..", "schema.sql"),
    "utf8",
  );
  const schemaClient = new Client({
    ...pgAdminConfig,
    database: TEST_DB_NAME,
  });
  await schemaClient.connect();
  try {
    await schemaClient.query(schemaSql);
  } finally {
    await schemaClient.end();
  }

  db = require("../db");
  const currentDbRes = await db.query("SELECT current_database() AS name");
  assert.equal(
    currentDbRes.rows[0].name,
    TEST_DB_NAME,
    "Integration test must execute strictly on isolated sonaply_erp_test database",
  );

  ({ ensureAuditLogsTable } = require("../auditLogger"));
  await ensureAuditLogsTable();
  ({ getIstDateString } = require("../stockService"));
  ({ verifyMigration } = require("../migrations/milestone2_stock_movements"));
  ({ getDailyExportLedger, getLedgerTransactions } = require("../ledgerService"));
  ({ app, reconcilePendingChallans, reconcileAllProductStocks } = require("../index"));

  server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  if (db?.pool) {
    await db.pool.end();
  }

  const admin = new Client(pgAdminConfig);
  await admin.connect();
  try {
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [TEST_DB_NAME],
    );
    await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB_NAME}`);
  } finally {
    await admin.end();
  }
});

beforeEach(async () => {
  await seedStandardOrderFixture();
});

test("PG Rollback: invalid update or mid-transaction failure leaves sales, challans, and all batch stock buckets untouched", async () => {
  // Missing E 202 triggers 409 inside transaction -> full ROLLBACK
  const resOmitted = await requestJson(server, "PUT", "/api/orders/group/ORD-MXZNZAD6", {
    customer: "ansh",
    date: "2026-12-23",
    originalSalesIds: [IDS.saleACR145],
    items: [
      { id: IDS.saleACR145, salesId: IDS.saleACR145, productName: "ACR 145", batchNo: "S-33", quantity: 5, stockCategory: "Available" },
    ],
  });
  assert.equal(resOmitted.status, 409);

  // Also test DELIVERED error mid-transaction: item 1 has qty increase, item 2 attempts delivered reduction -> 409 rollback!
  await db.query("UPDATE challans SET status = 'Delivered'");
  await db.query("UPDATE sales SET delivered_qty = 10, pending_qty = 0, status = 'Delivered'");

  const resDelFail = await requestJson(server, "PUT", "/api/delivered-orders/group/CH-0184", {
    customer: "ansh",
    date: "2026-12-23",
    originalChallanIds: [IDS.chE202, IDS.chACR145],
    removedChallanIds: [],
    items: [
      { id: IDS.chE202, salesId: IDS.saleE202, productName: "E 202", batchNo: "0", quantity: 14, stockCategory: "Available" },
      { id: IDS.chACR145, salesId: IDS.saleACR145, productName: "ACR 145", batchNo: "S-33", quantity: 5, stockCategory: "Available" },
    ],
  });
  assert.equal(resDelFail.status, 409);

  const batchesRes = await db.query(
    `SELECT id, available_qty, display_qty, damage_qty, hold_qty FROM batches ORDER BY id`,
  );
  const bAcr = batchesRes.rows.find((r) => r.id === IDS.batchACR145_S33);
  const bE202 = batchesRes.rows.find((r) => r.id === IDS.batchE202_0);
  assert.equal(Number(bAcr.available_qty), 10);
  assert.equal(Number(bAcr.display_qty), 5);
  assert.equal(Number(bAcr.damage_qty), 3);
  assert.equal(Number(bAcr.hold_qty), 0);
  assert.equal(Number(bE202.available_qty), 65);

  const chRes = await db.query(`SELECT id, quantity, status FROM challans ORDER BY id`);
  assert.equal(chRes.rows.length, 2);
  assert.equal(chRes.rows.find((c) => c.id === IDS.chE202).quantity, 10);
});

test("PG Delivered Protection: rejects removedChallanIds & reductions, accepts reordered increase by delta only without restoring", async () => {
  await db.query("UPDATE challans SET status = 'Delivered'");
  await db.query("UPDATE sales SET delivered_qty = 10, pending_qty = 0, status = 'Delivered'");

  // Reject explicit removal of a Delivered row
  const resDelete = await requestJson(server, "PUT", "/api/delivered-orders/group/CH-0184", {
    customer: "ansh",
    date: "2026-12-23",
    originalChallanIds: [IDS.chE202, IDS.chACR145],
    removedChallanIds: [IDS.chE202],
    items: [
      { id: IDS.chACR145, salesId: IDS.saleACR145, productName: "ACR 145", batchNo: "S-33", quantity: 10, stockCategory: "Available" },
    ],
  });
  assert.equal(resDelete.status, 409);

  // Reject unknown challan ID
  const resUnknown = await requestJson(server, "PUT", "/api/delivered-orders/group/CH-0184", {
    customer: "ansh",
    date: "2026-12-23",
    originalChallanIds: [IDS.chE202, IDS.chACR145],
    items: [
      { id: "40000000-0000-4000-8000-999999999999", salesId: IDS.saleE202, productName: "E 202", batchNo: "0", quantity: 10, stockCategory: "Available" },
      { id: IDS.chACR145, salesId: IDS.saleACR145, productName: "ACR 145", batchNo: "S-33", quantity: 10, stockCategory: "Available" },
    ],
  });
  assert.equal(resUnknown.status, 409);

  // Reordered payload [chACR145, chE202] increasing ACR 145 10 -> 13 (3 units deducted -> available_qty goes 10 -> 7)
  const resOk = await requestJson(server, "PUT", "/api/delivered-orders/group/CH-0184", {
    customer: "ansh",
    date: "2026-12-23",
    originalChallanIds: [IDS.chACR145, IDS.chE202],
    removedChallanIds: [],
    items: [
      { id: IDS.chACR145, salesId: IDS.saleACR145, productName: "ACR 145", batchNo: "S-33", quantity: 13, stockCategory: "Available" },
      { id: IDS.chE202, salesId: IDS.saleE202, productName: "E 202", batchNo: "0", quantity: 10, stockCategory: "Available" },
    ],
  });
  assert.equal(resOk.status, 200);

  const bAcr = (await db.query(`SELECT available_qty FROM batches WHERE id = $1`, [IDS.batchACR145_S33])).rows[0];
  const bE202 = (await db.query(`SELECT available_qty FROM batches WHERE id = $1`, [IDS.batchE202_0])).rows[0];
  assert.equal(Number(bAcr.available_qty), 7);
  assert.equal(Number(bE202.available_qty), 65);

  const salesRows = (await db.query(`SELECT id, ordered_qty, delivered_qty, batch_id, product_id FROM sales ORDER BY id`)).rows;
  assert.equal(salesRows.find((s) => s.id === IDS.saleACR145).ordered_qty, 13);
  assert.equal(salesRows.find((s) => s.id === IDS.saleACR145).delivered_qty, 13);
  assert.equal(salesRows.find((s) => s.id === IDS.saleACR145).batch_id, IDS.batchACR145_S33);
  assert.equal(salesRows.find((s) => s.id === IDS.saleE202).ordered_qty, 10);
});

test("PG Challan Group Update: partial delivery + batch change affects only undelivered stock and preserves Delivered batch & FK", async () => {
  // Reconfigure ACR 145 sale to ordered=10, delivered=4 (CH-0100 Delivered on S-33), pending=6 (CH-0184 Confirmed on S-33)
  await db.query(`DELETE FROM challans WHERE id = $1`, [IDS.chE202]);
  await db.query(`DELETE FROM sales WHERE id = $1`, [IDS.saleE202]);
  await db.query(
    `UPDATE sales SET delivered_qty = 4, pending_qty = 6, status = 'Partial' WHERE id = $1`,
    [IDS.saleACR145],
  );
  await db.query(`UPDATE challans SET quantity = 6 WHERE id = $1`, [IDS.chACR145]);
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, stock_category, product_id, batch_id, is_cancelled)
     VALUES ($1, 'CH-0100', $2, 'ansh', '7485667589', 'ACR 145', 'S-33', 4, 'Delivered', '2026-12-22', '', 'Available', $3, $4, FALSE)`,
    [IDS.chDelivered, IDS.saleACR145, IDS.prodACR145, IDS.batchACR145_S33],
  );

  // Move pending 6 from S-33 (avail 10 -> 16) to S-34 (avail 16 -> 10)
  const res = await requestJson(server, "PUT", "/api/challans/group/CH-0184", {
    customer: "ansh",
    date: "2026-12-23",
    originalChallanIds: [IDS.chACR145],
    originalSalesIds: [IDS.saleACR145],
    removedChallanIds: [],
    items: [
      { id: IDS.chACR145, salesId: IDS.saleACR145, productName: "ACR 145", batchNo: "S-34", quantity: 10, stockCategory: "Available" },
    ],
  });
  assert.equal(res.status, 200);

  const s33 = (await db.query(`SELECT available_qty FROM batches WHERE id = $1`, [IDS.batchACR145_S33])).rows[0];
  const s34 = (await db.query(`SELECT available_qty FROM batches WHERE id = $1`, [IDS.batchACR145_S34])).rows[0];
  assert.equal(Number(s33.available_qty), 16, "Restored ONLY 6 undelivered to S-33");
  assert.equal(Number(s34.available_qty), 10, "Deducted ONLY 6 pending from S-34");

  const delCh = (await db.query(`SELECT batch_no, batch_id, quantity, status FROM challans WHERE id = $1`, [IDS.chDelivered])).rows[0];
  assert.equal(delCh.status, "Delivered");
  assert.equal(delCh.batch_no, "S-33");
  assert.equal(delCh.batch_id, IDS.batchACR145_S33);
  assert.equal(delCh.quantity, 4);

  const activeCh = (await db.query(`SELECT batch_no, batch_id, product_id, quantity FROM challans WHERE id = $1`, [IDS.chACR145])).rows[0];
  assert.equal(activeCh.batch_no, "S-34");
  assert.equal(activeCh.batch_id, IDS.batchACR145_S34);
  assert.equal(activeCh.product_id, IDS.prodACR145);
  assert.equal(activeCh.quantity, 10 - 4);
});

test("PG Multi-line Negative Stock + mergedSalesIds Consolidation + Stale Contract Check", async () => {
  // Replace sales with TWO rows sharing (ACR 145, S-33, Available): 4 + 6, and set batch available_qty = -3
  await db.query(`DELETE FROM challans`);
  await db.query(`DELETE FROM sales`);
  await db.query(`UPDATE batches SET available_qty = -3 WHERE id = $1`, [IDS.batchACR145_S33]);
  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, order_date, batch_no, status, stock_category, product_id, batch_id) VALUES
      ($1, 'ORD-NEG1', 'ansh', 'ACR 145', 'Regular', 4, 0, 4, '2026-12-23', 'S-33', 'Pending', 'Available', $3, $4),
      ($2, 'ORD-NEG1', 'ansh', 'ACR 145', 'Regular', 6, 0, 6, '2026-12-23', 'S-33', 'Pending', 'Available', $3, $4)`,
    [IDS.saleACR145, IDS.saleACR145_Dup, IDS.prodACR145, IDS.batchACR145_S33],
  );

  // Stale request omitting originalSalesIds cannot recreate/add lines
  const staleRes = await requestJson(server, "PUT", "/api/orders/group/ORD-NEG1", {
    customer: "ansh",
    date: "2026-12-23",
    items: [
      { id: IDS.saleACR145, salesId: IDS.saleACR145, productName: "ACR 145", batchNo: "S-33", quantity: 4, stockCategory: "Available" },
      { id: IDS.saleACR145_Dup, salesId: IDS.saleACR145_Dup, productName: "ACR 145", batchNo: "S-33", quantity: 6, stockCategory: "Available" },
      { productName: "E 202", batchNo: "0", quantity: 2, stockCategory: "Available" },
    ],
  });
  assert.equal(staleRes.status, 409);

  // Consolidate duplicates via mergedSalesIds (qty 12) + add a Display bucket edit on new line
  // Pool starts at -3 -> restore (4 + 6) = +7 -> deduct 12 = -5 deficit (CH- = 7, P- = 5)
  const okRes = await requestJson(server, "PUT", "/api/orders/group/ORD-NEG1", {
    customer: "ansh",
    date: "2026-12-23",
    originalSalesIds: [IDS.saleACR145, IDS.saleACR145_Dup],
    removedSalesIds: [],
    items: [
      {
        id: IDS.saleACR145,
        salesId: IDS.saleACR145,
        mergedSalesIds: [IDS.saleACR145, IDS.saleACR145_Dup],
        productName: "ACR 145",
        batchNo: "S-33",
        quantity: 12,
        stockCategory: "Available",
      },
      {
        productName: "ACR 145",
        batchNo: "S-33",
        quantity: 2,
        stockCategory: "Display",
      },
    ],
  });
  assert.equal(okRes.status, 200, JSON.stringify(okRes.body));

  const bAcr = (await db.query(`SELECT available_qty, display_qty FROM batches WHERE id = $1`, [IDS.batchACR145_S33])).rows[0];
  assert.equal(Number(bAcr.available_qty), -5);
  assert.equal(Number(bAcr.display_qty), 3); // 5 - 2 = 3

  const chRows = (await db.query(`SELECT challan_no, quantity, stock_category, product_id, batch_id FROM challans WHERE sales_id = $1 ORDER BY challan_no`, [IDS.saleACR145])).rows;
  assert.equal(chRows.find((c) => c.challan_no.startsWith("CH-")).quantity, 7);
  assert.equal(chRows.find((c) => c.challan_no.startsWith("P-")).quantity, 5);
  assert.equal(chRows[0].product_id, IDS.prodACR145);
  assert.equal(chRows[0].batch_id, IDS.batchACR145_S33);
});

test("PG Ledger SQL: cancelled-sale accounting across all date boundaries + unresolved getLedgerTransactions", async () => {
  await db.query(`TRUNCATE TABLE batch_rename_history, challans, sales_returns, sales, purchases, holds, batches, products, clients RESTART IDENTITY CASCADE`);

  await db.query(
    `INSERT INTO products (id, name, category, status) VALUES ($1, 'ACR 145', 'ACRIKA', 'Active')`,
    [IDS.prodACR145],
  );
  // Batch qty=50 (purchased=50 on 2026-12-01)
  await db.query(
    `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status)
     VALUES ($1, $2, 'ACR 145', 'ACRIKA', 'S-33', 50, 50, '2026-12-01', 'Active')`,
    [IDS.batchACR145_S33, IDS.prodACR145],
  );
  await db.query(
    `INSERT INTO purchases (product_id, batch_id, supplier_name, product_name, category, quantity, rate, total_amount, batch_number, date)
     VALUES ($1, $2, 'PALEX', 'ACR 145', 'ACRIKA', 50, 0, 0, 'S-33', '2026-12-01')`,
    [IDS.prodACR145, IDS.batchACR145_S33],
  );

  // Sales covering all 5 cancelled-sale scenarios:
  // 1) Active sale within period [2026-12-20, 2026-12-23]: qty 4 on 2026-12-21
  // 2) Sale & Cancel within period: qty 6 on 2026-12-21, cancelled 2026-12-22
  // 3) Sale BEFORE period (2026-12-18), cancelled WITHIN period (2026-12-22): qty 5
  // 4) Sale WITHIN period (2026-12-21), cancelled AFTER period (2026-12-26): qty 3
  // 5) Sale & Cancel both BEFORE period (2026-12-15 / 2026-12-16): qty 8 (net zero in openingStock)
  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, order_date, batch_no, status, product_id, batch_id, created_at, updated_at) VALUES
      ('30000000-0000-4000-8000-000000000011', 'O1', 'c', 'ACR 145', 'ACRIKA', 4, '2026-12-21', 'S-33', 'Confirmed', $1, $2, '2026-12-21', '2026-12-21'),
      ('30000000-0000-4000-8000-000000000012', 'O2', 'c', 'ACR 145', 'ACRIKA', 6, '2026-12-21', 'S-33', 'Cancelled', $1, $2, '2026-12-21', '2026-12-22'),
      ('30000000-0000-4000-8000-000000000013', 'O3', 'c', 'ACR 145', 'ACRIKA', 5, '2026-12-18', 'S-33', 'Cancelled', $1, $2, '2026-12-18', '2026-12-22'),
      ('30000000-0000-4000-8000-000000000014', 'O4', 'c', 'ACR 145', 'ACRIKA', 3, '2026-12-21', 'S-33', 'Cancelled', $1, $2, '2026-12-21', '2026-12-26'),
      ('30000000-0000-4000-8000-000000000015', 'O5', 'c', 'ACR 145', 'ACRIKA', 8, '2026-12-15', 'S-33', 'Cancelled', $1, $2, '2026-12-15', '2026-12-16')`,
    [IDS.prodACR145, IDS.batchACR145_S33],
  );

  // Add one UNRESOLVED sales_return (batch_id IS NULL) on 2026-12-22 with qty 2
  await db.query(
    `INSERT INTO sales_returns (product_id, batch_id, client_name, product_name, quantity, batch_no, receive_date)
     VALUES ($1, NULL, 'c', 'ACR 145', 2, 'UNKNOWN', '2026-12-22')`,
    [IDS.prodACR145],
  );

  // Verify product_batch mode
  const batchLedger = await getDailyExportLedger({
    startDate: "2026-12-20",
    endDate: "2026-12-23",
    viewMode: "product_batch",
  });
  const s33Row = batchLedger.items.find((i) => i.batchId === IDS.batchACR145_S33);
  // Before 2026-12-20: +50 (purchase) -5 (O3) -8 (O5) +8 (O5 cancel) = 45 openingStock
  // In [20..23]: additions = +6 (O2 cancel) + 5 (O3 cancel) = 11 cancelRestoredQty
  //             subtractions = 4 (O1) + 6 (O2) + 3 (O4) = 13 totalSubtractions (O4 cancelled AFTER period on Dec 26!)
  // Closing = 45 + 11 - 13 = 43
  assert.equal(s33Row.openingStock, 45);
  assert.equal(s33Row.cancelRestoredQty, 11);
  assert.equal(s33Row.totalSubtractions, 13);
  assert.equal(s33Row.closingStockAtEnd, 43);

  const unresolvedBatchRow = batchLedger.items.find((i) => i.batchId === null && i.productId === IDS.prodACR145);
  assert.ok(unresolvedBatchRow);
  assert.equal(unresolvedBatchRow.salesReturnQty, 2);

  // Verify product mode totals reconcile: Opening (45) + SalesReturn (2) + CancelRestored (11) - Sold (13) = Closing (45)
  const prodLedger = await getDailyExportLedger({
    startDate: "2026-12-20",
    endDate: "2026-12-23",
    viewMode: "product",
  });
  const prodRow = prodLedger.items.find((i) => i.productId === IDS.prodACR145);
  assert.equal(prodRow.openingStock, 45);
  assert.equal(prodRow.salesReturnQty, 2);
  assert.equal(prodRow.cancelRestoredQty, 11);
  assert.equal(prodRow.totalSubtractions, 13);
  assert.equal(prodRow.closingStockAtEnd, 45);

  // Verify getLedgerTransactions unresolvedOnly: MUST return ONLY batch_id IS NULL row (qty 2), NOT S-33 rows
  const unresolvedTxs = await getLedgerTransactions({
    batchId: null,
    productId: IDS.prodACR145,
    unresolvedOnly: true,
    startDate: "2026-12-20",
    endDate: "2026-12-23",
  });
  assert.equal(unresolvedTxs.length, 1);
  assert.equal(unresolvedTxs[0].source, "sales_return");
  assert.equal(unresolvedTxs[0].qty, 2);

  // Verify S-33 getLedgerTransactions returns S-33 transactions ONLY (O1, O2, O2 cancel, O3 cancel, O4 — 5 rows, NOT O4 cancel on Dec 26 and NOT unresolved sales_return)
  const s33Txs = await getLedgerTransactions({
    batchId: IDS.batchACR145_S33,
    startDate: "2026-12-20",
    endDate: "2026-12-23",
  });
  assert.equal(s33Txs.length, 5);
  assert.ok(s33Txs.some((t) => t.source === "sale_cancel" && t.qty === 5));
  assert.ok(s33Txs.some((t) => t.source === "sale_cancel" && t.qty === 6));
  assert.ok(!s33Txs.some((t) => t.source === "sales_return"));
});

test("PG Concurrency & Idempotency: Promise.all concurrent challan cancellation restores stock exactly once and preserves ordered_qty", async () => {
  const createRes = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "ansh",
    clientPhone: "7485667589",
    orderDate: "2026-12-23",
    category: "Regular",
    items: [
      {
        productName: "ACR 145",
        batchNo: "S-33",
        quantity: 6,
        stockCategory: "Available",
      },
    ],
  });
  assert.equal(createRes.status, 200);
  const createdSale = createRes.body[0];
  assert.ok(createdSale.id);

  // Batch S-33 started with 10 available -> now 4 available
  const afterCreateBatch = await db.query(
    "SELECT available_qty FROM batches WHERE id = $1",
    [IDS.batchACR145_S33],
  );
  assert.equal(Number(afterCreateBatch.rows[0].available_qty), 4);

  const chRes = await db.query(
    "SELECT challan_no FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE",
    [createdSale.id],
  );
  const challanNo = chRes.rows[0].challan_no;

  // Fire two truly concurrent cancellation requests against real PostgreSQL FOR UPDATE + stock_movements
  const [c1, c2] = await Promise.all([
    requestJson(server, "PUT", `/api/challans/cancel/${encodeURIComponent(challanNo)}`),
    requestJson(server, "PUT", `/api/challans/cancel/${encodeURIComponent(challanNo)}`),
  ]);
  assert.equal(c1.status, 200);
  assert.equal(c2.status, 200);

  const afterCancelBatch = await db.query(
    "SELECT available_qty FROM batches WHERE id = $1",
    [IDS.batchACR145_S33],
  );
  assert.equal(
    Number(afterCancelBatch.rows[0].available_qty),
    10,
    "Concurrent cancellation must restore 6 units exactly once (4 + 6 = 10)",
  );

  const saleAfter = await db.query("SELECT * FROM sales WHERE id = $1", [
    createdSale.id,
  ]);
  assert.equal(Number(saleAfter.rows[0].ordered_qty), 6, "ordered_qty must remain 6");
  assert.equal(Number(saleAfter.rows[0].cancelled_qty), 6);
  assert.equal(Number(saleAfter.rows[0].pending_qty), 0);
  assert.equal(saleAfter.rows[0].status, "Cancelled");

  const chAfter = await db.query(
    "SELECT restored_qty, is_cancelled, status FROM challans WHERE sales_id = $1",
    [createdSale.id],
  );
  assert.equal(chAfter.rows[0].is_cancelled, true);
  assert.equal(Number(chAfter.rows[0].restored_qty), 6);

  const cancelMoves = await db.query(
    "SELECT * FROM stock_movements WHERE source_type = 'challan_cancel_restore'",
  );
  assert.equal(cancelMoves.rows.length, 1, "Only one cancellation movement row may be created");
  assert.equal(Number(cancelMoves.rows[0].quantity), 6);
});

test("PG Multi-Bucket, Renamed Batch & Negative Balance: Display/Damage cancel, batch_rename_history restore without phantom batch, and negative available_qty allowed", async () => {
  // 1. Order against Display (4 available in fixture) -> create sale for Display qty 2 + Damage qty 1 + Available qty 15 (S-33 only has 10 -> -5 negative allowed, splits CH=10 & P=5)
  const bulkRes = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "ansh",
    clientPhone: "7485667589",
    orderDate: "2026-12-23",
    category: "Regular",
    items: [
      { productName: "ACR 145", batchNo: "S-33", quantity: 2, stockCategory: "Display" },
      { productName: "ACR 145", batchNo: "S-33", quantity: 1, stockCategory: "Damage" },
      { productName: "ACR 145", batchNo: "S-33", quantity: 15, stockCategory: "Available" },
    ],
  });
  assert.equal(bulkRes.status, 200);
  const availSale = bulkRes.body.find((s) => s.stock_category === "Available");

  const bAfterBulk = await db.query(
    "SELECT available_qty, display_qty, damage_qty FROM batches WHERE id = $1",
    [IDS.batchACR145_S33],
  );
  assert.equal(Number(bAfterBulk.rows[0].display_qty), 3);
  assert.equal(Number(bAfterBulk.rows[0].damage_qty), 2);
  assert.equal(Number(bAfterBulk.rows[0].available_qty), -5, "Negative available_qty must remain intentionally allowed");

  // 2. Rename S-33 -> S-33-RENAMED and create batch_rename_history
  await db.query(
    "UPDATE batches SET batch_number = 'S-33-RENAMED' WHERE id = $1",
    [IDS.batchACR145_S33],
  );
  await db.query(
    `INSERT INTO batch_rename_history (product_id, batch_id, old_batch_number, new_batch_number) VALUES ($1, $2, 'S-33', 'S-33-RENAMED')`,
    [IDS.prodACR145, IDS.batchACR145_S33],
  );

  // 3. Cancel only the P- pending challan (qty 5) for the Available sale; CH- (qty 10) must stay Confirmed in sales.pending_qty!
  const pRow = await db.query(
    "SELECT challan_no FROM challans WHERE sales_id = $1 AND challan_no LIKE 'P-%'",
    [availSale.id],
  );
  assert.equal(pRow.rows.length, 1);

  const cancelP = await requestJson(
    server,
    "PUT",
    `/api/pending-orders/group/${encodeURIComponent(pRow.rows[0].challan_no)}/cancel`,
  );
  assert.equal(cancelP.status, 200);

  const saleCheck = await db.query("SELECT * FROM sales WHERE id = $1", [availSale.id]);
  assert.equal(Number(saleCheck.rows[0].ordered_qty), 15);
  assert.equal(Number(saleCheck.rows[0].cancelled_qty), 5);
  assert.equal(Number(saleCheck.rows[0].pending_qty), 10, "Active CH- challan stays pending_qty = 10");

  // No phantom batch should be created by restoreStock after rename
  const phantomCheck = await db.query(
    "SELECT COUNT(*)::int AS cnt FROM batches WHERE product_name = 'ACR 145'",
  );
  assert.equal(phantomCheck.rows[0].cnt, 2, "Must not create phantom S-33 batch after rename");

  // Now cancel the CH- challan too -> Display (2), Damage (1), and Available (10) restore to their exact buckets
  const chRow = await db.query(
    "SELECT challan_no FROM challans WHERE sales_id = $1 AND challan_no LIKE 'CH-%'",
    [availSale.id],
  );
  const cancelCH = await requestJson(
    server,
    "PUT",
    `/api/challans/cancel/${encodeURIComponent(chRow.rows[0].challan_no)}`,
  );
  assert.equal(cancelCH.status, 200);

  const bFinal = await db.query(
    "SELECT available_qty, display_qty, damage_qty FROM batches WHERE id = $1",
    [IDS.batchACR145_S33],
  );
  assert.equal(Number(bFinal.rows[0].display_qty), 5);
  assert.equal(Number(bFinal.rows[0].damage_qty), 3);
  assert.equal(Number(bFinal.rows[0].available_qty), 10);
});

test("PG Daily Export Ledger handles legacy P-3769 (restored_qty = 2, ordered_qty = 0) and live stock_movements with zero discrepancy", async () => {
  const todayStr = getIstDateString();
  await db.query(
    `TRUNCATE TABLE stock_movements, batch_rename_history, challans, sales_returns, sales, purchases, holds, batches, products, clients, challan_notes, audit_logs RESTART IDENTITY CASCADE`,
  );
  await db.query(
    `INSERT INTO products (id, name, category, status) VALUES
      ($1, 'ACR 145', 'ACRIKA', 'Active'),
      ($2, 'E 202', 'ELITE LAM', 'Active')`,
    [IDS.prodACR145, IDS.prodE202],
  );
  await db.query(
    `INSERT INTO batches (id, product_id, product_name, category, batch_number, supplier, quantity, available_qty, display_qty, damage_qty, hold_qty, date, status) VALUES
      ($1, $3, 'ACR 145', 'ACRIKA', 'S-33', 'PALEX', 20, 20, 0, 0, 0, '2026-12-01', 'Active'),
      ($2, $4, 'E 202', 'ELITE LAM', '0', 'PALEX', 10, 10, 0, 0, 0, '2026-12-01', 'Active')`,
    [IDS.batchACR145_S33, IDS.batchE202_0, IDS.prodACR145, IDS.prodE202],
  );
  await db.query(
    `INSERT INTO purchases (product_id, batch_id, supplier_name, product_name, category, quantity, rate, total_amount, batch_number, date) VALUES
      ($1, $3, 'PALEX', 'ACR 145', 'ACRIKA', 20, 0, 0, 'S-33', '2026-12-01'),
      ($2, $4, 'PALEX', 'E 202', 'ELITE LAM', 10, 0, 0, '0', '2026-12-01')`,
    [IDS.prodACR145, IDS.prodE202, IDS.batchACR145_S33, IDS.batchE202_0],
  );

  // Legacy P-3769: sales.ordered_qty = 0, but cancelled challan P-3769 has restored_qty = 2, plus a companion duplicate NULL-restored_qty row
  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, order_date, batch_no, status, product_id, batch_id)
     VALUES ($1, 'ORD-LEGACY', 'legacy', 'ACR 145', 'ACRIKA', 0, '2026-12-20', 'S-33', 'Cancelled', $2, $3)`,
    [IDS.saleACR145, IDS.prodACR145, IDS.batchACR145_S33],
  );
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, restored_qty, status, is_cancelled, cancelled_at, product_id, batch_id) VALUES
      ($1, 'P-3769', $3, 'legacy', 'ACR 145', 'S-33', 2, 2, 'Cancelled', TRUE, '2026-12-22 10:00:00', $4, $5),
      ($2, 'P-3769-DUP', $3, 'legacy', 'ACR 145', 'S-33', 2, NULL, 'Cancelled', TRUE, '2026-12-22 10:05:00', $4, $5)`,
    [IDS.chE202, IDS.chACR145, IDS.saleACR145, IDS.prodACR145, IDS.batchACR145_S33],
  );

  // Live API sale + cancel on E 202 using todayStr -> uses stock_movements
  const saleRes = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "ansh",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "E 202", batchNo: "0", quantity: 4, stockCategory: "Available" }],
  });
  assert.equal(saleRes.status, 200);
  const chE202Live = await db.query(
    "SELECT challan_no FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE",
    [saleRes.body[0].id],
  );
  const cancelLive = await requestJson(
    server,
    "PUT",
    `/api/challans/cancel/${encodeURIComponent(chE202Live.rows[0].challan_no)}`,
  );
  assert.equal(cancelLive.status, 200);

  const ledger = await getDailyExportLedger({
    startDate: "2026-12-01",
    endDate: todayStr,
    viewMode: "product_batch",
  });

  const acrRow = ledger.items.find((i) => i.batchId === IDS.batchACR145_S33);
  assert.equal(acrRow.cancelRestoredQty, 2, "Legacy P-3769 must report +2 (and NOT double-count NULL companion)");

  const e202Row = ledger.items.find((i) => i.batchId === IDS.batchE202_0);
  assert.equal(e202Row.purchasedQty, 10);
  assert.equal(e202Row.totalSubtractions, 4);
  assert.equal(e202Row.cancelRestoredQty, 4);
  assert.equal(e202Row.closingStockAtEnd, 10);
  assert.equal(e202Row.discrepancy, 0);
  assert.equal(e202Row.isMismatch, false);
});

test("PG Holds Workflows: POST/PUT/DELETE-cancel/DELETE-release + legacy fallback record valid movement_type without polluting Daily Export", async () => {
  const todayStr = getIstDateString();

  // 1. POST /api/holds (ACR 145 S-33 starts with 10 available, 0 hold)
  const holdCreate = await requestJson(server, "POST", "/api/holds", {
    client_name: "ansh",
    client_phone: "7485667589",
    product_name: "ACR 145",
    category: "Regular",
    quantity: 4,
    batch_no: "S-33",
    hold_date: todayStr,
  });
  assert.equal(holdCreate.status, 200);
  const holdId = holdCreate.body.id;

  let batchRow = (await db.query("SELECT available_qty, hold_qty FROM batches WHERE id = $1", [IDS.batchACR145_S33])).rows[0];
  assert.equal(Number(batchRow.available_qty), 6);
  assert.equal(Number(batchRow.hold_qty), 4);

  const allocMv = (
    await db.query("SELECT * FROM stock_movements WHERE source_type = 'hold_allocate' AND source_id = $1", [holdId])
  ).rows;
  assert.equal(allocMv.length, 1);
  assert.equal(allocMv[0].movement_type, "IN");
  assert.equal(allocMv[0].stock_category, "Hold");
  assert.equal(Number(allocMv[0].balance_before), 0);
  assert.equal(Number(allocMv[0].balance_after), 4);

  // 2. PUT /api/holds/group (4 -> 6)
  const holdEdit = await requestJson(server, "PUT", "/api/holds/group", {
    holdIds: [holdId],
    clientName: "ansh",
    clientPhone: "7485667589",
    category: "Regular",
    holdDate: todayStr,
    items: [{ productName: "ACR 145", batchNo: "S-33", quantity: 6 }],
  });
  assert.equal(holdEdit.status, 200);
  const editedHoldId = holdEdit.body.holds[0].id;
  batchRow = (await db.query("SELECT available_qty, hold_qty FROM batches WHERE id = $1", [IDS.batchACR145_S33])).rows[0];
  assert.equal(Number(batchRow.available_qty), 4);
  assert.equal(Number(batchRow.hold_qty), 6);

  // 3. DELETE /api/holds/cancel/:id
  const holdCancel = await requestJson(server, "DELETE", `/api/holds/cancel/${editedHoldId}`);
  assert.equal(holdCancel.status, 200);
  batchRow = (await db.query("SELECT available_qty, hold_qty FROM batches WHERE id = $1", [IDS.batchACR145_S33])).rows[0];
  assert.equal(Number(batchRow.available_qty), 10);
  assert.equal(Number(batchRow.hold_qty), 0);

  // 3b. Legacy fallback in revertHoldStock (hold_qty already 0 on batch) must NOT write misleading Available/Hold Daily Export movement
  const legacyHoldId = "70000000-0000-4000-8000-000000000001";
  await db.query(
    `INSERT INTO holds (id, product_id, batch_id, client_name, product_name, category, quantity, held_qty, batch_no, hold_date, status)
     VALUES ($1, $2, $3, 'ansh', 'E 202', 'Regular', 3, 3, '0', $4, 'Active')`,
    [legacyHoldId, IDS.prodE202, IDS.batchE202_0, todayStr],
  );
  // Simulate legacy batch where hold_qty = 0 and available_qty was already reduced by 3
  await db.query("UPDATE batches SET available_qty = available_qty - 3, hold_qty = 0 WHERE id = $1", [IDS.batchE202_0]);
  const fallbackCancel = await requestJson(server, "DELETE", `/api/holds/cancel/${legacyHoldId}`);
  assert.equal(fallbackCancel.status, 200);
  const e202AfterFallback = (await db.query("SELECT available_qty, hold_qty FROM batches WHERE id = $1", [IDS.batchE202_0])).rows[0];
  assert.equal(Number(e202AfterFallback.available_qty), 65);
  const fallbackMvs = (await db.query("SELECT * FROM stock_movements WHERE source_id = $1", [legacyHoldId])).rows;
  assert.equal(fallbackMvs.length, 0, "Legacy fallback must not record misleading Daily Export or Hold movements");

  // 4. Release Hold into Sale (DELETE /api/holds/:id)
  const holdForRelease = await requestJson(server, "POST", "/api/holds", {
    client_name: "ansh",
    product_name: "ACR 145",
    category: "Regular",
    quantity: 5,
    batch_no: "S-33",
    hold_date: todayStr,
  });
  assert.equal(holdForRelease.status, 200);
  const releaseRes = await requestJson(server, "DELETE", `/api/holds/${holdForRelease.body.id}`);
  assert.equal(releaseRes.status, 200);
  batchRow = (await db.query("SELECT available_qty, hold_qty FROM batches WHERE id = $1", [IDS.batchACR145_S33])).rows[0];
  assert.equal(Number(batchRow.available_qty), 5);
  assert.equal(Number(batchRow.hold_qty), 0);

  const saleCreateMv = (
    await db.query("SELECT * FROM stock_movements WHERE source_type = 'sale_create' ORDER BY created_at DESC LIMIT 1")
  ).rows[0];
  assert.equal(saleCreateMv.movement_type, "OUT");
  assert.equal(saleCreateMv.stock_category, "Available");
  assert.equal(Number(saleCreateMv.quantity), 5);
  assert.equal(Number(saleCreateMv.balance_before), 5);
  assert.equal(Number(saleCreateMv.balance_after), 0);
});

test("PG Purchase & Sales Return pre-cutover vs post-cutover edits/deletes maintain exact Daily Export totals without duplication", async () => {
  const todayStr = getIstDateString();
  await db.query(
    `TRUNCATE TABLE stock_movements, batch_rename_history, challans, sales_returns, sales, purchases, holds, batches, products, clients, challan_notes, audit_logs RESTART IDENTITY CASCADE`,
  );
  await db.query(
    `INSERT INTO products (id, name, category, status) VALUES ($1, 'ACR 145', 'ACRIKA', 'Active')`,
    [IDS.prodACR145],
  );
  await db.query(
    `INSERT INTO batches (id, product_id, product_name, category, batch_number, supplier, quantity, available_qty, display_qty, damage_qty, hold_qty, date, status)
     VALUES ($1, $2, 'ACR 145', 'ACRIKA', 'S-33', 'PALEX', 10, 17, 0, 0, 0, '2026-12-01', 'Active')`,
    [IDS.batchACR145_S33, IDS.prodACR145],
  );
  const prePurchaseId = "50000000-0000-4000-8000-000000000010";
  const preReturnId = "50000000-0000-4000-8000-000000000020";
  const prePureDeleteId = "50000000-0000-4000-8000-000000000021";
  await db.query(
    `INSERT INTO purchases (id, product_id, batch_id, supplier_name, product_name, category, quantity, rate, total_amount, batch_number, date)
     VALUES ($1, $2, $3, 'PALEX', 'ACR 145', 'ACRIKA', 10, 0, 0, 'S-33', '2026-12-01')`,
    [prePurchaseId, IDS.prodACR145, IDS.batchACR145_S33],
  );
  await db.query(
    `INSERT INTO sales_returns (id, product_id, batch_id, client_name, product_name, quantity, batch_no, receive_date)
     VALUES ($1, $2, $3, 'ansh', 'ACR 145', 5, 'S-33', '2026-12-02')`,
    [preReturnId, IDS.prodACR145, IDS.batchACR145_S33],
  );
  await db.query(
    `INSERT INTO sales_returns (id, product_id, batch_id, client_name, product_name, quantity, batch_no, receive_date)
     VALUES ($1, $2, $3, 'ansh', 'ACR 145', 2, 'S-33', '2026-12-02')`,
    [prePureDeleteId, IDS.prodACR145, IDS.batchACR145_S33],
  );

  // 1. Edit pre-cutover purchase 10 -> 15 (no double count!)
  const pEdit = await requestJson(server, "PUT", `/api/purchases/${prePurchaseId}`, { quantity: 15 });
  assert.equal(pEdit.status, 200);
  // 2. Edit pre-cutover return 5 -> 8 (reports 8 + 2 = 10, not 8-5 = +3!)
  const srEdit = await requestJson(server, "PUT", `/api/sales-returns/${preReturnId}`, { quantity: 8 });
  assert.equal(srEdit.status, 200);

  let ledger = await getDailyExportLedger({ startDate: "2026-12-01", endDate: todayStr, viewMode: "product_batch" });
  let row = ledger.items.find((i) => i.batchId === IDS.batchACR145_S33);
  assert.equal(row.purchasedQty, 15);
  assert.equal(row.salesReturnQty, 10);
  assert.equal(row.closingStockAtEnd, 25);
  assert.equal(row.discrepancy, 0);

  // 3 & 4. Delete unedited pre-cutover return (0 movements -> 200 allowed cleanup); edited pre-cutover return with movements -> 409 blocked
  assert.equal((await requestJson(server, "DELETE", `/api/purchases/${prePurchaseId}`)).status, 200);
  assert.equal((await requestJson(server, "DELETE", `/api/sales-returns/${prePureDeleteId}`)).status, 200);
  assert.equal((await requestJson(server, "DELETE", `/api/sales-returns/${preReturnId}`)).status, 409);
  // Remove preReturnId cleanly via SQL fixture cleanup? Verify ledger reflects remaining preReturnId (+8) + no phantom -2!
  ledger = await getDailyExportLedger({ startDate: "2026-12-01", endDate: todayStr, viewMode: "product_batch" });
  row = ledger.items.find((i) => i.batchId === IDS.batchACR145_S33);
  assert.equal(row.closingStockAtEnd, 8);
  assert.equal(row.discrepancy, 0);

  // 5. Post-cutover create + edit + cancel uses stock_movements cleanly with zero discrepancy (hard DELETE blocked 409!)
  const pNew = await requestJson(server, "POST", "/api/purchases", {
    supplier_name: "PALEX",
    product_name: "ACR 145",
    category: "ACRIKA",
    quantity: 12,
    batch_number: "S-33",
    date: todayStr,
  });
  assert.equal(pNew.status, 200);
  assert.equal((await requestJson(server, "PUT", `/api/purchases/${pNew.body.id}`, { quantity: 14 })).status, 200);
  const srNew = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "ansh",
    product_name: "ACR 145",
    quantity: 3,
    batch_no: "S-33",
    receive_date: todayStr,
  });
  assert.equal(srNew.status, 200);
  assert.equal((await requestJson(server, "PUT", `/api/sales-returns/${srNew.body.id}`, { quantity: 4 })).status, 200);
  assert.equal((await requestJson(server, "DELETE", `/api/sales-returns/${srNew.body.id}`)).status, 409);
  assert.equal((await requestJson(server, "POST", `/api/sales-returns/${srNew.body.id}/cancel`, { cancelDate: todayStr })).status, 200);

  ledger = await getDailyExportLedger({ startDate: "2026-12-01", endDate: todayStr, viewMode: "product_batch" });
  row = ledger.items.find((i) => i.batchId === IDS.batchACR145_S33);
  assert.equal(row.closingStockAtEnd, 22);
  assert.equal(row.discrepancy, 0);
});

test("PG Sales cancelled_qty, Cancellation Date, Historical Challan Preservation, Confirmed P-, Returns & Batch Delete 409", async () => {
  const todayStr = getIstDateString();
  const earlierOrderDate = "2026-12-20";

  // 1. Order created on 2026-12-20, split across CH- (6) + P- (4) on S-33 (available = 6 -> leaves -4 negative)
  // First set S-33 available = 6 so 6 goes to CH- and 4 goes to P-
  await db.query("UPDATE batches SET available_qty = 6 WHERE id = $1", [IDS.batchACR145_S33]);
  const splitOrder = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "ansh",
    orderDate: earlierOrderDate,
    category: "Regular",
    items: [{ productName: "ACR 145", batchNo: "S-33", quantity: 10, stockCategory: "Available" }],
  });
  assert.equal(splitOrder.status, 200);
  const splitSale = splitOrder.body[0];

  const pCh = (await db.query("SELECT * FROM challans WHERE sales_id = $1 AND challan_no LIKE 'P-%'", [splitSale.id])).rows[0];
  const chCh = (await db.query("SELECT * FROM challans WHERE sales_id = $1 AND challan_no LIKE 'CH-%'", [splitSale.id])).rows[0];

  // Confirm P- independently -> cancelling CH- must NOT auto-cancel Confirmed P-
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${pCh.challan_no}/confirm`)).status, 200);
  assert.equal((await requestJson(server, "PUT", `/api/challans/cancel/${chCh.challan_no}`)).status, 200);

  const afterCancelSale = (await db.query("SELECT * FROM sales WHERE id = $1", [splitSale.id])).rows[0];
  assert.equal(Number(afterCancelSale.ordered_qty), 10);
  assert.equal(Number(afterCancelSale.cancelled_qty), 6);
  assert.equal(Number(afterCancelSale.pending_qty), 4);
  const confirmedPAfter = (await db.query("SELECT is_cancelled, status FROM challans WHERE id = $1", [pCh.id])).rows[0];
  assert.equal(confirmedPAfter.is_cancelled, false);
  assert.equal(confirmedPAfter.status, "Confirmed");

  // Cancellation movement effective_date must be todayStr (cancellation date), NOT earlierOrderDate!
  const cancelMv = (
    await db.query("SELECT effective_date::text AS eff FROM stock_movements WHERE source_type = 'challan_cancel_restore' AND source_id = $1", [chCh.id])
  ).rows[0];
  assert.equal(cancelMv.eff, todayStr);
  const earlierDayLedger = await getDailyExportLedger({
    startDate: earlierOrderDate,
    endDate: earlierOrderDate,
    viewMode: "product_batch",
  });
  const earlierS33 = earlierDayLedger.items.find((i) => i.batchId === IDS.batchACR145_S33);
  assert.equal(earlierS33.cancelRestoredQty, 0, "Earlier order_date must NOT show future cancellation restoration");

  // Editing Confirmed P- via PUT /api/challans/group must preserve historical cancelled chCh row (restored_qty = 6)
  const editConfirmedP = await requestJson(server, "PUT", `/api/challans/group/${pCh.challan_no}`, {
    customer: "ansh",
    date: todayStr,
    originalChallanIds: [pCh.id],
    originalSalesIds: [splitSale.id],
    items: [{ id: pCh.id, salesId: splitSale.id, product: "ACR 145", batch_no: "S-33", quantity: 10, stock_category: "Available" }],
  });
  assert.equal(editConfirmedP.status, 200);
  const preservedCh = (await db.query("SELECT is_cancelled, restored_qty FROM challans WHERE id = $1", [chCh.id])).rows[0];
  assert.ok(preservedCh && preservedCh.is_cancelled && Number(preservedCh.restored_qty) === 6);

  // 4. Directly edit an active CH- challan while historical cancelled P- row exists on the same sales_id -> historical cancelled row preserved!
  const chGroupOrder = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "ansh",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "E 202", batchNo: "0", quantity: 8, stockCategory: "Available" }],
  });
  assert.equal(chGroupOrder.status, 200);
  const eSaleId = chGroupOrder.body[0].id;
  const liveChE = (await db.query("SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE", [eSaleId])).rows[0];
  const histCancelledPId = "40000000-0000-4000-8000-000000000088";
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, restored_qty, status, is_cancelled, cancelled_at, product_id, batch_id)
     VALUES ($1, 'P-HIST-1', $2, 'ansh', 'E 202', '0', 2, 2, 'Cancelled', TRUE, CURRENT_TIMESTAMP, $3, $4)`,
    [histCancelledPId, eSaleId, IDS.prodE202, IDS.batchE202_0],
  );
  // Edit active CH- directly via PUT /api/challans/group/CH-... (not P-)
  const directChEdit = await requestJson(server, "PUT", `/api/challans/group/${liveChE.challan_no}`, {
    customer: "ansh",
    date: todayStr,
    originalChallanIds: [liveChE.id],
    originalSalesIds: [eSaleId],
    items: [{ id: liveChE.id, salesId: eSaleId, product: "E 202", batch_no: "0", quantity: 6, stock_category: "Available" }],
  });
  assert.equal(directChEdit.status, 200);
  const preservedHistP = (await db.query("SELECT is_cancelled, restored_qty FROM challans WHERE id = $1", [histCancelledPId])).rows[0];
  assert.ok(preservedHistP && preservedHistP.is_cancelled && Number(preservedHistP.restored_qty) === 2, "PUT /api/challans/group/CH-... must preserve historical cancelled P- rows");

  // 5. Partial delivery + PUT /api/sales/:id amendment respects cancelled_qty; Delivered CH- cancel deducts prior sales_returns
  await db.query("UPDATE sales SET ordered_qty = 8, cancelled_qty = 2 WHERE id = $1", [eSaleId]);
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${liveChE.challan_no}/deliver`, { deliveryDate: todayStr })).status, 200);
  // Simulate partial delivery (4 delivered, 2 cancelled, 2 pending) -> amend ordered_qty 8 -> 10 via PUT /api/sales/:id
  await db.query("UPDATE challans SET quantity = 4 WHERE id = $1", [liveChE.id]);
  await db.query("UPDATE sales SET ordered_qty = 8, delivered_qty = 4, cancelled_qty = 2, pending_qty = 2, status = 'Partial' WHERE id = $1", [eSaleId]);
  const eSaleBeforeAmend = (await db.query("SELECT available_qty FROM batches WHERE id = $1", [IDS.batchE202_0])).rows[0];
  const amendPartial = await requestJson(server, "PUT", `/api/sales/${eSaleId}`, { ordered_qty: 10 });
  assert.equal(amendPartial.status, 200);
  assert.equal(Number(amendPartial.body.ordered_qty), 10);
  assert.equal(Number(amendPartial.body.cancelled_qty), 2);
  assert.equal(Number(amendPartial.body.pending_qty), 4);
  const eSaleAfterAmend = (await db.query("SELECT available_qty FROM batches WHERE id = $1", [IDS.batchE202_0])).rows[0];
  assert.equal(Number(eSaleAfterAmend.available_qty), Number(eSaleBeforeAmend.available_qty) - 2, "Only +2 pending delta deducted");

  // Record sales return of 1 unit against E 202 before cancelling Delivered challan (qty 4) -> cancel must restore 4 - 1 = 3 only
  await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "ansh",
    product_name: "E 202",
    quantity: 1,
    batch_no: "0",
    receive_date: todayStr,
    return_type: "sales_linked",
    challan_id: liveChE.id,
  });
  const preCancelE202 = (await db.query("SELECT available_qty FROM batches WHERE id = $1", [IDS.batchE202_0])).rows[0];
  assert.equal((await requestJson(server, "PUT", `/api/challans/cancel/${liveChE.challan_no}`)).status, 200);
  const liveChAfter = (await db.query("SELECT restored_qty FROM challans WHERE id = $1", [liveChE.id])).rows[0];
  assert.equal(Number(liveChAfter.restored_qty), 3, "Delivered challan restored_qty must subtract unapplied sales return (4 - 1 = 3)");
  const postCancelE202 = (await db.query("SELECT available_qty FROM batches WHERE id = $1", [IDS.batchE202_0])).rows[0];
  // Returns to initial 65: 58 (pre-cancel after +1 return) + 3 (delivered 4 - 1 return) + 4 (linked Pending P- draft from partial amend)
  assert.equal(Number(postCancelE202.available_qty), Number(preCancelE202.available_qty) + 7);

  // Batch deletion with stock_movements must return HTTP 409
  const delBatch = await requestJson(server, "DELETE", `/api/batches/${IDS.batchACR145_S33}`);
  assert.equal(delBatch.status, 409);

  // Milestone 2 verifyMigration checks all indexes & tables cleanly
  const m2Verify = await verifyMigration(db);
  assert.equal(m2Verify.salesCancelledQtyExists, true);
  assert.equal(m2Verify.stockMovementsTableExists, true);
  assert.equal(m2Verify.stockMovementsIndexesExist, true);
  assert.deepEqual(m2Verify.missingStockMovementIndexes, []);
});

test("PG Blocker 1: Post-cutover sale/challan deletes and delivered edits keep matching source_id and reconcile Daily Export", async () => {
  const todayStr = getIstDateString();
  await db.query(`TRUNCATE TABLE stock_movements, batch_rename_history, challans, sales_returns, sales, purchases, holds, batches, products, clients RESTART IDENTITY CASCADE`);

  await db.query(
    `INSERT INTO products (id, name, category, status) VALUES
      ($1, 'ACR 145', 'ACRIKA', 'Active'),
      ($2, 'E 202', 'EDISON', 'Active')`,
    [IDS.prodACR145, IDS.prodE202],
  );
  await db.query(
    `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status) VALUES
      ($1, $2, 'ACR 145', 'ACRIKA', 'S-33', 50, 50, '2026-12-01', 'Active'),
      ($3, $4, 'E 202', 'EDISON', '0', 40, 40, '2026-12-01', 'Active')`,
    [IDS.batchACR145_S33, IDS.prodACR145, IDS.batchE202_0, IDS.prodE202],
  );
  // Seed batch_initial for both batches so closing balances rely purely on stock_movements
  await db.query(
    `INSERT INTO stock_movements (movement_type, source_type, source_id, product_id, batch_id, stock_category, quantity, balance_before, balance_after, effective_date, notes) VALUES
      ('IN', 'batch_initial', $1::text, $2::uuid, $1::uuid, 'Available', 50, 0, 50, '2026-12-01', 'Init ACR 145'),
      ('IN', 'batch_initial', $3::text, $4::uuid, $3::uuid, 'Available', 40, 0, 40, '2026-12-01', 'Init E 202')`,
    [IDS.batchACR145_S33, IDS.prodACR145, IDS.batchE202_0, IDS.prodE202],
  );

  // A. Create multi-batch / multi-product post-cutover sale order -> deliver -> delete sale via DELETE /api/sales/:id
  const saleToDelRes = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "ansh",
    orderDate: todayStr,
    category: "Regular",
    items: [
      { productName: "ACR 145", batchNo: "S-33", quantity: 8, stockCategory: "Available" },
      { productName: "E 202", batchNo: "0", quantity: 5, stockCategory: "Available" },
    ],
  });
  assert.equal(saleToDelRes.status, 200);
  const delSaleACR = saleToDelRes.body.find((s) => s.product === "ACR 145");
  const delSaleE202 = saleToDelRes.body.find((s) => s.product === "E 202");

  // Delete ACR 145 sale -> sale_delete_restore MUST share source_id = delSaleACR.id and restore 8
  assert.equal((await requestJson(server, "DELETE", `/api/sales/${delSaleACR.id}`)).status, 200);

  // B. Create another post-cutover sale with qty 10, split across CH-A (qty 6) + P- draft (qty 4), then DELETE both challans one by one
  const splitOrderRes = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "ansh",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "ACR 145", batchNo: "S-33", quantity: 10, stockCategory: "Available" }],
  });
  assert.equal(splitOrderRes.status, 200);
  const splitSaleId = splitOrderRes.body[0].id;
  const pSplit = (await db.query("SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE", [splitSaleId])).rows[0];
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled)
     VALUES ('50000000-0000-4000-8000-000000000001', 'CH-SPLIT-1', $1, 'ansh', 'ACR 145', 'S-33', 6, 'Confirmed', $2, $3, FALSE)`,
    [splitSaleId, IDS.prodACR145, IDS.batchACR145_S33],
  );
  await db.query("UPDATE challans SET quantity = 4 WHERE id = $1", [pSplit.id]);

  // Delete CH-SPLIT-1 and P- draft separately -> both produce distinct challan_delete_restore movements
  assert.equal((await requestJson(server, "DELETE", "/api/challans/50000000-0000-4000-8000-000000000001")).status, 200);
  assert.equal((await requestJson(server, "DELETE", `/api/challans/${pSplit.id}`)).status, 200);

  // C. Edit a delivered challan: increase qty (E 202: 5 -> 7) + add a brand new delivered line (ACR 145: 3, no salesId)
  const delChE202 = (await db.query("SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE", [delSaleE202.id])).rows[0];
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${delChE202.challan_no}/deliver`, { deliveryDate: todayStr })).status, 200);
  const delEditRes = await requestJson(server, "PUT", `/api/delivered-orders/group/${delChE202.challan_no}`, {
    customer: "ansh",
    date: todayStr,
    originalChallanIds: [delChE202.id],
    originalSalesIds: [delSaleE202.id],
    items: [
      { id: delChE202.id, salesId: delSaleE202.id, product: "E 202", batch_no: "0", quantity: 7, stock_category: "Available" },
      { product: "ACR 145", batch_no: "S-33", quantity: 3, stock_category: "Available" },
    ],
  });
  assert.equal(delEditRes.status, 200);

  // Also test cross-product swap (ACR 145 S-33 -> E 202 Batch 0, qty 3) on the added delivered challan line via PUT /api/delivered-orders/group
  const addedAcrCh = (await db.query("SELECT * FROM challans WHERE challan_no = $1 AND product = 'ACR 145'", [delChE202.challan_no])).rows[0];
  const delSwapRes = await requestJson(server, "PUT", `/api/delivered-orders/group/${delChE202.challan_no}`, {
    customer: "ansh",
    date: todayStr,
    originalChallanIds: [delChE202.id, addedAcrCh.id],
    originalSalesIds: [delSaleE202.id],
    items: [
      { id: delChE202.id, salesId: delSaleE202.id, product: "E 202", batch_no: "0", quantity: 7, stock_category: "Available" },
      { id: addedAcrCh.id, product: "E 202", batch_no: "0", quantity: 3, stock_category: "Available" },
    ],
  });
  assert.equal(delSwapRes.status, 200);

  // D. Also verify Deleting one challan of a PRE-cutover multi-challan sale restores once cleanly
  const preSaleId = "30000000-0000-4000-8000-000000000077";
  const preChId = "50000000-0000-4000-8000-000000000077";
  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, order_date, batch_no, status, product_id, batch_id)
     VALUES ($1, 'ORD-PRE-1', 'ansh', 'E 202', 'EDISON', 6, 0, 6, $2, '0', 'Confirmed', $3, $4)`,
    [preSaleId, todayStr, IDS.prodE202, IDS.batchE202_0],
  );
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled)
     VALUES ($1, 'CH-PRE-1', $2, 'ansh', 'E 202', '0', 2, 'Confirmed', $3, $4, FALSE)`,
    [preChId, preSaleId, IDS.prodE202, IDS.batchE202_0],
  );
  await db.query("UPDATE batches SET available_qty = available_qty - 6 WHERE id = $1", [IDS.batchE202_0]);
  assert.equal((await requestJson(server, "DELETE", `/api/challans/${preChId}`)).status, 200);

  // Verify Ledger & Transaction History match physical stocks with zero discrepancy!
  const ledger = await getDailyExportLedger({
    startDate: "2026-12-01",
    endDate: todayStr,
    viewMode: "product_batch",
  });
  const acrLedger = ledger.items.find((i) => i.batchId === IDS.batchACR145_S33);
  const e202Ledger = ledger.items.find((i) => i.batchId === IDS.batchE202_0);
  // ACR 145: 50 - 8 + 8 (sale_delete) - 10 + 6 + 4 (2 challan_deletes) - 3 (new line) + 3 (swapped out) = 50
  assert.equal(acrLedger.closingStockAtEnd, 50);
  assert.equal(acrLedger.currentAvailable, 50);
  assert.equal(acrLedger.discrepancy, 0);

  // E 202: 40 - 5 (post sale) - 2 (delivered edit qty inc) - 3 (swapped into E 202) - 6 (pre sale) + 2 (pre challan delete) = 26
  assert.equal(e202Ledger.closingStockAtEnd, 26);
  assert.equal(e202Ledger.currentAvailable, 26);
  assert.equal(e202Ledger.discrepancy, 0);

  // Verify getLedgerTransactions shows every movement once (no dropped delivered_edit_deduct or challan_delete_restore)
  const acrTxs = await getLedgerTransactions({
    batchId: IDS.batchACR145_S33,
    productId: IDS.prodACR145,
    startDate: "2026-12-01",
    endDate: todayStr,
  });
  assert.ok(acrTxs.some((t) => t.description.includes("Deleted sale")));
  assert.equal(acrTxs.filter((t) => t.description.includes("Deleted challan")).length, 2);
});

test("PG Blocker 2: Manual batch adjustments never double-count across pre-cutover, zero-init, and batch_initial batches", async () => {
  const todayStr = getIstDateString();
  await db.query(`TRUNCATE TABLE stock_movements, batch_rename_history, challans, sales_returns, sales, purchases, holds, batches, products, clients RESTART IDENTITY CASCADE`);

  const pId = "10000000-0000-4000-8000-000000000010";
  await db.query(
    `INSERT INTO products (id, name, category, status) VALUES ($1, 'LAM 500', 'LAMINATE', 'Active')`,
    [pId],
  );

  // Batch A: Pre-cutover batch (no batch_initial) initialized at 20 on 2026-12-01
  const bPreId = "20000000-0000-4000-8000-000000000011";
  await db.query(
    `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, display_qty, damage_qty, date, status)
     VALUES ($1, $2, 'LAM 500', 'LAMINATE', 'PRE-1', 20, 20, 0, 0, '2026-12-01', 'Active')`,
    [bPreId, pId],
  );
  // Pre-cutover receives subsequent purchase +5 on 2026-12-05 (updating quantity -> 25, available -> 25 like POST /api/purchases does)
  await requestJson(server, "POST", "/api/purchases", {
    supplier_name: "PALEX",
    product_name: "LAM 500",
    category: "LAMINATE",
    quantity: 5,
    rate: 100,
    total_amount: 500,
    batch_number: "PRE-1",
    date: "2026-12-05",
  });
  // Multiple manual adjustments on PRE-1:
  // 1) UI-style +4 (both quantity and available_qty passed)
  assert.equal((await requestJson(server, "PUT", `/api/batches/${bPreId}`, { quantity: 29, available_qty: 29 })).status, 200);
  // 2) API-only +3 (quantity omitted)
  assert.equal((await requestJson(server, "PUT", `/api/batches/${bPreId}`, { available_qty: 32 })).status, 200);
  // 3) Negative -6 + Display transfer (available 32 -> 24, display 0 -> 2 -> net -6) + Damage +2 (net +2)
  assert.equal((await requestJson(server, "PUT", `/api/batches/${bPreId}`, { available_qty: 24, display_qty: 2, damage_qty: 2 })).status, 200);
  // Expected physical total on PRE-1 = 24 + 2 + 2 = 28 (20 initial + 5 purchase + 4 + 3 - 6 + 2 = 28)

  // Batch B: Zero-initial batch created via POST /api/batches with quantity=0 (no batch_initial written), then adjusted +7
  const bZeroRes = await requestJson(server, "POST", "/api/batches", {
    product_name: "LAM 500",
    category: "LAMINATE",
    batch_number: "ZERO-1",
    quantity: 0,
    available_qty: 0,
    date: "2026-12-05",
    status: "Active",
  });
  assert.equal(bZeroRes.status, 200);
  const bZeroId = bZeroRes.body.id;
  assert.equal((await requestJson(server, "PUT", `/api/batches/${bZeroId}`, { quantity: 7, available_qty: 7 })).status, 200);

  // Batch C: New batch created WITH batch_initial (10) -> purchase (+5) -> manual (+4, -2) => 17
  const bNewRes = await requestJson(server, "POST", "/api/batches", {
    product_name: "LAM 500",
    category: "LAMINATE",
    batch_number: "NEW-1",
    quantity: 10,
    available_qty: 10,
    date: "2026-12-05",
    status: "Active",
  });
  assert.equal(bNewRes.status, 200);
  const bNewId = bNewRes.body.id;
  await requestJson(server, "POST", "/api/purchases", {
    supplier_name: "PALEX",
    product_name: "LAM 500",
    category: "LAMINATE",
    quantity: 5,
    rate: 100,
    total_amount: 500,
    batch_number: "NEW-1",
    date: "2026-12-06",
  });
  assert.equal((await requestJson(server, "PUT", `/api/batches/${bNewId}`, { quantity: 19, available_qty: 19 })).status, 200);
  assert.equal((await requestJson(server, "PUT", `/api/batches/${bNewId}`, { available_qty: 17 })).status, 200);

  const ledger = await getDailyExportLedger({
    startDate: "2026-12-01",
    endDate: todayStr,
    viewMode: "product_batch",
  });
  const preRow = ledger.items.find((i) => i.batchId === bPreId);
  const zeroRow = ledger.items.find((i) => i.batchId === bZeroId);
  const newRow = ledger.items.find((i) => i.batchId === bNewId);

  assert.equal(preRow.closingStockAtEnd, 28);
  assert.equal(preRow.currentAvailable, 28);
  assert.equal(preRow.discrepancy, 0);

  assert.equal(zeroRow.closingStockAtEnd, 7);
  assert.equal(zeroRow.currentAvailable, 7);
  assert.equal(zeroRow.discrepancy, 0);

  assert.equal(newRow.closingStockAtEnd, 17);
  assert.equal(newRow.currentAvailable, 17);
  assert.equal(newRow.discrepancy, 0);
});

test("PG Blocker 3: Startup reconcilePendingChallans protects cancelled history, Confirmed P- rows, and is idempotent", async () => {
  await db.query(`TRUNCATE TABLE stock_movements, batch_rename_history, challans, sales_returns, sales, purchases, holds, batches, products, clients RESTART IDENTITY CASCADE`);

  await db.query(`INSERT INTO products (id, name, category, status) VALUES ($1, 'ACR 145', 'ACRIKA', 'Active')`, [IDS.prodACR145]);
  await db.query(
    `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status) VALUES ($1, $2, 'ACR 145', 'ACRIKA', 'S-33', 100, 100, '2026-12-01', 'Active')`,
    [IDS.batchACR145_S33, IDS.prodACR145],
  );

  const sCoveredId = "30000000-0000-4000-8000-000000000081";
  const sConfirmedId = "30000000-0000-4000-8000-000000000082";
  const sDupPendingId = "30000000-0000-4000-8000-000000000083";

  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, cancelled_qty, status, product_id, batch_id) VALUES
      ($1, 'O-REC-1', 'ansh', 'ACR 145', 'ACRIKA', 10, 0, 8, 2, 'Confirmed', $4, $5),
      ($2, 'O-REC-2', 'ansh', 'ACR 145', 'ACRIKA', 10, 0, 10, 0, 'Confirmed', $4, $5),
      ($3, 'O-REC-3', 'ansh', 'ACR 145', 'ACRIKA', 12, 0, 12, 0, 'Pending', $4, $5)`,
    [sCoveredId, sConfirmedId, sDupPendingId, IDS.prodACR145, IDS.batchACR145_S33],
  );

  const histCancelledP = "50000000-0000-4000-8000-000000000081";
  const confirmedP1 = "50000000-0000-4000-8000-000000000082";
  const confirmedP2 = "50000000-0000-4000-8000-000000000083";
  const dupPendingP1 = "50000000-0000-4000-8000-000000000084";
  const dupPendingP2 = "50000000-0000-4000-8000-000000000085";

  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, restored_qty, status, is_cancelled, product_id, batch_id) VALUES
      ($1, 'P-HIST-99', $4, 'ansh', 'ACR 145', 'S-33', 2, 2, 'Cancelled', TRUE, $7, $8),
      ('50000000-0000-4000-8000-000000000086', 'CH-COV-1', $4, 'ansh', 'ACR 145', 'S-33', 8, NULL, 'Confirmed', FALSE, $7, $8),
      ($2, 'P-CONF-1', $5, 'ansh', 'ACR 145', 'S-33', 6, NULL, 'Confirmed', FALSE, $7, $8),
      ($3, 'P-CONF-2', $5, 'ansh', 'ACR 145', 'S-33', 4, NULL, 'Confirmed', FALSE, $7, $8),
      ($9, 'P-DUP-1', $6, 'ansh', 'ACR 145', 'S-33', 10, NULL, 'Pending', FALSE, $7, $8),
      ($10, 'P-DUP-2', $6, 'ansh', 'ACR 145', 'S-33', 5, NULL, 'Pending', FALSE, $7, $8),
      ('50000000-0000-4000-8000-000000000087', 'CH-PART-1', $6, 'ansh', 'ACR 145', 'S-33', 4, NULL, 'Confirmed', FALSE, $7, $8)`,
    [histCancelledP, confirmedP1, confirmedP2, sCoveredId, sConfirmedId, sDupPendingId, IDS.prodACR145, IDS.batchACR145_S33, dupPendingP1, dupPendingP2],
  );

  // Run reconciliation twice (simulating repeated server restarts)
  await reconcilePendingChallans();
  await reconcilePendingChallans();

  // 1) Historical is_cancelled=TRUE P- row survived intact!
  const histAfter = (await db.query("SELECT * FROM challans WHERE id = $1", [histCancelledP])).rows[0];
  assert.ok(histAfter && histAfter.is_cancelled === true && Number(histAfter.restored_qty) === 2 && Number(histAfter.quantity) === 2);

  // 2) Active Confirmed P- rows were never auto-deleted!
  const confAfter = (await db.query("SELECT id FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE ORDER BY id", [sConfirmedId])).rows;
  assert.equal(confAfter.length, 2);

  // 3) Duplicate active Pending P- draft collapsed safely to shortage 12 - 4 = 8 and survived 2nd run
  const pendAfter = (await db.query("SELECT id, quantity FROM challans WHERE sales_id = $1 AND challan_no LIKE 'P-%' AND is_cancelled = FALSE", [sDupPendingId])).rows;
  assert.equal(pendAfter.length, 1);
  assert.equal(Number(pendAfter[0].quantity), 8);

  // 4) Original ordered_qty & cancelled_qty on sales preserved untouched
  const saleCovAfter = (await db.query("SELECT ordered_qty, cancelled_qty FROM sales WHERE id = $1", [sCoveredId])).rows[0];
  assert.equal(Number(saleCovAfter.ordered_qty), 10);
  assert.equal(Number(saleCovAfter.cancelled_qty), 2);
});

test("PG Blocker 4 + Order Amendment (100 / 40 / 20): DELETE /api/challans/:id respects sales_returns & handleOrderGroupUpdate preserves cancelled/delivered state", async () => {
  const todayStr = getIstDateString();
  await db.query(`TRUNCATE TABLE stock_movements, batch_rename_history, challans, sales_returns, sales, purchases, holds, batches, products, clients RESTART IDENTITY CASCADE`);

  await db.query(`INSERT INTO products (id, name, category, status) VALUES ($1, 'ACR 145', 'ACRIKA', 'Active'), ($2, 'E 202', 'EDISON', 'Active')`, [IDS.prodACR145, IDS.prodE202]);
  await db.query(
    `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status) VALUES
      ($1, $2, 'ACR 145', 'ACRIKA', 'S-33', 200, 200, '2026-12-01', 'Active'),
      ($3, $4, 'E 202', 'EDISON', '0', 100, 100, '2026-12-01', 'Active')`,
    [IDS.batchACR145_S33, IDS.prodACR145, IDS.batchE202_0, IDS.prodE202],
  );
  await db.query(
    `INSERT INTO stock_movements (movement_type, source_type, source_id, product_id, batch_id, stock_category, quantity, balance_before, balance_after, effective_date) VALUES
      ('IN', 'batch_initial', $1::text, $2::uuid, $1::uuid, 'Available', 200, 0, 200, '2026-12-01'),
      ('IN', 'batch_initial', $3::text, $4::uuid, $3::uuid, 'Available', 100, 0, 100, '2026-12-01')`,
    [IDS.batchACR145_S33, IDS.prodACR145, IDS.batchE202_0, IDS.prodE202],
  );

  // Part A: DELETE /api/challans/:id on Delivered challan with multiple partial/full sales_returns
  // 1) Partial/multiple returns: delivered 10, returns 3 + 4 = 7 -> delete restores 3; repeat delete restores 0
  const oPartialRet = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "ret-client",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "E 202", batchNo: "0", quantity: 10, stockCategory: "Available" }],
  });
  const chPartialRet = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [oPartialRet.body[0].id])).rows[0];
  await requestJson(server, "PUT", `/api/challans/group/${chPartialRet.challan_no}/deliver`, { deliveryDate: todayStr });
  await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "ret-client",
    product_name: "E 202",
    quantity: 3,
    batch_no: "0",
    receive_date: todayStr,
    return_type: "sales_linked",
    challan_id: chPartialRet.id,
  });
  await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "ret-client",
    product_name: "E 202",
    quantity: 4,
    batch_no: "0",
    receive_date: todayStr,
    return_type: "sales_linked",
    challan_id: chPartialRet.id,
  });

  const eBeforeDel1 = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [IDS.batchE202_0])).rows[0].available_qty);
  // Destructive delete on delivered / return-linked challan MUST be rejected (HTTP 409)
  assert.equal((await requestJson(server, "DELETE", `/api/challans/${chPartialRet.id}`)).status, 409);
  assert.equal((await requestJson(server, "DELETE", `/api/challans/group/${chPartialRet.challan_no}`)).status, 409);
  assert.equal((await requestJson(server, "DELETE", `/api/sales/${oPartialRet.body[0].id}`)).status, 409);
  // Business order cancellation handles partial returns cleanly: 10 - (3 + 4) = 3 restored; repeat restores 0
  assert.equal((await requestJson(server, "PUT", `/api/sales/${oPartialRet.body[0].id}/cancel`)).status, 200);
  assert.equal((await requestJson(server, "PUT", `/api/sales/${oPartialRet.body[0].id}/cancel`)).status, 200);
  const eAfterDel1 = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [IDS.batchE202_0])).rows[0].available_qty);
  assert.equal(eAfterDel1 - eBeforeDel1, 3, "Only remaining 10 - (3 + 4) = 3 restored on order cancel with returns");

  // 2) Full return: delivered 5, return 5 -> delete guarded (409), cancel order restores 0
  const oFullRet = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "full-ret-client",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "E 202", batchNo: "0", quantity: 5, stockCategory: "Available" }],
  });
  const chFullRet = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [oFullRet.body[0].id])).rows[0];
  await requestJson(server, "PUT", `/api/challans/group/${chFullRet.challan_no}/deliver`, { deliveryDate: todayStr });
  await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "full-ret-client",
    product_name: "E 202",
    quantity: 5,
    batch_no: "0",
    receive_date: todayStr,
    return_type: "sales_linked",
    challan_id: chFullRet.id,
  });
  const eBeforeDel2 = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [IDS.batchE202_0])).rows[0].available_qty);
  assert.equal((await requestJson(server, "DELETE", `/api/challans/${chFullRet.id}`)).status, 409);
  assert.equal((await requestJson(server, "PUT", `/api/sales/${oFullRet.body[0].id}/cancel`)).status, 200);
  const eAfterDel2 = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [IDS.batchE202_0])).rows[0].available_qty);
  assert.equal(eAfterDel2, eBeforeDel2, "Fully returned Delivered order cancel restores 0 stock");

  // Part B: handleOrderGroupUpdate regression (100 ordered, 40 delivered, 20 cancelled -> amend ordered_qty)
  const bigOrder = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "big-buyer",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "ACR 145", batchNo: "S-33", quantity: 100, stockCategory: "Available" }],
  });
  assert.equal(bigOrder.status, 200);
  const bigSale = bigOrder.body[0];
  const bigPendingP = (await db.query("SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE", [bigSale.id])).rows[0];

  // Create CH-40 (Delivered) + P-20 (Cancelled) + update P- remaining active to 40
  const chDel40Id = "50000000-0000-4000-8000-000000000091";
  const pCancel20Id = "50000000-0000-4000-8000-000000000092";
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, is_cancelled, product_id, batch_id)
     VALUES ($1, 'CH-BIG-40', $2, 'big-buyer', 'ACR 145', 'S-33', 40, 'Delivered', FALSE, $3, $4)`,
    [chDel40Id, bigSale.id, IDS.prodACR145, IDS.batchACR145_S33],
  );
  await db.query("UPDATE challans SET quantity = 40 WHERE id = $1", [bigPendingP.id]);
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, restored_qty, status, is_cancelled, product_id, batch_id)
     VALUES ($1, 'P-BIG-C20', $2, 'big-buyer', 'ACR 145', 'S-33', 20, 20, 'Cancelled', TRUE, $3, $4)`,
    [pCancel20Id, bigSale.id, IDS.prodACR145, IDS.batchACR145_S33],
  );
  // Restore 20 to batch to reflect the cancelled 20 (physical available goes 100 -> 120)
  await db.query("UPDATE batches SET available_qty = available_qty + 20 WHERE id = $1", [IDS.batchACR145_S33]);
  await db.query("UPDATE sales SET ordered_qty = 100, delivered_qty = 40, pending_qty = 40, cancelled_qty = 20, status = 'Partial' WHERE id = $1", [bigSale.id]);

  // 1) Amend ordered_qty UP 100 -> 120 via handleOrderGroupUpdate (PUT /api/orders/group/:orderNo)
  const amendUp = await requestJson(server, "PUT", `/api/orders/group/${bigSale.order_no}`, {
    customer: "big-buyer",
    orderDate: todayStr,
    originalSalesIds: [bigSale.id],
    items: [{ id: bigSale.id, productName: "ACR 145", batchNo: "S-33", quantity: 120, rate: 0, stockCategory: "Available" }],
  });
  assert.equal(amendUp.status, 200);
  const sUp = (await db.query("SELECT ordered_qty, delivered_qty, cancelled_qty, pending_qty, status FROM sales WHERE id = $1", [bigSale.id])).rows[0];
  assert.equal(Number(sUp.ordered_qty), 120);
  assert.equal(Number(sUp.delivered_qty), 40);
  assert.equal(Number(sUp.cancelled_qty), 20);
  assert.equal(Number(sUp.pending_qty), 60);
  assert.equal(sUp.status, "Partial");
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [IDS.batchACR145_S33])).rows[0].available_qty), 100);

  // 2) Amend ordered_qty DOWN 120 -> 70 via handleOrderGroupUpdate (pending becomes 10, stock restores +50 -> 150)
  const amendMid = await requestJson(server, "PUT", `/api/orders/group/${bigSale.order_no}`, {
    customer: "big-buyer",
    orderDate: todayStr,
    originalSalesIds: [bigSale.id],
    items: [{ id: bigSale.id, productName: "ACR 145", batchNo: "S-33", quantity: 70, rate: 0, stockCategory: "Available" }],
  });
  assert.equal(amendMid.status, 200);
  const sMid = (await db.query("SELECT ordered_qty, delivered_qty, cancelled_qty, pending_qty, status FROM sales WHERE id = $1", [bigSale.id])).rows[0];
  assert.equal(Number(sMid.ordered_qty), 70);
  assert.equal(Number(sMid.delivered_qty), 40);
  assert.equal(Number(sMid.cancelled_qty), 20);
  assert.equal(Number(sMid.pending_qty), 10);
  assert.equal(sMid.status, "Partial");
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [IDS.batchACR145_S33])).rows[0].available_qty), 150);

  // 3) Amend ordered_qty DOWN below delivered+cancelled (70 -> 50) -> cancelled_qty clamps to 10, pending = 0, status = 'Delivered', restores remaining 10 -> 160
  const amendClamp = await requestJson(server, "PUT", `/api/orders/group/${bigSale.order_no}`, {
    customer: "big-buyer",
    orderDate: todayStr,
    originalSalesIds: [bigSale.id],
    items: [{ id: bigSale.id, productName: "ACR 145", batchNo: "S-33", quantity: 50, rate: 0, stockCategory: "Available" }],
  });
  assert.equal(amendClamp.status, 200);
  const sClamp = (await db.query("SELECT ordered_qty, delivered_qty, cancelled_qty, pending_qty, status FROM sales WHERE id = $1", [bigSale.id])).rows[0];
  assert.equal(Number(sClamp.ordered_qty), 50);
  assert.equal(Number(sClamp.delivered_qty), 40);
  assert.equal(Number(sClamp.cancelled_qty), 10);
  assert.equal(Number(sClamp.pending_qty), 0);
  assert.equal(sClamp.status, "Delivered");
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [IDS.batchACR145_S33])).rows[0].available_qty), 160);

  // Final Daily Export check on E 202 (ret-client + full-ret-client -> 100 initial + 7+5 returns -15 sales + 3+0 challan_delete_restore = 100)
  const finalLedger = await getDailyExportLedger({
    startDate: "2026-12-01",
    endDate: todayStr,
    viewMode: "product_batch",
  });
  const eFinal = finalLedger.items.find((i) => i.batchId === IDS.batchE202_0);
  assert.equal(eFinal.closingStockAtEnd, 100);
  assert.equal(eFinal.currentAvailable, 100);
  assert.equal(eFinal.discrepancy, 0);
});

test("PG Sales Return & Challan Cancel: E 405 / Taruan 100->30->70 scenario + independent, cross-sale, idempotency, legacy block, and Daily Export", async () => {
  const todayStr = getIstDateString();
  await db.query(`TRUNCATE TABLE stock_movements, batch_rename_history, challans, sales_returns, sales, purchases, holds, batches, products, clients RESTART IDENTITY CASCADE`);

  const prodE405 = "10000000-0000-4000-8000-000000000405";
  const batchE405_0 = "20000000-0000-4000-8000-000000000405";
  await db.query(`INSERT INTO products (id, name, category, status) VALUES ($1, 'E 405', 'ELITE LAM', 'Active')`, [prodE405]);
  await db.query(
    `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status)
     VALUES ($1, $2, 'E 405', 'ELITE LAM', '0', 125, 125, '2026-12-01', 'Active')`,
    [batchE405_0, prodE405],
  );
  await db.query(
    `INSERT INTO stock_movements (movement_type, source_type, source_id, product_id, batch_id, stock_category, quantity, balance_before, balance_after, effective_date, notes)
     VALUES ('IN', 'batch_initial', $1::text, $2::uuid, $1::uuid, 'Available', 125, 0, 125, '2026-12-01', 'Opening E 405')`,
    [batchE405_0, prodE405],
  );

  // --- Scenario 1: Exact reproduction (Pending/Confirmed Delivery Challan 100 -> Sales-linked Return 30 -> Cancel CH -> Restore 70 ONLY) ---
  const o1 = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Taruan",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "E 405", batchNo: "0", quantity: 100, stockCategory: "Available" }],
  });
  assert.equal(o1.status, 200);
  const s1 = o1.body[0];
  const ch1 = (await db.query("SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE", [s1.id])).rows[0];
  let batchRow = (await db.query("SELECT quantity, available_qty FROM batches WHERE id = $1", [batchE405_0])).rows[0];
  assert.equal(Number(batchRow.available_qty), 25); // 125 - 100

  // Record return of 30 linked to ch1 (with idempotency key)
  const r1 = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Taruan",
    product_name: "E 405",
    quantity: 30,
    batch_no: "0",
    receive_date: todayStr,
    return_type: "sales_linked",
    challan_id: ch1.id,
    idempotency_key: "idem-ret-taruan-30",
  });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.return_type, "sales_linked");
  assert.equal(r1.body.challan_id, ch1.id);

  // Repeat identical return request with same idempotency_key -> NO duplicate stock restoration!
  const r1Dup = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Taruan",
    product_name: "E 405",
    quantity: 30,
    batch_no: "0",
    receive_date: todayStr,
    return_type: "sales_linked",
    challan_id: ch1.id,
    idempotency_key: "idem-ret-taruan-30",
  });
  assert.equal(r1Dup.status, 200);
  assert.equal(r1Dup.body.id, r1.body.id);

  batchRow = (await db.query("SELECT quantity, available_qty FROM batches WHERE id = $1", [batchE405_0])).rows[0];
  assert.equal(Number(batchRow.available_qty), 55);
  assert.equal(Number(batchRow.quantity) - Number(batchRow.available_qty), 70); // Sold = 70, Avail = 55

  // Over-return (> remaining 70) must be rejected with HTTP 409
  const overRet = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Taruan",
    product_name: "E 405",
    quantity: 71,
    batch_no: "0",
    receive_date: todayStr,
    return_type: "sales_linked",
    challan_id: ch1.id,
  });
  assert.equal(overRet.status, 409);

  // Cancel ch1 -> must restore ONLY remaining 70 pieces -> Avail 125, Sold 0!
  const cancel1 = await requestJson(server, "PUT", `/api/challans/cancel/${ch1.challan_no}`);
  assert.equal(cancel1.status, 200);

  // Repeat cancel twice -> total restored remains 70, NOT 140!
  const cancel1Repeat = await requestJson(server, "PUT", `/api/challans/cancel/${ch1.challan_no}`);
  assert.equal(cancel1Repeat.status, 200);
  assert.equal(cancel1Repeat.body.alreadyCancelled, true);

  batchRow = (await db.query("SELECT quantity, available_qty FROM batches WHERE id = $1", [batchE405_0])).rows[0];
  assert.equal(Number(batchRow.available_qty), 125);
  assert.equal(Number(batchRow.quantity) - Number(batchRow.available_qty), 0); // Sold = 0

  const ch1After = (await db.query("SELECT is_cancelled, restored_qty, quantity FROM challans WHERE id = $1", [ch1.id])).rows[0];
  assert.equal(ch1After.is_cancelled, true);
  assert.equal(Number(ch1After.quantity), 100);
  assert.equal(Number(ch1After.restored_qty), 70);

  const s1After = (await db.query("SELECT ordered_qty, cancelled_qty, pending_qty, status FROM sales WHERE id = $1", [s1.id])).rows[0];
  assert.equal(Number(s1After.ordered_qty), 100); // Original ordered_qty preserved!
  assert.equal(Number(s1After.cancelled_qty), 100);
  assert.equal(Number(s1After.pending_qty), 0);
  assert.equal(s1After.status, "Cancelled");

  // Editing or deleting the return after ch1 is cancelled must be blocked (HTTP 409)
  assert.equal((await requestJson(server, "DELETE", `/api/sales-returns/${r1.body.id}`)).status, 409);
  assert.equal((await requestJson(server, "PUT", `/api/sales-returns/${r1.body.id}`, { quantity: 10 })).status, 409);

  // Verify Daily Export movements for E 405 (-100 delivery, +30 sales return, +70 cancel restore = 125 closing, 0 discrepancy)
  const txs1 = await getLedgerTransactions({ batchId: batchE405_0, productId: prodE405, startDate: todayStr, endDate: todayStr });
  assert.equal(txs1.filter((t) => t.source === "sale" && t.qty === 100).length, 1);
  assert.equal(txs1.filter((t) => t.source === "sales_return" && t.qty === 30).length, 1);
  assert.equal(txs1.filter((t) => t.source === "sale_cancel" && t.qty === 70).length, 1);
  const ledger1 = await getDailyExportLedger({ startDate: "2026-12-01", endDate: todayStr, viewMode: "product_batch" });
  const e405Ledger = ledger1.items.find((i) => i.batchId === batchE405_0);
  assert.equal(e405Ledger.closingStockAtEnd, 125);
  assert.equal(e405Ledger.currentAvailable, 125);
  assert.equal(e405Ledger.discrepancy, 0);

  // --- Scenario 2: Deliver 100 -> Return 100 -> Cancel -> Restore 0 ---
  const o2 = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Taruan",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "E 405", batchNo: "0", quantity: 100, stockCategory: "Available" }],
  });
  const ch2 = (await db.query("SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE", [o2.body[0].id])).rows[0];
  await requestJson(server, "PUT", `/api/challans/group/${ch2.challan_no}/deliver`, { deliveryDate: todayStr });
  await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Taruan",
    product_name: "E 405",
    quantity: 100,
    batch_no: "0",
    receive_date: todayStr,
    return_type: "sales_linked",
    challan_id: ch2.id,
  });
  assert.equal((await requestJson(server, "PUT", `/api/challans/cancel/${ch2.challan_no}`)).status, 200);
  assert.equal(Number((await db.query("SELECT restored_qty FROM challans WHERE id = $1", [ch2.id])).rows[0].restored_qty), 0);
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchE405_0])).rows[0].available_qty), 125);

  // --- Scenario 3: Deliver 100 + No return -> Cancel restores full 100 ---
  const o3 = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Taruan",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "E 405", batchNo: "0", quantity: 100, stockCategory: "Available" }],
  });
  const ch3 = (await db.query("SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE", [o3.body[0].id])).rows[0];
  assert.equal((await requestJson(server, "PUT", `/api/challans/cancel/${ch3.challan_no}`)).status, 200);
  assert.equal(Number((await db.query("SELECT restored_qty FROM challans WHERE id = $1", [ch3.id])).rows[0].restored_qty), 100);
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchE405_0])).rows[0].available_qty), 125);

  // --- Scenario 4: Deliver 100 + Independent Return 30 (same customer/product/batch) -> Cancel restores full 100 (final 155) ---
  const o4 = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Taruan",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "E 405", batchNo: "0", quantity: 100, stockCategory: "Available" }],
  });
  const ch4 = (await db.query("SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE", [o4.body[0].id])).rows[0];
  const rIndep = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Taruan",
    product_name: "E 405",
    quantity: 30,
    batch_no: "0",
    receive_date: todayStr,
    return_type: "independent",
  });
  assert.equal(rIndep.status, 200);
  assert.equal(rIndep.body.return_type, "independent");
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchE405_0])).rows[0].available_qty), 55); // 25 + 30
  assert.equal((await requestJson(server, "PUT", `/api/challans/cancel/${ch4.challan_no}`)).status, 200);
  assert.equal(Number((await db.query("SELECT restored_qty FROM challans WHERE id = $1", [ch4.id])).rows[0].restored_qty), 100);
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchE405_0])).rows[0].available_qty), 155); // 125 + 30 independent

  // --- Scenario 5: Return 30 linked to Sale A, Cancel Sale B (same Taruan / E 405 / Batch 0) -> Sale B restores full 100 ---
  // Reset available_qty to 225 via batch adjustment (+70) so both 100-qty orders create full 100-unit challans without splitting into P- drafts
  await db.query("UPDATE batches SET quantity = quantity + 70, available_qty = available_qty + 70 WHERE id = $1", [batchE405_0]);
  const oA = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Taruan",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "E 405", batchNo: "0", quantity: 100, stockCategory: "Available" }],
  });
  const oB = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Taruan",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "E 405", batchNo: "0", quantity: 100, stockCategory: "Available" }],
  });
  const chA = (await db.query("SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE", [oA.body[0].id])).rows[0];
  const chB = (await db.query("SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE", [oB.body[0].id])).rows[0];
  assert.equal(Number(chA.quantity), 100);
  assert.equal(Number(chB.quantity), 100);
  // Link return 30 to chA only
  await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Taruan",
    product_name: "E 405",
    quantity: 30,
    batch_no: "0",
    receive_date: todayStr,
    return_type: "sales_linked",
    challan_id: chA.id,
  });
  // Cancel chB -> must restore 100 (NOT 70!)
  assert.equal((await requestJson(server, "PUT", `/api/challans/cancel/${chB.challan_no}`)).status, 200);
  assert.equal(Number((await db.query("SELECT restored_qty FROM challans WHERE id = $1", [chB.id])).rows[0].restored_qty), 100);
  // Cancel chA -> restores 70
  assert.equal((await requestJson(server, "PUT", `/api/challans/cancel/${chA.challan_no}`)).status, 200);
  assert.equal(Number((await db.query("SELECT restored_qty FROM challans WHERE id = $1", [chA.id])).rows[0].restored_qty), 70);

  // --- Scenario 6: Ambiguous legacy_unallocated return blocks cancellation (HTTP 409) until resolved via PUT ---
  const oLeg = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Taruan",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "E 405", batchNo: "0", quantity: 50, stockCategory: "Available" }],
  });
  const chLeg = (await db.query("SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE", [oLeg.body[0].id])).rows[0];
  const legRetId = "60000000-0000-4000-8000-000000000001";
  await db.query(
    `INSERT INTO sales_returns (id, product_id, batch_id, return_type, client_name, product_name, quantity, batch_no, receive_date)
     VALUES ($1, $2, $3, 'legacy_unallocated', 'Taruan', 'E 405', 10, '0', $4)`,
    [legRetId, prodE405, batchE405_0, todayStr],
  );
  await db.query("UPDATE batches SET available_qty = available_qty + 10 WHERE id = $1", [batchE405_0]);
  const blockedCancel = await requestJson(server, "PUT", `/api/challans/cancel/${chLeg.challan_no}`);
  assert.equal(blockedCancel.status, 409);
  // Resolve ambiguity by linking legacy return to chLeg via PUT -> cancellation now succeeds restoring 50 - 10 = 40
  const resolveLeg = await requestJson(server, "PUT", `/api/sales-returns/${legRetId}`, {
    quantity: 10,
    return_type: "sales_linked",
    challan_id: chLeg.id,
  });
  assert.equal(resolveLeg.status, 200);
  assert.equal((await requestJson(server, "PUT", `/api/challans/cancel/${chLeg.challan_no}`)).status, 200);
  assert.equal(Number((await db.query("SELECT restored_qty FROM challans WHERE id = $1", [chLeg.id])).rows[0].restored_qty), 40);
});

test("PG Concurrency, Multi-Challan Split Order, Rollback, and Milestone 3 Verify", async () => {
  const todayStr = getIstDateString();
  await db.query(`TRUNCATE TABLE stock_movements, batch_rename_history, challans, sales_returns, sales, purchases, holds, batches, products, clients RESTART IDENTITY CASCADE`);

  const prodE405 = "10000000-0000-4000-8000-000000000405";
  const batchE405_0 = "20000000-0000-4000-8000-000000000405";
  await db.query(`INSERT INTO products (id, name, category, status) VALUES ($1, 'E 405', 'ELITE LAM', 'Active')`, [prodE405]);
  await db.query(
    `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status)
     VALUES ($1, $2, 'E 405', 'ELITE LAM', '0', 125, 125, '2026-12-01', 'Active')`,
    [batchE405_0, prodE405],
  );
  await db.query(
    `INSERT INTO stock_movements (movement_type, source_type, source_id, product_id, batch_id, stock_category, quantity, balance_before, balance_after, effective_date)
     VALUES ('IN', 'batch_initial', $1::text, $2::uuid, $1::uuid, 'Available', 125, 0, 125, '2026-12-01')`,
    [batchE405_0, prodE405],
  );

  // 1) Concurrent cancellation on returned challan restores once (70, not 140)
  const oConc = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Taruan",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "E 405", batchNo: "0", quantity: 100, stockCategory: "Available" }],
  });
  const chConc = (await db.query("SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE", [oConc.body[0].id])).rows[0];
  await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Taruan",
    product_name: "E 405",
    quantity: 30,
    batch_no: "0",
    receive_date: todayStr,
    return_type: "sales_linked",
    challan_id: chConc.id,
  });
  const [cRes1, cRes2] = await Promise.all([
    requestJson(server, "PUT", `/api/challans/cancel/${chConc.challan_no}`),
    requestJson(server, "PUT", `/api/challans/cancel/${chConc.challan_no}`),
  ]);
  assert.equal(cRes1.status, 200);
  assert.equal(cRes2.status, 200);
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchE405_0])).rows[0].available_qty), 125);
  assert.equal(Number((await db.query("SELECT restored_qty FROM challans WHERE id = $1", [chConc.id])).rows[0].restored_qty), 70);

  // 2) Multiple challans for one order (CH-1 qty 60 + P-1 qty 40) -> return 30 on CH-1 -> cancel CH-1 cancels both cleanly (30 + 40 = 70 + 30 return = 100 -> Avail 125)
  const oSplit = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Taruan",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "E 405", batchNo: "0", quantity: 100, stockCategory: "Available" }],
  });
  const sSplitId = oSplit.body[0].id;
  const chPrimary = (await db.query("SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE", [sSplitId])).rows[0];
  await db.query("UPDATE challans SET quantity = 60 WHERE id = $1", [chPrimary.id]);
  const pSplitId = "50000000-0000-4000-8000-000000000405";
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, is_cancelled, product_id, batch_id)
     VALUES ($1, 'P-SPLIT-405', $2, 'Taruan', 'E 405', '0', 40, 'Pending', FALSE, $3, $4)`,
    [pSplitId, sSplitId, prodE405, batchE405_0],
  );
  // Return 30 on chPrimary
  await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Taruan",
    product_name: "E 405",
    quantity: 30,
    batch_no: "0",
    receive_date: todayStr,
    return_type: "sales_linked",
    challan_id: chPrimary.id,
  });
  assert.equal((await requestJson(server, "PUT", `/api/challans/cancel/${chPrimary.challan_no}`)).status, 200);
  assert.equal(Number((await db.query("SELECT restored_qty FROM challans WHERE id = $1", [chPrimary.id])).rows[0].restored_qty), 30);
  assert.equal(Number((await db.query("SELECT restored_qty FROM challans WHERE id = $1", [pSplitId])).rows[0].restored_qty), 40);
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchE405_0])).rows[0].available_qty), 125);

  const splitLedger = await getDailyExportLedger({ startDate: "2026-12-01", endDate: todayStr, viewMode: "product_batch" });
  const splitRow = splitLedger.items.find((i) => i.batchId === batchE405_0);
  assert.equal(splitRow.closingStockAtEnd, 125);
  assert.equal(splitRow.discrepancy, 0);

  // 3) Rollback check: failing transaction during cancel does not alter challan or stock
  await assert.rejects(
    db.withTransaction(async (client) => {
      await client.query("UPDATE batches SET available_qty = available_qty + 50 WHERE id = $1", [batchE405_0]);
      throw new Error("Simulated cancellation failure");
    }),
  );
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchE405_0])).rows[0].available_qty), 125);

  // 4) Milestone 3 migration apply/verify idempotency on isolated DB
  const { applyMilestone3Migration, verifyMilestone3Migration } = require("../migrations/milestone3_sales_returns_linking");
  const m3Apply = await applyMilestone3Migration();
  assert.equal(m3Apply.schemaUpdated, true);
  const m3Verify = await verifyMilestone3Migration(db);
  assert.equal(m3Verify.allColumnsPresent, true);
  assert.equal(m3Verify.allIndexesPresent, true);
});

test("PG Legacy Return Resolution (CH-0190 / Taruan 30) + Metadata-Only PUT + reconcileAllProductStocks Agreement", async () => {
  const todayStr = getIstDateString();
  await db.query(`TRUNCATE TABLE stock_movements, batch_rename_history, challans, sales_returns, sales, purchases, holds, batches, products, clients RESTART IDENTITY CASCADE`);

  const prodE405 = "29801d49-4f72-4328-8c61-12612193e403";
  const batchE405 = "68c7bc3c-9d79-4ce6-8011-29e808fec075";
  const prodAA = "a2c3cfb0-8566-4798-b2c9-3586d9d23bfc";
  const batchAA = "20000000-0000-4000-8000-000000000aa0";
  const prodQ1 = "3951b20f-b81f-431c-9b9b-1ed23ed84a94";
  const batchQ1 = "d8233df8-e366-44c5-bc3b-ca8331265f37";

  await db.query(
    `INSERT INTO products (id, name, category, status) VALUES
      ($1, 'E 405', 'ELITE LAM', 'Active'),
      ($2, 'AA', 'OTHER', 'Active'),
      ($3, 'Q-1', 'OTHER', 'Active')`,
    [prodE405, prodAA, prodQ1],
  );
  await db.query(
    `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status) VALUES
      ($1, $2, 'E 405', 'ELITE LAM', '0', 125, 155, '2026-12-01', 'Active'),
      ($3, $4, 'AA', 'OTHER', '0', 10, 20, '2026-08-01', 'Active'),
      ($5, $6, 'Q-1', 'OTHER', 'S-1', 0, 20, '2026-10-01', 'Active')`,
    [batchE405, prodE405, batchAA, prodAA, batchQ1, prodQ1],
  );
  await db.query(
    `INSERT INTO stock_movements (movement_type, source_type, source_id, product_id, batch_id, stock_category, quantity, balance_before, balance_after, effective_date, notes) VALUES
      ('IN', 'batch_initial', $1::text, $2::uuid, $1::uuid, 'Available', 125, 0, 125, '2026-12-01', 'Opening E 405')`,
    [batchE405, prodE405],
  );

  // Reconstruct CH-0190 / ORD-MY1JVKND (100 sold -> pre-fix return 21925c1a (+30) -> pre-fix cancel restored 100 -> physical 155)
  const sale0190 = "6aa19d24-c844-4f25-b58a-d32068581a85";
  const ch0190 = "b608f5a5-6287-45ba-8179-43ddd87eda0f";
  const retTaruan30 = "21925c1a-bd8b-4c7f-af29-2c92590d8343";
  const retRonak = "141234b5-41e5-4a1f-a806-6aa3ceb65454";
  const retAnsh1 = "c548f607-0f06-4372-a2d7-6f9e854017f2";
  const retAnsh2 = "3199a156-fb99-42fa-96b4-f45d89e7ae83";

  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, cancelled_qty, order_date, batch_no, status, product_id, batch_id)
     VALUES ($1, 'ORD-MY1JVKND', 'Taruan', 'E 405', 'Regular', 100, 0, 0, 100, $2, '0', 'Cancelled', $3, $4)`,
    [sale0190, todayStr, prodE405, batchE405],
  );
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, restored_qty, status, is_cancelled, cancelled_at, product_id, batch_id)
     VALUES ($1, 'CH-0190', $2, 'Taruan', 'E 405', '0', 100, 100, 'Cancelled', TRUE, CURRENT_TIMESTAMP, $3, $4)`,
    [ch0190, sale0190, prodE405, batchE405],
  );
  await db.query(
    `INSERT INTO stock_movements (movement_type, source_type, source_id, product_id, batch_id, stock_category, quantity, balance_before, balance_after, effective_date, notes) VALUES
      ('OUT', 'sale_create', $1::text, $2::uuid, $3::uuid, 'Available', 100, 125, 25, $4, 'ORD-MY1JVKND'),
      ('IN', 'sales_return', $5::text, $2::uuid, $3::uuid, 'Available', 30, 25, 55, $4, 'Return Taruan'),
      ('IN', 'challan_cancel_restore', $6::text, $2::uuid, $3::uuid, 'Available', 100, 55, 155, $4, 'Pre-fix cancel CH-0190')`,
    [sale0190, prodE405, batchE405, todayStr, retTaruan30, ch0190],
  );

  // Seed all 4 legacy_unallocated returns
  await db.query(
    `INSERT INTO sales_returns (id, product_id, batch_id, return_type, client_name, product_name, quantity, batch_no, receive_date) VALUES
      ($1, $2, $3, 'legacy_unallocated', 'Taruan', 'e 405', 30, '0', $4),
      ($5, $6, NULL, 'legacy_unallocated', 'Ronak TTTTTTTTTTTTTTTTTTTTTTTT', 'AA', 10, '0', '2026-08-17'),
      ($7, $8, $9, 'legacy_unallocated', 'ansh', 'Q-1', 10, 'S-1', '2026-10-16'),
      ($10, $8, $9, 'legacy_unallocated', 'ansh', 'Q-1', 10, 'S-1', '2026-10-16')`,
    [retTaruan30, prodE405, batchE405, todayStr, retRonak, prodAA, retAnsh1, prodQ1, batchQ1, retAnsh2],
  );

  // 1) Before resolution, a fresh Taruan / E 405 order cannot cancel (HTTP 409 legacy blocker)
  const freshOrder = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Taruan",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "E 405", batchNo: "0", quantity: 50, stockCategory: "Available" }],
  });
  assert.equal(freshOrder.status, 200);
  const freshCh = (await db.query("SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE", [freshOrder.body[0].id])).rows[0];
  assert.equal((await requestJson(server, "PUT", `/api/challans/cancel/${freshCh.challan_no}`)).status, 409);

  // Cancel freshOrder now stays pending until legacy return is resolved; test validation guards on PUT /api/sales-returns/:id:
  // Changing quantity while resolving legacy -> cancelled challan must be rejected (HTTP 409)
  assert.equal(
    (await requestJson(server, "PUT", `/api/sales-returns/${retTaruan30}`, {
      return_type: "sales_linked",
      challan_id: ch0190,
      quantity: 25,
    })).status,
    409,
  );
  // Mismatched client/product on cancelled challan must be rejected (HTTP 400)
  assert.equal(
    (await requestJson(server, "PUT", `/api/sales-returns/${retAnsh1}`, {
      return_type: "sales_linked",
      challan_id: ch0190,
      quantity: 10,
    })).status,
    400,
  );

  const movementsBeforeResolve = Number((await db.query("SELECT COUNT(*)::int AS cnt FROM stock_movements")).rows[0].cnt);
  const e405AvailBeforeResolve = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchE405])).rows[0].available_qty);

  // 2) Resolve 21925c1a to CH-0190 (metadata-only link: MUST succeed with ZERO new stock movements & ZERO batch changes!)
  const resolveRes = await requestJson(server, "PUT", `/api/sales-returns/${retTaruan30}`, {
    return_type: "sales_linked",
    challan_id: ch0190,
    sales_id: sale0190,
    quantity: 30,
  });
  assert.equal(resolveRes.status, 200);
  assert.equal(resolveRes.body.return_type, "sales_linked");
  assert.equal(resolveRes.body.challan_id, ch0190);
  assert.equal(resolveRes.body.sales_id, sale0190);
  assert.equal(resolveRes.body.challan_no, "CH-0190");
  assert.equal(Number(resolveRes.body.quantity), 30);

  const movementsAfterResolve = Number((await db.query("SELECT COUNT(*)::int AS cnt FROM stock_movements")).rows[0].cnt);
  const e405AvailAfterResolve = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchE405])).rows[0].available_qty);
  assert.equal(movementsAfterResolve, movementsBeforeResolve, "Metadata-only legacy resolution must create ZERO stock movements");
  assert.equal(e405AvailAfterResolve, e405AvailBeforeResolve, "Metadata-only legacy resolution must not modify physical stock");

  // 3) Unrelated 3 legacy returns remain strictly 'legacy_unallocated'
  const unresolvedTypes = (await db.query("SELECT id, return_type FROM sales_returns WHERE id = ANY($1::uuid[]) ORDER BY id", [[retRonak, retAnsh1, retAnsh2]])).rows;
  assert.equal(unresolvedTypes.length, 3);
  assert.ok(unresolvedTypes.every((r) => r.return_type === "legacy_unallocated"));

  // 4) Once linked to cancelled CH-0190, it CANNOT be reduced, increased, switched to independent, reassigned, or deleted!
  assert.equal((await requestJson(server, "PUT", `/api/sales-returns/${retTaruan30}`, { quantity: 20 })).status, 409);
  assert.equal((await requestJson(server, "PUT", `/api/sales-returns/${retTaruan30}`, { quantity: 35 })).status, 409);
  assert.equal((await requestJson(server, "PUT", `/api/sales-returns/${retTaruan30}`, { return_type: "independent", quantity: 30 })).status, 409);
  assert.equal((await requestJson(server, "PUT", `/api/sales-returns/${retTaruan30}`, { return_type: "sales_linked", challan_id: freshCh.id, quantity: 30 })).status, 409);
  assert.equal((await requestJson(server, "DELETE", `/api/sales-returns/${retTaruan30}`)).status, 409);

  // 5) Fresh Taruan / E 405 challan now cancels cleanly! (Record 10 linked return on freshCh -> cancel -> restores 40 -> physical back to 155)
  assert.equal(
    (await requestJson(server, "POST", "/api/sales-returns", {
      client_name: "Taruan",
      product_name: "E 405",
      quantity: 10,
      batch_no: "0",
      receive_date: todayStr,
      return_type: "sales_linked",
      challan_id: freshCh.id,
    })).status,
    200,
  );
  assert.equal((await requestJson(server, "PUT", `/api/challans/cancel/${freshCh.challan_no}`)).status, 200);
  assert.equal(Number((await db.query("SELECT restored_qty FROM challans WHERE id = $1", [freshCh.id])).rows[0].restored_qty), 40);

  // Also add an independent return of +20 for Taruan / E 405 -> physical becomes 175
  assert.equal(
    (await requestJson(server, "POST", "/api/sales-returns", {
      client_name: "Taruan",
      product_name: "E 405",
      quantity: 20,
      batch_no: "0",
      receive_date: todayStr,
      return_type: "independent",
    })).status,
    200,
  );
  const physicalBeforeReconcile = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchE405])).rows[0].available_qty);
  assert.equal(physicalBeforeReconcile, 175);

  // 6) reconcileAllProductStocks('E 405') must agree with BOTH physical balance (175) AND Daily Export ledger (175, discrepancy 0)!
  await reconcileAllProductStocks("E 405");
  const physicalAfterReconcile = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchE405])).rows[0].available_qty);
  assert.equal(physicalAfterReconcile, 175, "reconcileAllProductStocks must preserve linked cancelled + independent returns cleanly");

  const ledger = await getDailyExportLedger({ startDate: "2026-12-01", endDate: todayStr, viewMode: "product_batch" });
  const row = ledger.items.find((i) => i.batchId === batchE405);
  assert.equal(row.closingStockAtEnd, 175);
  assert.equal(row.currentAvailable, 175);
  assert.equal(row.discrepancy, 0);
});

test("Independent return Sold calculation matrix matches GET /api/batches, reconcile, and Daily Export", async () => {
  const todayStr = getIstDateString();
  const prodIndep = "10000000-0000-4000-8000-000000000401";
  const batchIndep = "20000000-0000-4000-8000-000000000401";
  const prodLinked = "10000000-0000-4000-8000-000000000402";
  const batchLinked = "20000000-0000-4000-8000-000000000402";

  await db.query(
    `INSERT INTO products (id, name, category) VALUES
      ($1, '17904 (502)', 'GLORIO'),
      ($2, '17905 (503)', 'GLORIO')`,
    [prodIndep, prodLinked],
  );
  await db.query(
    `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status) VALUES
      ($1, $2, '17904 (502)', 'GLORIO', '0', 10, 10, $3, 'Active'),
      ($4, $5, '17905 (503)', 'GLORIO', '0', 10, 10, $3, 'Active')`,
    [batchIndep, prodIndep, todayStr, batchLinked, prodLinked],
  );
  await db.query(
    `INSERT INTO stock_movements (movement_type, source_type, source_id, product_id, batch_id, stock_category, quantity, balance_before, balance_after, effective_date, notes) VALUES
      ('IN', 'batch_initial', $1::text, $2::uuid, $1::uuid, 'Available', 10, 0, 10, $3, 'Initial GLORIO 502'),
      ('IN', 'batch_initial', $4::text, $5::uuid, $4::uuid, 'Available', 10, 0, 10, $3, 'Initial GLORIO 503')`,
    [batchIndep, prodIndep, todayStr, batchLinked, prodLinked],
  );

  // Case 1: Initial 10, independent return 5 => Sold 0, Available 15
  const retCreateRes = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "GLORIO Client",
    product_name: "17904 (502)",
    quantity: 5,
    batch_no: "0",
    receive_date: todayStr,
    return_type: "independent",
  });
  assert.equal(retCreateRes.status, 200);
  const indepReturnId = retCreateRes.body.id;

  const case1Page = await requestJson(
    server,
    "GET",
    "/api/batches?page=1&limit=50&search=17904%20(502)",
  );
  assert.equal(case1Page.status, 200);
  assert.equal(case1Page.body.data.length, 1, "Join must not duplicate batch rows");
  assert.equal(Number(case1Page.body.data[0].available_qty), 15);
  assert.equal(Number(case1Page.body.data[0].independent_returned_qty), 5);
  assert.equal(Number(case1Page.body.stats.totalSales), 0, "Case 1 stats.totalSales must be 0, not -5");

  const case1Gt0 = await requestJson(
    server,
    "GET",
    "/api/batches?page=1&limit=50&search=17904%20(502)&soldType=%3E0",
  );
  assert.equal(case1Gt0.status, 200);
  assert.equal(case1Gt0.body.data.length, 0);
  assert.equal(Number(case1Gt0.body.total), 0);

  const case1Eq0 = await requestJson(
    server,
    "GET",
    "/api/batches?page=1&limit=50&search=17904%20(502)&soldType=%3D0",
  );
  assert.equal(case1Eq0.status, 200);
  assert.equal(case1Eq0.body.data.length, 1);

  const nonPageRes = await requestJson(server, "GET", "/api/batches?category=GLORIO");
  assert.equal(nonPageRes.status, 200);
  const nonPage502 = nonPageRes.body.find((r) => r.id === batchIndep);
  assert.equal(Number(nonPage502.independent_returned_qty), 5);

  await reconcileAllProductStocks("17904 (502)");
  assert.equal(
    Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchIndep])).rows[0].available_qty),
    15,
    "reconcileAllProductStocks must preserve Available 15",
  );

  // Case 5: Independent return with movement history blocks hard DELETE (409); Cancel Return reverses cleanly => Sold 0, Available 10
  assert.equal((await requestJson(server, "DELETE", `/api/sales-returns/${indepReturnId}`)).status, 409);
  const delRes = await requestJson(server, "POST", `/api/sales-returns/${indepReturnId}/cancel`, { cancelDate: todayStr });
  assert.equal(delRes.status, 200);
  const case5Page = await requestJson(
    server,
    "GET",
    "/api/batches?page=1&limit=50&search=17904%20(502)",
  );
  assert.equal(Number(case5Page.body.data[0].available_qty), 10);
  assert.equal(Number(case5Page.body.data[0].independent_returned_qty), 0);
  assert.equal(Number(case5Page.body.stats.totalSales), 0);

  // Case 2: Initial 10, sale 6, independent return 5 => Sold 6, Available 9
  const sale6Res = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "GLORIO Client",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "17904 (502)", batchNo: "0", quantity: 6, stockCategory: "Available" }],
  });
  assert.equal(sale6Res.status, 200);
  const sale6Id = sale6Res.body[0].id;
  const ch6RowBefore = (await db.query("SELECT id, quantity FROM challans WHERE sales_id = $1", [sale6Id])).rows[0];

  const ret5Res = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "GLORIO Client",
    product_name: "17904 (502)",
    quantity: 5,
    batch_no: "0",
    receive_date: todayStr,
    return_type: "independent",
  });
  assert.equal(ret5Res.status, 200);
  const ret5Id = ret5Res.body.id;

  const ch6RowAfter = (await db.query("SELECT ordered_qty, delivered_qty FROM sales WHERE id = $1", [sale6Id])).rows[0];
  const ch6ChallanAfter = (await db.query("SELECT quantity FROM challans WHERE id = $1", [ch6RowBefore.id])).rows[0];
  assert.equal(Number(ch6RowAfter.ordered_qty), 6);
  assert.equal(Number(ch6ChallanAfter.quantity), 6, "Independent return must never alter sales or challan quantity");

  const case2Page = await requestJson(
    server,
    "GET",
    "/api/batches?page=1&limit=50&search=17904%20(502)",
  );
  assert.equal(Number(case2Page.body.data[0].available_qty), 9);
  assert.equal(Number(case2Page.body.data[0].independent_returned_qty), 5);
  assert.equal(Number(case2Page.body.stats.totalSales), 6);

  const case2Gt0 = await requestJson(
    server,
    "GET",
    "/api/batches?page=1&limit=50&search=17904%20(502)&soldType=%3E0",
  );
  assert.equal(case2Gt0.body.data.length, 1);

  // Case 4: Edit independent return from 5 to 3 => Sold 6, Available 7
  const edit3Res = await requestJson(server, "PUT", `/api/sales-returns/${ret5Id}`, {
    client_name: "GLORIO Client",
    product_name: "17904 (502)",
    quantity: 3,
    batch_no: "0",
    receive_date: todayStr,
    return_type: "independent",
  });
  assert.equal(edit3Res.status, 200);

  const case4Page = await requestJson(
    server,
    "GET",
    "/api/batches?page=1&limit=50&search=17904%20(502)",
  );
  assert.equal(Number(case4Page.body.data[0].available_qty), 7);
  assert.equal(Number(case4Page.body.data[0].independent_returned_qty), 3);
  assert.equal(Number(case4Page.body.stats.totalSales), 6);

  await reconcileAllProductStocks("17904 (502)");
  assert.equal(
    Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchIndep])).rows[0].available_qty),
    7,
  );

  // Case 3: Initial 10, sale 6, sales-linked return 2 => Sold 4, Available 6
  const linkedSaleRes = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "GLORIO Client",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "17905 (503)", batchNo: "0", quantity: 6, stockCategory: "Available" }],
  });
  assert.equal(linkedSaleRes.status, 200);
  const linkedCh = (await db.query("SELECT id FROM challans WHERE sales_id = $1", [linkedSaleRes.body[0].id])).rows[0];

  const linkedRetRes = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "GLORIO Client",
    product_name: "17905 (503)",
    quantity: 2,
    batch_no: "0",
    receive_date: todayStr,
    return_type: "sales_linked",
    challan_id: linkedCh.id,
  });
  assert.equal(linkedRetRes.status, 200);

  const case3Page = await requestJson(
    server,
    "GET",
    "/api/batches?page=1&limit=50&search=17905%20(503)",
  );
  assert.equal(Number(case3Page.body.data[0].available_qty), 6);
  assert.equal(Number(case3Page.body.data[0].independent_returned_qty), 0);
  assert.equal(Number(case3Page.body.stats.totalSales), 4);

  await reconcileAllProductStocks("17905 (503)");
  assert.equal(
    Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchLinked])).rows[0].available_qty),
    6,
  );

  const ledger = await getDailyExportLedger({
    startDate: todayStr,
    endDate: todayStr,
    viewMode: "product_batch",
  });
  const rowIndep = ledger.items.find((i) => i.batchId === batchIndep);
  const rowLinked = ledger.items.find((i) => i.batchId === batchLinked);
  assert.equal(rowIndep.closingStockAtEnd, 7);
  assert.equal(rowIndep.discrepancy, 0);
  assert.equal(rowLinked.closingStockAtEnd, 6);
  assert.equal(rowLinked.discrepancy, 0);
});

test("PG Delivered & Split Order Cancel (PUT /api/sales/:id/cancel): single, split CH/P, returns, independent, partial, idempotency, concurrency & delete guards", async () => {
  const todayStr = getIstDateString();
  await db.query(`TRUNCATE TABLE stock_movements, batch_rename_history, challans, sales_returns, sales, purchases, holds, batches, products, clients RESTART IDENTITY CASCADE`);

  const prodAcr108 = "10000000-0000-4000-8000-000000000501";
  const batchAcr108 = "20000000-0000-4000-8000-000000000501";
  const prodMulti = "10000000-0000-4000-8000-000000000502";
  const batchMulti = "20000000-0000-4000-8000-000000000502";

  await db.query(
    `INSERT INTO products (id, name, category, status) VALUES
      ($1, 'ACR 108', 'ACRIKA', 'Active'),
      ($2, 'E 500', 'ELITE LAM', 'Active')`,
    [prodAcr108, prodMulti],
  );
  // Seed ACR 108 S-33 mimicking ORD-MY1OVYKN baseline: quantity 18 + purchase 4 = 22, previous delivered sales 20, indep return 3 -> avail before ORD-MY1OVYKN = 1? Wait: set clean 18 initial + 10 prior sale? Even simpler: mimic exact numbers cleanly:
  // Initial 18, two prior delivered sales of 10 total (5+5), indep return 3, prior purchase +4 -> available 1 before MY1OVYKN -> MY1OVYKN (-5 -> -4) + purchase (+4 -> 0) + linked return (+2 -> 2). Here quantity = 22, Sold = 23, Available = 2!
  await db.query(
    `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status) VALUES
      ($1, $2, 'ACR 108', 'ACRIKA', 'S-33', 18, 18, '2026-12-01', 'Active'),
      ($3, $4, 'E 500', 'ELITE LAM', '0', 100, 100, '2026-12-01', 'Active')`,
    [batchAcr108, prodAcr108, batchMulti, prodMulti],
  );
  await db.query(
    `INSERT INTO stock_movements (movement_type, source_type, source_id, product_id, batch_id, stock_category, quantity, balance_before, balance_after, effective_date, notes) VALUES
      ('IN', 'batch_initial', $1::text, $2::uuid, $1::uuid, 'Available', 18, 0, 18, '2026-12-01', 'Opening ACR 108'),
      ('IN', 'batch_initial', $3::text, $4::uuid, $3::uuid, 'Available', 100, 0, 100, '2026-12-01', 'Opening E 500')`,
    [batchAcr108, prodAcr108, batchMulti, prodMulti],
  );

  // Two prior sales of 10 each (=20) to Taruan + 3 independent return (test #5: independent return must never reduce cancellation restoration!)
  const priorSale1 = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Taruan",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "ACR 108", batchNo: "S-33", quantity: 10, stockCategory: "Available" }],
  });
  const priorCh1 = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [priorSale1.body[0].id])).rows[0];
  await requestJson(server, "PUT", `/api/challans/group/${priorCh1.challan_no}/deliver`, { deliveryDate: todayStr });

  const priorSale2 = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Taruan",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "ACR 108", batchNo: "S-33", quantity: 10, stockCategory: "Available" }],
  });
  const priorCh2 = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [priorSale2.body[0].id])).rows[0];
  await requestJson(server, "PUT", `/api/challans/group/${priorCh2.challan_no}/deliver`, { deliveryDate: todayStr });

  // Wait: 18 - 20 = -2, add independent return of 3 -> available becomes 1
  const indepRes = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Taruan",
    product_name: "ACR 108",
    quantity: 3,
    batch_no: "S-33",
    receive_date: todayStr,
    return_type: "independent",
  });
  assert.equal(indepRes.status, 200);

  // Create target split order of 5: available is 1, so POST /api/sales/bulk auto-splits into CH (1) + P (4)!
  const splitRes = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Taruan",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "ACR 108", batchNo: "S-33", quantity: 5, stockCategory: "Available" }],
  });
  assert.equal(splitRes.status, 200);
  const splitSale = splitRes.body[0];
  const splitChallansCreated = (await db.query("SELECT * FROM challans WHERE sales_id = $1 ORDER BY challan_no ASC", [splitSale.id])).rows;
  const chSplit1 = splitChallansCreated.find((c) => c.challan_no.startsWith("CH-"));
  const pSplit4 = splitChallansCreated.find((c) => c.challan_no.startsWith("P-"));
  assert.ok(chSplit1 && pSplit4, "POST /api/sales/bulk must auto-split 5 into CH(1) and P(4)");
  assert.equal(Number(chSplit1.quantity), 1);
  assert.equal(Number(pSplit4.quantity), 4);
  const pSplit4Id = pSplit4.id;

  // Purchase +4 -> avail goes -4 -> 0
  const purRes = await requestJson(server, "POST", "/api/purchases", {
    supplier_name: "GLORIO",
    product_name: "ACR 108",
    category: "ACRIKA",
    quantity: 4,
    rate: 0,
    batch_number: "S-33",
    date: todayStr,
  });
  assert.equal(purRes.status, 200);
  // Confirm P and deliver BOTH CH (1) and P (4)
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${pSplit4.challan_no}/confirm`)).status, 200);
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${chSplit1.challan_no}/deliver`, { deliveryDate: todayStr })).status, 200);
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${pSplit4.challan_no}/deliver`, { deliveryDate: todayStr })).status, 200);
  // Linked return of 2 against P -> avail goes 0 -> 2, Sold = 22 + 3 - 2 = 23
  const splitRetRes = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Taruan",
    product_name: "ACR 108",
    quantity: 2,
    batch_no: "S-33",
    receive_date: todayStr,
    return_type: "sales_linked",
    challan_id: pSplit4Id,
  });
  assert.equal(splitRetRes.status, 200);
  const splitRetId = splitRetRes.body.id;

  const beforeStats = await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=ACR%20108");
  assert.equal(Number(beforeStats.body.data[0].available_qty), 2);
  assert.equal(Number(beforeStats.body.stats.totalSales), 23);

  // Tests #2, #3, #5, #9, #8, #13: Concurrent + Repeated Order Cancel via PUT /api/sales/:id/cancel
  const [concA, concB] = await Promise.all([
    requestJson(server, "PUT", `/api/sales/${splitSale.id}/cancel`),
    requestJson(server, "PUT", `/api/sales/${splitSale.id}/cancel`),
  ]);
  assert.equal(concA.status, 200);
  assert.equal(concB.status, 200);
  assert.equal(
    Number(concA.body.totalRestoredQty || 0) + Number(concB.body.totalRestoredQty || 0),
    3,
    "Concurrent cancel must restore exactly 3 total (+1 CH + 2 unreturned P)",
  );
  // Repeat cancel must be a no-op
  const repeatCancel = await requestJson(server, "PUT", `/api/sales/${splitSale.id}/cancel`);
  assert.equal(repeatCancel.status, 200);
  assert.equal(repeatCancel.body.alreadyCancelled, true);
  assert.equal(Number(repeatCancel.body.totalRestoredQty), 0);

  const afterStats = await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=ACR%20108");
  assert.equal(Number(afterStats.body.data[0].available_qty), 5, "Available must become 5 (2 + 3)");
  assert.equal(Number(afterStats.body.stats.totalSales), 20, "Sold must become 20 (23 - 3)");

  const finalSplitSale = (await db.query("SELECT * FROM sales WHERE id = $1", [splitSale.id])).rows[0];
  assert.equal(Number(finalSplitSale.ordered_qty), 5, "Original ordered_qty must remain 5");
  assert.equal(Number(finalSplitSale.delivered_qty), 0);
  assert.equal(Number(finalSplitSale.cancelled_qty), 5);
  assert.equal(finalSplitSale.status, "Cancelled");

  const finalChRows = (await db.query("SELECT id, challan_no, is_cancelled, restored_qty FROM challans WHERE sales_id = $1", [splitSale.id])).rows;
  assert.equal(Number(finalChRows.find((r) => r.id === chSplit1.id).restored_qty), 1);
  assert.equal(Number(finalChRows.find((r) => r.id === pSplit4Id).restored_qty), 2);

  // Tests #10, #11, #12: Return history intact + edit/delete blocked + destructive challan/order delete blocked
  const intactRet = (await db.query("SELECT * FROM sales_returns WHERE id = $1", [splitRetId])).rows[0];
  assert.equal(intactRet.challan_id, pSplit4Id);
  assert.equal(intactRet.sales_id, splitSale.id);
  assert.equal(intactRet.return_type, "sales_linked");
  assert.equal((await requestJson(server, "PUT", `/api/sales-returns/${splitRetId}`, { quantity: 1 })).status, 409);
  assert.equal((await requestJson(server, "DELETE", `/api/sales-returns/${splitRetId}`)).status, 409);
  assert.equal((await requestJson(server, "DELETE", `/api/challans/group/${pSplit4.challan_no}`)).status, 409);
  assert.equal((await requestJson(server, "DELETE", `/api/challans/${chSplit1.id}`)).status, 409);
  assert.equal((await requestJson(server, "DELETE", `/api/sales/${splitSale.id}`)).status, 409);

  // Verify E 500 scenarios: #1 single delivered order, #4 linked returns on multiple challans, #6 pending order, #7 partial delivered + recompute status
  // Case A (#1): Single delivered challan order of 10 -> cancel restores 10
  const oSingle = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Buyer A",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "E 500", batchNo: "0", quantity: 10, stockCategory: "Available" }],
  });
  const chSingle = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [oSingle.body[0].id])).rows[0];
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${chSingle.challan_no}/deliver`, { deliveryDate: todayStr })).status, 200);
  const cSingle = await requestJson(server, "PUT", `/api/sales/${oSingle.body[0].id}/cancel`);
  assert.equal(cSingle.status, 200);
  assert.equal(Number(cSingle.body.totalRestoredQty), 10);

  // Case B (#4): Multi-challan order (CH=4 with 1 return, P=6 with 2 returns) -> order cancel restores 3 + 4 = 7
  const oMultiRet = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Buyer B",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "E 500", batchNo: "0", quantity: 10, stockCategory: "Available" }],
  });
  const chMultiA = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [oMultiRet.body[0].id])).rows[0];
  const pMultiBId = "50000000-0000-4000-8000-000000000595";
  await db.query("UPDATE challans SET quantity = 4 WHERE id = $1", [chMultiA.id]);
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled)
     VALUES ($1, 'P-MULTI-595', $2, 'Buyer B', 'E 500', '0', 6, 'Delivered', $3, $4, FALSE)`,
    [pMultiBId, oMultiRet.body[0].id, prodMulti, batchMulti],
  );
  await requestJson(server, "PUT", `/api/challans/group/${chMultiA.challan_no}/deliver`, { deliveryDate: todayStr });
  await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Buyer B", product_name: "E 500", quantity: 1, batch_no: "0", receive_date: todayStr, return_type: "sales_linked", challan_id: chMultiA.id,
  });
  await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Buyer B", product_name: "E 500", quantity: 2, batch_no: "0", receive_date: todayStr, return_type: "sales_linked", challan_id: pMultiBId,
  });
  const cMultiRet = await requestJson(server, "PUT", `/api/sales/${oMultiRet.body[0].id}/cancel`);
  assert.equal(cMultiRet.status, 200);
  assert.equal(Number(cMultiRet.body.totalRestoredQty), 7);

  // Case C (#6): Pending order (via POST /api/sales unchallaned) -> cancel restores 12
  const oPend = await requestJson(server, "POST", "/api/sales", {
    customer: "Buyer C",
    product_name: "E 500",
    batch_no: "0",
    quantity: 12,
    category: "Regular",
    order_date: todayStr,
  });
  assert.equal(oPend.status, 200);
  const cPend = await requestJson(server, "PUT", `/api/sales/${oPend.body.id}/cancel`);
  assert.equal(cPend.status, 200);
  assert.equal(Number(cPend.body.totalRestoredQty), 12);

  // Case D (#7 + Requirement 5): Partially delivered split order -> individual cancel of one leaves Partial (not Delivered); then full order cancel clears rest
  const oPart = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Buyer D",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "E 500", batchNo: "0", quantity: 10, stockCategory: "Available" }],
  });
  const chPart4 = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [oPart.body[0].id])).rows[0];
  const chPart6Id = "50000000-0000-4000-8000-000000000596";
  await db.query("UPDATE challans SET quantity = 4 WHERE id = $1", [chPart4.id]);
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled)
     VALUES ($1, 'CH-PART-596', $2, 'Buyer D', 'E 500', '0', 6, 'Pending', $3, $4, FALSE)`,
    [chPart6Id, oPart.body[0].id, prodMulti, batchMulti],
  );
  await requestJson(server, "PUT", `/api/challans/group/${chPart4.challan_no}/deliver`, { deliveryDate: todayStr });
  // Cancel pending CH-PART-596 alone -> 4 Delivered + 6 Cancelled -> status MUST be 'Partial', NEVER 'Delivered'
  assert.equal((await requestJson(server, "PUT", "/api/challans/cancel/CH-PART-596")).status, 200);
  const sAfterHalf = (await db.query("SELECT status, delivered_qty, cancelled_qty, pending_qty FROM sales WHERE id = $1", [oPart.body[0].id])).rows[0];
  assert.equal(sAfterHalf.status, "Partial", "Partial delivery with partial cancellation must stay Partial, not Delivered");
  assert.equal(Number(sAfterHalf.delivered_qty), 4);
  assert.equal(Number(sAfterHalf.cancelled_qty), 6);
  // Now cancel remainder of order -> restores 4, status becomes 'Cancelled'
  const cPartOrder = await requestJson(server, "PUT", `/api/sales/${oPart.body[0].id}/cancel`);
  assert.equal(cPartOrder.status, 200);
  assert.equal(Number(cPartOrder.body.totalRestoredQty), 4);
  assert.equal(cPartOrder.body.sales[0].status, "Cancelled");

  // Case E (#12): Administrative Delete Sale Order still works for orders WITHOUT returns
  const oAdminDel = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Admin Del Buyer",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "E 500", batchNo: "0", quantity: 5, stockCategory: "Available" }],
  });
  assert.equal((await requestJson(server, "DELETE", `/api/sales/${oAdminDel.body[0].id}`)).status, 200);

  // Test #14: Verify Daily Export & Stock List reconcile cleanly with 0 discrepancy across BOTH batches (product_batch + product)
  const finalBatchLedger = await getDailyExportLedger({
    startDate: "2026-12-01",
    endDate: todayStr,
    viewMode: "product_batch",
  });
  const acrRow = finalBatchLedger.items.find((i) => i.batchId === batchAcr108);
  const e500Row = finalBatchLedger.items.find((i) => i.batchId === batchMulti);
  assert.equal(acrRow.closingStockAtEnd, 5);
  assert.equal(acrRow.currentAvailable, 5);
  assert.equal(acrRow.discrepancy, 0);
  // E 500 started 100; all orders cancelled + returned net to 100 (-10 + 1 + 2 + 7 = 0 net)
  assert.equal(e500Row.closingStockAtEnd, 100);
  assert.equal(e500Row.currentAvailable, 100);
  assert.equal(e500Row.discrepancy, 0);

  const finalProductLedger = await getDailyExportLedger({
    startDate: "2026-12-01",
    endDate: todayStr,
    viewMode: "product",
  });
  const acrProdRow = finalProductLedger.items.find((i) => i.productId === prodAcr108);
  assert.equal(acrProdRow.closingStockAtEnd, 5);
  assert.equal(acrProdRow.discrepancy, 0);
});

test("PG Independent Return Allocation & Order Cancellation (full, partial, CH/P, validation, concurrency, Stock List & Daily Export)", async () => {
  const todayStr = getIstDateString();
  const m4 = require("../migrations/milestone4_return_allocations");
  const m4Ver = await m4.verifyMilestone4Migration(db);
  assert.equal(m4Ver.tableExists, true);
  assert.equal(m4Ver.allColumnsPresent, true);
  assert.equal(m4Ver.allIndexesPresent, true);

  await db.query(`TRUNCATE TABLE stock_movements, batch_rename_history, challans, sales_returns, sales, purchases, holds, batches, products, clients RESTART IDENTITY CASCADE`);

  const prodMain = "10000000-0000-4000-8000-000000000601";
  const batchMain = "20000000-0000-4000-8000-000000000601";
  const batchOther = "20000000-0000-4000-8000-000000000602";
  const prodOther = "10000000-0000-4000-8000-000000000603";
  const batchProdOther = "20000000-0000-4000-8000-000000000603";

  await db.query(
    `INSERT INTO products (id, name, category, status) VALUES
      ($1, 'ACR 200', 'ACRIKA', 'Active'),
      ($2, 'E 900', 'ELITE LAM', 'Active')`,
    [prodMain, prodOther],
  );
  await db.query(
    `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status) VALUES
      ($1, $3, 'ACR 200', 'ACRIKA', 'B-1', 10, 10, '2026-12-01', 'Active'),
      ($2, $3, 'ACR 200', 'ACRIKA', 'B-2', 10, 10, '2026-12-01', 'Active'),
      ($4, $5, 'E 900', 'ELITE LAM', 'B-1', 10, 10, '2026-12-01', 'Active')`,
    [batchMain, batchOther, prodMain, batchProdOther, prodOther],
  );
  await db.query(
    `INSERT INTO stock_movements (movement_type, source_type, source_id, product_id, batch_id, stock_category, quantity, balance_before, balance_after, effective_date, notes) VALUES
      ('IN', 'batch_initial', $1::text, $4::uuid, $1::uuid, 'Available', 10, 0, 10, '2026-12-01', 'Opening ACR 200 B-1'),
      ('IN', 'batch_initial', $2::text, $4::uuid, $2::uuid, 'Available', 10, 0, 10, '2026-12-01', 'Opening ACR 200 B-2'),
      ('IN', 'batch_initial', $3::text, $5::uuid, $3::uuid, 'Available', 10, 0, 10, '2026-12-01', 'Opening E 900 B-1')`,
    [batchMain, batchOther, batchProdOther, prodMain, prodOther],
  );

  // Scenario A & B & Case D (#1, #2, #11, #12, #13, #14, #17, #20):
  // Initial 10 -> Deliver order 5 -> Indep return 3 -> Sold = 5, Avail = 8
  const o1 = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Cust One",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "ACR 200", batchNo: "B-1", quantity: 5, stockCategory: "Available" }],
  });
  const sale1 = o1.body[0];
  const ch1 = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [sale1.id])).rows[0];
  await requestJson(server, "PUT", `/api/challans/group/${ch1.challan_no}/deliver`, { deliveryDate: todayStr });

  const ret3Res = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Cust One",
    product_name: "ACR 200",
    quantity: 3,
    batch_no: "B-1",
    receive_date: todayStr,
    return_type: "independent",
  });
  assert.equal(ret3Res.status, 200);
  const ret3Id = ret3Res.body.id;

  // Before allocation: Sold = 5, Available = 8
  let bStats = await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=B-1");
  let rowB1 = bStats.body.data.find((d) => d.id === batchMain);
  assert.equal(Number(rowB1.available_qty), 8);
  assert.equal(Number(rowB1.independent_returned_qty), 3);
  assert.equal(10 + Number(rowB1.independent_returned_qty) - Number(rowB1.available_qty), 5);

  const movementsCountBeforeAlloc = Number((await db.query("SELECT COUNT(*)::int AS cnt FROM stock_movements")).rows[0].cnt);
  const ledgerBeforeAlloc = await getDailyExportLedger({ startDate: "2026-12-01", endDate: todayStr, viewMode: "product_batch" });
  const lRowBefore = ledgerBeforeAlloc.items.find((i) => i.batchId === batchMain);
  assert.equal(lRowBefore.closingStockAtEnd, 8);
  assert.equal(lRowBefore.discrepancy, 0);

  // Cancel Preview sees unconfirmed candidate independent return of 3, NOT automatically applied
  const prev1 = await requestJson(server, "GET", `/api/sales/${sale1.order_no}/cancel-preview`);
  assert.equal(prev1.status, 200);
  assert.equal(prev1.body.calculation.outstandingRestoreWithoutNewAlloc, 5);
  assert.equal(prev1.body.candidateIndependentReturns.length, 1);
  assert.equal(prev1.body.candidateIndependentReturns[0].remainingIndependentQty, 3);

  // Mismatch validations (#6, #7, #8, #9):
  const oOtherOrder = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Cust Two",
    orderDate: todayStr,
    category: "Regular",
    items: [
      { productName: "E 900", batchNo: "B-1", quantity: 4, stockCategory: "Available" },
      { productName: "ACR 200", batchNo: "B-2", quantity: 4, stockCategory: "Available" },
    ],
  });
  const sOtherProd = oOtherOrder.body.find((s) => s.product === "E 900");
  const sOtherBatch = oOtherOrder.body.find((s) => s.product === "ACR 200");
  const chOtherProd = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [sOtherProd.id])).rows[0];
  const chOtherBatch = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [sOtherBatch.id])).rows[0];

  // #6 Reject mismatched product
  assert.equal(
    (await requestJson(server, "POST", `/api/sales-returns/${ret3Id}/allocate`, {
      challanId: chOtherProd.id,
      allocatedQty: 2,
    })).status,
    400,
  );
  // #7 Reject mismatched batch
  assert.equal(
    (await requestJson(server, "POST", `/api/sales-returns/${ret3Id}/allocate`, {
      challanId: chOtherBatch.id,
      allocatedQty: 2,
    })).status,
    400,
  );
  // #8 Reject mismatched orderNo when challan belongs to another order
  assert.equal(
    (await requestJson(server, "POST", `/api/sales-returns/${ret3Id}/allocate`, {
      orderNo: oOtherOrder.body[0].order_no,
      challanId: ch1.id,
      allocatedQty: 2,
    })).status,
    400,
  );
  // #9 Reject allocation beyond remaining return quantity
  assert.equal(
    (await requestJson(server, "POST", `/api/sales-returns/${ret3Id}/allocate`, {
      orderNo: sale1.order_no,
      challanId: ch1.id,
      allocatedQty: 4,
    })).status,
    409,
  );

  // Clean up oOtherOrder via cancel BEFORE continuing (ensures genuine independent ret on B-1 does not affect oOtherOrder!)
  assert.equal((await requestJson(server, "PUT", `/api/sales/${oOtherOrder.body[0].id}/cancel`)).status, 200);
  const movementsBeforeAllocCall = Number((await db.query("SELECT COUNT(*)::int AS cnt FROM stock_movements")).rows[0].cnt);

  // #2 & #4 & #18: Concurrent allocation attempt with full qty 3 -> exactly one allocates 3, other rejects 409!
  const [allocA, allocB] = await Promise.all([
    requestJson(server, "POST", `/api/sales-returns/${ret3Id}/allocate`, {
      orderNo: sale1.order_no,
      challanId: ch1.id,
      allocatedQty: 3,
      idempotencyKey: "alloc-key-A",
    }),
    requestJson(server, "POST", `/api/sales-returns/${ret3Id}/allocate`, {
      orderNo: sale1.order_no,
      challanId: ch1.id,
      allocatedQty: 3,
      idempotencyKey: "alloc-key-B",
    }),
  ]);
  const statuses = [allocA.status, allocB.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409], "Concurrent full allocation must allow exactly one 200 and reject duplicate with 409");

  // #10 Idempotency key replay returns 200 alreadyAllocated without modifying allocation count, and duplicate without key rejects 409
  const replayRes = await requestJson(server, "POST", `/api/sales-returns/${ret3Id}/allocate`, {
    orderNo: sale1.order_no,
    challanId: ch1.id,
    allocatedQty: 3,
    idempotencyKey: "alloc-key-A",
  });
  assert.equal(replayRes.status, 200);
  assert.equal(replayRes.body.alreadyAllocated, true);
  assert.equal(
    (await requestJson(server, "POST", `/api/sales-returns/${ret3Id}/allocate`, {
      orderNo: sale1.order_no,
      challanId: ch1.id,
      allocatedQty: 1,
    })).status,
    409,
  );

  // #11 Zero new stock movements during allocation; Available stays 8
  const movementsCountAfterAlloc = Number((await db.query("SELECT COUNT(*)::int AS cnt FROM stock_movements")).rows[0].cnt);
  assert.equal(movementsCountAfterAlloc, movementsBeforeAllocCall, "Allocation must create ZERO stock movements");

  // #12 Stock List Sold = 2 (5 - 3), Available = 8 after full allocation!
  bStats = await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=B-1");
  rowB1 = bStats.body.data.find((d) => d.id === batchMain);
  assert.equal(Number(rowB1.available_qty), 8);
  assert.equal(Number(rowB1.independent_returned_qty), 0);
  assert.equal(10 + Number(rowB1.independent_returned_qty) - Number(rowB1.available_qty), 2);

  // #13 Daily Export still 8 with zero discrepancy and zero duplicate return movement
  const ledgerAfterAlloc = await getDailyExportLedger({ startDate: "2026-12-01", endDate: todayStr, viewMode: "product_batch" });
  const lRowAfterAlloc = ledgerAfterAlloc.items.find((i) => i.batchId === batchMain);
  assert.equal(lRowAfterAlloc.closingStockAtEnd, 8);
  assert.equal(lRowAfterAlloc.discrepancy, 0);

  // #21 Existing sales_linked return cap respects already-allocated qty (5 - 3 = 2 max returnable)
  const exceedLinked = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Cust One",
    product_name: "ACR 200",
    quantity: 3,
    batch_no: "B-1",
    receive_date: todayStr,
    return_type: "sales_linked",
    challan_id: ch1.id,
  });
  assert.equal(exceedLinked.status, 409);

  // #17 Edit/delete safeguards while allocated
  assert.equal((await requestJson(server, "PUT", `/api/sales-returns/${ret3Id}`, { quantity: 2 })).status, 409);
  assert.equal((await requestJson(server, "PUT", `/api/sales-returns/${ret3Id}`, { return_type: "sales_linked", challan_id: ch1.id, quantity: 3 })).status, 409);
  assert.equal((await requestJson(server, "DELETE", `/api/sales-returns/${ret3Id}`)).status, 409);

  // #14 & #20 Cancel order after independent return allocation -> restores ONLY +2 -> Sold = 0, Available = 10!
  const cancelRes1 = await requestJson(server, "PUT", `/api/sales/${sale1.id}/cancel`);
  assert.equal(cancelRes1.status, 200);
  assert.equal(Number(cancelRes1.body.totalRestoredQty), 2);
  const cancelRepeat = await requestJson(server, "PUT", `/api/sales/${sale1.id}/cancel`);
  assert.equal(cancelRepeat.status, 200);
  assert.equal(cancelRepeat.body.alreadyCancelled, true);

  bStats = await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=B-1");
  rowB1 = bStats.body.data.find((d) => d.id === batchMain);
  assert.equal(Number(rowB1.available_qty), 10);
  assert.equal(Number(rowB1.independent_returned_qty), 0);
  assert.equal(Math.max(0, 10 + Number(rowB1.independent_returned_qty) - Number(rowB1.available_qty)), 0);

  // Post-cancel return edit/delete safeguards (even qty increase blocked once allocated challan is cancelled!)
  assert.equal((await requestJson(server, "PUT", `/api/sales-returns/${ret3Id}`, { quantity: 4 })).status, 409);
  assert.equal((await requestJson(server, "DELETE", `/api/sales-returns/${ret3Id}`)).status, 409);

  // Case C & #3 & #5 & #15 & #16 & #19 & #22:
  // Split order on B-1 (qty 7 across CH=2 with linked 1 + P=5 with partial alloc 3 out of 5 indep return, leaving 2 genuine indep):
  // Stock currently 10 on B-1.
  // 1) Create split order 7 -> reduce stock to 3; split CH=2, P=5
  const oSplit2 = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Cust Split",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "ACR 200", batchNo: "B-1", quantity: 7, stockCategory: "Available" }],
  });
  const chS2 = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [oSplit2.body[0].id])).rows[0];
  const pS5Id = "50000000-0000-4000-8000-000000000695";
  await db.query("UPDATE challans SET quantity = 2 WHERE id = $1", [chS2.id]);
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled)
     VALUES ($1, 'P-SPLIT-695', $2, 'Cust Split', 'ACR 200', 'B-1', 5, 'Confirmed', $3, $4, FALSE)`,
    [pS5Id, oSplit2.body[0].id, prodMain, batchMain],
  );
  await requestJson(server, "PUT", `/api/challans/group/${chS2.challan_no}/deliver`, { deliveryDate: todayStr });
  await requestJson(server, "PUT", "/api/challans/group/P-SPLIT-695/deliver", { deliveryDate: todayStr });

  // Sales-linked return 1 on CH -> avail 3 -> 4
  assert.equal(
    (await requestJson(server, "POST", "/api/sales-returns", {
      client_name: "Cust Split", product_name: "ACR 200", quantity: 1, batch_no: "B-1", receive_date: todayStr, return_type: "sales_linked", challan_id: chS2.id,
    })).status,
    200,
  );
  // Independent return 5 -> avail 4 -> 9 (Sold should stay 6 = 7 - 1 linked!)
  const ret5IndRes = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Cust Split", product_name: "ACR 200", quantity: 5, batch_no: "B-1", receive_date: todayStr, return_type: "independent",
  });
  const ret5Id = ret5IndRes.body.id;

  // Genuine untouched independent return of 2 (#22: must NOT be allocated or deducted during cancel)
  const genuineIndRes = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Genuine Indep", product_name: "ACR 200", quantity: 2, batch_no: "B-1", receive_date: todayStr, return_type: "independent",
  });
  assert.equal(genuineIndRes.status, 200);
  // Avail now 9 + 2 = 11. Sold = 10 + 7 (unalloc indep) - 11 = 6.
  bStats = await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=B-1");
  rowB1 = bStats.body.data.find((d) => d.id === batchMain);
  assert.equal(Number(rowB1.available_qty), 11);
  assert.equal(Number(rowB1.independent_returned_qty), 7);
  assert.equal(10 + Number(rowB1.independent_returned_qty) - Number(rowB1.available_qty), 6);

  // #19 Concurrent cancellation WITH partial inline allocation (allocate 3 of ret5Id to P-SPLIT-695, leave 2 independent + leave genuineIndRes untouched):
  // Expected restoration = (2 - 1) [CH] + (5 - 3) [P] = 1 + 2 = +3!
  const [cSplitA, cSplitB] = await Promise.all([
    requestJson(server, "PUT", `/api/sales/${oSplit2.body[0].id}/cancel`, {
      allocations: [{ salesReturnId: ret5Id, challanId: pS5Id, allocatedQty: 3, idempotencyKey: "conc-inline-3" }],
    }),
    requestJson(server, "PUT", `/api/sales/${oSplit2.body[0].id}/cancel`, {
      allocations: [{ salesReturnId: ret5Id, challanId: pS5Id, allocatedQty: 3, idempotencyKey: "conc-inline-3" }],
    }),
  ]);
  assert.equal(cSplitA.status, 200);
  assert.equal(cSplitB.status, 200);
  assert.equal(
    Number(cSplitA.body.totalRestoredQty || 0) + Number(cSplitB.body.totalRestoredQty || 0),
    3,
    "Concurrent cancel with inline partial allocation must restore exactly 3 (1 CH + 2 P)",
  );

  // Final check: Available = 11 + 3 = 14 (10 initial + 2 unalloc ret5 + 2 genuine indep), Sold = 10 + 4 - 14 = 0!
  bStats = await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=B-1");
  rowB1 = bStats.body.data.find((d) => d.id === batchMain);
  assert.equal(Number(rowB1.available_qty), 14);
  assert.equal(Number(rowB1.independent_returned_qty), 4);
  assert.equal(Math.max(0, 10 + Number(rowB1.independent_returned_qty) - Number(rowB1.available_qty)), 0);

  // Verify GET /api/sales-returns exposes allocated_qty=3 and remaining_independent_qty=2 on ret5Id
  const srListRes = await requestJson(server, "GET", "/api/sales-returns");
  const ret5Row = srListRes.body.find((r) => r.id === ret5Id);
  assert.equal(Number(ret5Row.allocated_qty), 3);
  assert.equal(Number(ret5Row.remaining_independent_qty), 2);
  assert.equal(ret5Row.allocations[0].challanNo, "P-SPLIT-695");

  // Reconcile and Daily Export match 14 with zero discrepancy!
  await reconcileAllProductStocks("ACR 200");
  assert.equal(
    Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchMain])).rows[0].available_qty),
    14,
  );
  const finalLedger = await getDailyExportLedger({ startDate: "2026-12-01", endDate: todayStr, viewMode: "product_batch" });
  const finalB1 = finalLedger.items.find((i) => i.batchId === batchMain);
  assert.equal(finalB1.closingStockAtEnd, 14);
  assert.equal(finalB1.discrepancy, 0);
});

test("POST /api/challans & generate-pending enforce remaining unhandled qty, duplicate P- guard, cancelled guard, and concurrency (Cases 1-7)", async () => {
  const prodId = "10000000-0000-4000-8000-000000000777";
  const batchId = "20000000-0000-4000-8000-000000000777";
  const todayStr = getIstDateString();

  await db.query(
    "INSERT INTO products (id, name, category, status) VALUES ($1, 'R31/1000', 'Regular', 'Active')",
    [prodId],
  );
  await db.query(
    "INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status) VALUES ($1, $2, 'R31/1000', 'Regular', '0', 100, 100, '2026-12-01', 'Active')",
    [batchId, prodId],
  );
  await db.query(
    `INSERT INTO stock_movements (movement_type, source_type, source_id, product_id, batch_id, stock_category, quantity, balance_before, balance_after, effective_date, notes)
     VALUES ('IN', 'batch_initial', $1::text, $2::uuid, $1::uuid, 'Available', 100, 0, 100, '2026-12-01', 'Opening R31/1000 0')`,
    [batchId, prodId],
  );

  // Case 1: Ordered 30, Delivered 24 (CH-0199), Cancelled 6 (P-0199 Cancelled), pending_qty 0
  const sale1Id = "30000000-0000-4000-8000-000000000701";
  const ch1Id = "40000000-0000-4000-8000-000000000701";
  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, cancelled_qty, status, order_date, product_id, batch_id, batch_no)
     VALUES ($1, 'ORD-CASE-1', 'Taruan', 'R31/1000', 'Regular', 30, 24, 0, 6, 'Partial', $2, $3, $4, '0')`,
    [sale1Id, todayStr, prodId, batchId],
  );
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled)
     VALUES ($1, 'CH-701', $2, 'Taruan', 'R31/1000', '0', 24, 'Delivered', $3, $4, FALSE),
            ('40000000-0000-4000-8000-000000000702', 'P-701', $2, 'Taruan', 'R31/1000', '0', 6, 'Cancelled', $3, $4, TRUE)`,
    [ch1Id, sale1Id, prodId, batchId],
  );

  const movCountBefore = Number(
    (await db.query("SELECT COUNT(*) FROM stock_movements")).rows[0].count,
  );

  // Direct API request for 6 or 1 is rejected with 409, zero rows created
  const c1a = await requestJson(server, "POST", "/api/challans", { sales_id: sale1Id, quantity: 6, batch_no: "0" });
  const c1b = await requestJson(server, "POST", "/api/challans", { sales_id: sale1Id, quantity: 1, batch_no: "0", status: "Confirmed" });
  assert.equal(c1a.status, 409);
  assert.equal(c1b.status, 409);
  assert.equal(
    Number((await db.query("SELECT COUNT(*) FROM challans WHERE sales_id = $1", [sale1Id])).rows[0].count),
    2,
  );

  // Invalid quantities rejected with 400
  assert.equal((await requestJson(server, "POST", "/api/challans", { sales_id: sale1Id, quantity: 0 })).status, 400);
  assert.equal((await requestJson(server, "POST", "/api/challans", { sales_id: sale1Id, quantity: -2 })).status, 400);
  assert.equal((await requestJson(server, "POST", "/api/challans", { sales_id: sale1Id, quantity: 1.5 })).status, 400);

  // Case 2: Ordered 30, Delivered 24, Pending 6 -> creating P- for 6 succeeds, and duplicate P- fails (Case 5)
  const sale2Id = "30000000-0000-4000-8000-000000000702";
  const ch2Id = "40000000-0000-4000-8000-000000000703";
  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, cancelled_qty, status, order_date, product_id, batch_id, batch_no)
     VALUES ($1, 'ORD-CASE-2', 'Taruan', 'R31/1000', 'Regular', 30, 24, 6, 0, 'Partial', $2, $3, $4, '0')`,
    [sale2Id, todayStr, prodId, batchId],
  );
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled)
     VALUES ($1, 'CH-702', $2, 'Taruan', 'R31/1000', '0', 24, 'Delivered', $3, $4, FALSE)`,
    [ch2Id, sale2Id, prodId, batchId],
  );

  const c2ok = await requestJson(server, "POST", "/api/challans", { sales_id: sale2Id, quantity: 6, batch_no: "0", status: "Pending" });
  assert.equal(c2ok.status, 200);
  assert.equal(Number(c2ok.body.quantity), 6);
  assert.ok(String(c2ok.body.challan_no).startsWith("P-"));

  // Case 5: Second Pending P- challan must be rejected
  const c5dup = await requestJson(server, "POST", "/api/challans", { sales_id: sale2Id, quantity: 6, batch_no: "0", status: "Pending" });
  assert.equal(c5dup.status, 409);

  // Case 3: Ordered 30, Delivered 24, Cancelled 3 -> remaining = 3 -> 4 rejected, 3 allowed, then 1 rejected
  const sale3Id = "30000000-0000-4000-8000-000000000703";
  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, cancelled_qty, status, order_date, product_id, batch_id, batch_no)
     VALUES ($1, 'ORD-CASE-3', 'Taruan', 'R31/1000', 'Regular', 30, 24, 3, 3, 'Partial', $2, $3, $4, '0')`,
    [sale3Id, todayStr, prodId, batchId],
  );
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled)
     VALUES ('40000000-0000-4000-8000-000000000704', 'CH-703', $1, 'Taruan', 'R31/1000', '0', 24, 'Delivered', $2, $3, FALSE),
            ('40000000-0000-4000-8000-000000000705', 'P-703', $1, 'Taruan', 'R31/1000', '0', 3, 'Cancelled', $2, $3, TRUE)`,
    [sale3Id, prodId, batchId],
  );

  assert.equal((await requestJson(server, "POST", "/api/challans", { sales_id: sale3Id, quantity: 4, batch_no: "0" })).status, 409);
  const c3ok = await requestJson(server, "POST", "/api/challans", { sales_id: sale3Id, quantity: 3, batch_no: "0" });
  assert.equal(c3ok.status, 200);
  assert.equal((await requestJson(server, "POST", "/api/challans", { sales_id: sale3Id, quantity: 1, batch_no: "0", status: "Confirmed" })).status, 409);

  // Case 4: Fully cancelled sale -> rejected
  const sale4Id = "30000000-0000-4000-8000-000000000704";
  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, cancelled_qty, status, order_date, product_id, batch_id, batch_no)
     VALUES ($1, 'ORD-CASE-4', 'Taruan', 'R31/1000', 'Regular', 30, 0, 0, 30, 'Cancelled', $2, $3, $4, '0')`,
    [sale4Id, todayStr, prodId, batchId],
  );
  assert.equal((await requestJson(server, "POST", "/api/challans", { sales_id: sale4Id, quantity: 5, batch_no: "0" })).status, 409);

  // Case 6: Concurrent requests against remaining 6 -> collectively cannot exceed 6
  const sale6Id = "30000000-0000-4000-8000-000000000706";
  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, cancelled_qty, status, order_date, product_id, batch_id, batch_no)
     VALUES ($1, 'ORD-CASE-6', 'Taruan', 'R31/1000', 'Regular', 30, 24, 6, 0, 'Partial', $2, $3, $4, '0')`,
    [sale6Id, todayStr, prodId, batchId],
  );
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled)
     VALUES ('40000000-0000-4000-8000-000000000706', 'CH-706', $1, 'Taruan', 'R31/1000', '0', 24, 'Delivered', $2, $3, FALSE)`,
    [sale6Id, prodId, batchId],
  );

  const [concA, concB] = await Promise.all([
    requestJson(server, "POST", "/api/challans", { sales_id: sale6Id, quantity: 4, batch_no: "0", status: "Confirmed" }),
    requestJson(server, "POST", "/api/challans", { sales_id: sale6Id, quantity: 4, batch_no: "0", status: "Confirmed" }),
  ]);
  const concStatuses = [concA.status, concB.status].sort((a, b) => a - b);
  assert.deepEqual(concStatuses, [200, 409]);

  // Also test generate-pending refuses Case 1 even if pending_qty were stale > 0
  await db.query("UPDATE sales SET pending_qty = 6 WHERE id = $1", [sale1Id]);
  assert.equal((await requestJson(server, "POST", "/api/challans/group/generate-pending", { orderNo: "ORD-CASE-1", salesIds: [sale1Id] })).status, 409);

  // Case 7: Existing Delivered CH unchanged, ordered_qty untouched, zero stock_movements created by Generate
  const ch1Row = (await db.query("SELECT quantity, status FROM challans WHERE id = $1", [ch1Id])).rows[0];
  assert.equal(Number(ch1Row.quantity), 24);
  assert.equal(ch1Row.status, "Delivered");
  const ch2Row = (await db.query("SELECT quantity, status FROM challans WHERE id = $1", [ch2Id])).rows[0];
  assert.equal(Number(ch2Row.quantity), 24);
  assert.equal(ch2Row.status, "Delivered");
  const sale2Row = (await db.query("SELECT ordered_qty, delivered_qty, cancelled_qty FROM sales WHERE id = $1", [sale2Id])).rows[0];
  assert.equal(Number(sale2Row.ordered_qty), 30);
  assert.equal(Number(sale2Row.delivered_qty), 24);
  assert.equal(Number(sale2Row.cancelled_qty), 0);
  assert.equal(
    Number((await db.query("SELECT COUNT(*) FROM stock_movements")).rows[0].count),
    movCountBefore,
    "Generate challan must never create stock movements",
  );
});

test("PG Complete Lifecycle Matrix (A1-A10, B1-B7, C2-C5, D4-D8, F2, F6 & Reference Examples 1-3)", async () => {
  const prodId = "10000000-0000-4000-8000-000000000881";
  const batchId = "20000000-0000-4000-8000-000000000881";
  const prodEx1 = "10000000-0000-4000-8000-000000000882";
  const batchEx1 = "20000000-0000-4000-8000-000000000882";
  const prodEx2 = "10000000-0000-4000-8000-000000000883";
  const batchEx2 = "20000000-0000-4000-8000-000000000883";
  const todayStr = getIstDateString();

  await db.query(
    `INSERT INTO products (id, name, category, status) VALUES
      ($1, 'P-EX3', 'Regular', 'Active'),
      ($2, 'P-EX1', 'Regular', 'Active'),
      ($3, 'P-EX2', 'Regular', 'Active')`,
    [prodId, prodEx1, prodEx2],
  );
  await db.query(
    `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status) VALUES
      ($1, $4, 'P-EX3', 'Regular', '0', 24, 24, '2026-12-01', 'Active'),
      ($2, $5, 'P-EX1', 'Regular', '0', 10, 10, '2026-12-01', 'Active'),
      ($3, $6, 'P-EX2', 'Regular', '0', 10, 10, '2026-12-01', 'Active')`,
    [batchId, batchEx1, batchEx2, prodId, prodEx1, prodEx2],
  );
  await db.query(
    `INSERT INTO stock_movements (movement_type, source_type, source_id, product_id, batch_id, stock_category, quantity, balance_before, balance_after, effective_date, notes) VALUES
      ('IN', 'batch_initial', $1::text, $4::uuid, $1::uuid, 'Available', 24, 0, 24, '2026-12-01', 'Opening EX3'),
      ('IN', 'batch_initial', $2::text, $5::uuid, $2::uuid, 'Available', 10, 0, 10, '2026-12-01', 'Opening EX1'),
      ('IN', 'batch_initial', $3::text, $6::uuid, $3::uuid, 'Available', 10, 0, 10, '2026-12-01', 'Opening EX2')`,
    [batchId, batchEx1, batchEx2, prodId, prodEx1, prodEx2],
  );

  const calcSold = (b) =>
    Math.max(
      0,
      Number(b.quantity || 0) +
        Number(b.independent_returned_qty || 0) -
        Number(b.available_qty || 0) -
        Number(b.display_qty || 0) -
        Number(b.damage_qty || 0) -
        Number(b.hold_qty || 0),
    );

  // Reference Example 1: Initial 10 -> Sale 5 -> Indep return 3 -> Sold=5, Available=8
  const ex1SaleRes = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Cust Ex1",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "P-EX1", batchNo: "0", quantity: 5, stockCategory: "Available" }],
  });
  assert.equal(ex1SaleRes.status, 200);
  const ex1Ch = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [ex1SaleRes.body[0].id])).rows[0];
  await requestJson(server, "PUT", `/api/challans/group/${ex1Ch.challan_no}/deliver`, { deliveryDate: todayStr });
  assert.equal(
    (await requestJson(server, "POST", "/api/sales-returns", {
      client_name: "Cust Ex1", product_name: "P-EX1", quantity: 3, batch_no: "0", receive_date: todayStr, return_type: "independent",
    })).status,
    200,
  );
  let ex1Stats = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=P-EX1")).body.data.find((d) => d.id === batchEx1);
  assert.equal(Number(ex1Stats.available_qty), 8);
  assert.equal(calcSold(ex1Stats), 5);

  // Reference Example 2 & D4, D5, D7, D8, F2, F6:
  // Initial 10 -> Sale 5 (plus unrelated Sale 2 on SAME product/batch -> F6!) -> Indep returns -> Allocate 3 -> Cancel -> +2 restore, 2 indep stays
  const unrelatedSaleRes = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Unrelated Cust",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "P-EX2", batchNo: "0", quantity: 2, stockCategory: "Available" }],
  });
  const ex2SaleRes = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Cust Ex2",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "P-EX2", batchNo: "0", quantity: 5, stockCategory: "Available" }],
  });
  const ex2SaleId = ex2SaleRes.body[0].id;
  const ex2Ch = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [ex2SaleId])).rows[0];
  await requestJson(server, "PUT", `/api/challans/group/${ex2Ch.challan_no}/deliver`, { deliveryDate: todayStr });

  // D4: Two independent returns on same product & batch
  const retA = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Cust Ex2", product_name: "P-EX2", quantity: 5, batch_no: "0", receive_date: todayStr, return_type: "independent",
  });
  const retB = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Other Indep", product_name: "P-EX2", quantity: 2, batch_no: "0", receive_date: todayStr, return_type: "independent",
  });
  assert.equal(retA.status, 200);
  assert.equal(retB.status, 200);

  // D7: Over-allocation (> 5) rejected
  assert.equal(
    (await requestJson(server, "POST", `/api/sales-returns/${retA.body.id}/allocate`, {
      salesId: ex2SaleId, orderNo: ex2SaleRes.body[0].order_no, challanId: ex2Ch.id, allocatedQty: 6, idempotencyKey: "over-alloc-6",
    })).status,
    409,
  );

  // D8: Allocate 3 with idempotencyKey -> replay returns alreadyAllocated; different key same return+challan -> 409
  const alloc3 = await requestJson(server, "POST", `/api/sales-returns/${retA.body.id}/allocate`, {
    salesId: ex2SaleId, orderNo: ex2SaleRes.body[0].order_no, challanId: ex2Ch.id, allocatedQty: 3, idempotencyKey: "alloc-ex2-3",
  });
  assert.equal(alloc3.status, 200);
  const alloc3Replay = await requestJson(server, "POST", `/api/sales-returns/${retA.body.id}/allocate`, {
    salesId: ex2SaleId, orderNo: ex2SaleRes.body[0].order_no, challanId: ex2Ch.id, allocatedQty: 3, idempotencyKey: "alloc-ex2-3",
  });
  assert.equal(alloc3Replay.status, 200);
  assert.equal(alloc3Replay.body.alreadyAllocated, true);
  assert.equal(
    (await requestJson(server, "POST", `/api/sales-returns/${retA.body.id}/allocate`, {
      salesId: ex2SaleId, orderNo: ex2SaleRes.body[0].order_no, challanId: ex2Ch.id, allocatedQty: 1, idempotencyKey: "alloc-ex2-dup",
    })).status,
    409,
  );

  // F2: Cannot delete sales order that has allocated return
  assert.equal((await requestJson(server, "DELETE", `/api/sales/${ex2SaleId}`)).status, 409);

  // Cancel order -> restores ONLY +2; retA remaining independent = 2, retB = 2 (total indep 4), unrelatedSale(2) intact -> Available = 10 + 4 - 2 = 12, Sold = 2
  const cancelEx2 = await requestJson(server, "PUT", `/api/sales/${ex2SaleId}/cancel`);
  assert.equal(cancelEx2.status, 200);
  assert.equal(Number(cancelEx2.body.totalRestoredQty), 2);
  // Assert exact Example 2 when ignoring unrelated sale: 3 (10 init - 5 sale - 2 unrel + 5 retA + 2 cancel = 10; plus 2 retB = 12 -> Sold = 2 from unrelatedSale, net on ex2 = 0!)
  const ex2Stats = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=P-EX2")).body.data.find((d) => d.id === batchEx2);
  assert.equal(Number(ex2Stats.available_qty), 12);
  assert.equal(calcSold(ex2Stats), 2);

  // F6: Unrelated sale on same product & batch remained completely untouched
  const unrelRow = (await db.query("SELECT ordered_qty, pending_qty, status FROM sales WHERE id = $1", [unrelatedSaleRes.body[0].id])).rows[0];
  assert.equal(Number(unrelRow.ordered_qty), 2);
  assert.equal(Number(unrelRow.pending_qty), 2);
  assert.equal(unrelRow.status, "Pending");

  // Delete unrelated sale first, then verify Example 2 pure numbers (Sold=0, Available=10 + 2 rem indep + 2 retB = 14)
  await requestJson(server, "DELETE", `/api/sales/${unrelatedSaleRes.body[0].id}`);
  const ex2PureStats = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=P-EX2")).body.data.find((d) => d.id === batchEx2);
  assert.equal(calcSold(ex2PureStats), 0);

  // Reference Example 3 + B1 + B2 + B6 + B7 + A1 + A7 + A8 + A9 + A10 + B3 + B5 + C2 + C3 + C4 + C5:
  // Initial 24, Order 30 -> CH-24, P-6
  const ex3Order = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Taruan",
    orderDate: todayStr,
    category: "Regular",
    items: [{ productName: "P-EX3", batchNo: "0", quantity: 30, stockCategory: "Available" }],
  });
  assert.equal(ex3Order.status, 200);
  const ex3SaleId = ex3Order.body[0].id;
  const ex3OrderNo = ex3Order.body[0].order_no;
  const ex3Challans = (await db.query("SELECT * FROM challans WHERE sales_id = $1 ORDER BY challan_no", [ex3SaleId])).rows;
  const ch24 = ex3Challans.find((c) => c.challan_no.startsWith("CH-"));
  const p6 = ex3Challans.find((c) => c.challan_no.startsWith("P-"));
  assert.equal(Number(ch24.quantity), 24);
  assert.equal(Number(p6.quantity), 6);

  // B5: Deliver CH 24 while P 6 stays pending
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${ch24.challan_no}/deliver`, { deliveryDate: todayStr })).status, 200);
  // B7: Repeated delivery rejected (409), no duplicate change
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${ch24.challan_no}/deliver`, { deliveryDate: todayStr })).status, 409);
  assert.equal((await requestJson(server, "PUT", `/api/challans/deliver/${ch24.id}`)).status, 409);

  // B2: Cancel P 6 -> restores +6, final delivered 24, cancelled 6, pending 0 -> Sold = 24, Available = 0
  assert.equal((await requestJson(server, "PUT", `/api/pending-orders/group/${p6.challan_no}/cancel`)).status, 200);
  const ex3SaleAfterCancel = (await db.query("SELECT ordered_qty, delivered_qty, pending_qty, cancelled_qty, status FROM sales WHERE id = $1", [ex3SaleId])).rows[0];
  assert.equal(Number(ex3SaleAfterCancel.ordered_qty), 30);
  assert.equal(Number(ex3SaleAfterCancel.delivered_qty), 24);
  assert.equal(Number(ex3SaleAfterCancel.pending_qty), 0);
  assert.equal(Number(ex3SaleAfterCancel.cancelled_qty), 6);
  assert.equal(ex3SaleAfterCancel.status, "Partial");

  // B6: Attempting delivery or confirm of cancelled P fails (409) with zero movement/delivered change
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${p6.challan_no}/deliver`)).status, 409);
  assert.equal((await requestJson(server, "PUT", `/api/challans/deliver/${p6.id}`)).status, 409);
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${p6.challan_no}/confirm`)).status, 409);

  // A9: Even with mismatched flags ({is_cancelled: false, status: 'Cancelled'} or {is_cancelled: true, status: 'Pending'}), deliver fails with 409
  const badFlagId1 = "40000000-0000-4000-8000-000000000891";
  const badFlagId2 = "40000000-0000-4000-8000-000000000892";
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled) VALUES
      ($1, 'P-FLAG-1', $3, 'Taruan', 'P-EX3', '0', 1, 'Pending', $4, $5, TRUE),
      ($2, 'P-FLAG-2', $3, 'Taruan', 'P-EX3', '0', 1, 'Cancelled', $4, $5, FALSE)`,
    [badFlagId1, badFlagId2, ex3SaleId, prodId, batchId],
  );
  assert.equal((await requestJson(server, "PUT", `/api/challans/deliver/${badFlagId1}`)).status, 409);
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/P-FLAG-2/deliver`)).status, 409);
  await db.query("DELETE FROM challans WHERE id = ANY($1::uuid[])", [[badFlagId1, badFlagId2]]);

  // Check Example 3 Stock List + net movement (-30 sale + 6 pending cancel = -24 net; Sold=24, Available=0)
  const ex3BatchStats = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=P-EX3")).body.data.find((d) => d.id === batchId);
  assert.equal(Number(ex3BatchStats.quantity), 24);
  assert.equal(Number(ex3BatchStats.available_qty), 0);
  assert.equal(calcSold(ex3BatchStats), 24);
  const ex3Movs = (
    await db.query(
      "SELECT movement_type, source_type, quantity::int AS qty, balance_after::int AS bal FROM stock_movements WHERE batch_id = $1 ORDER BY created_at ASC, id ASC",
      [batchId],
    )
  ).rows;
  assert.equal(
    ex3Movs.reduce((s, r) => s + (r.movement_type === "OUT" ? -r.qty : r.qty), 0),
    0,
  ); // +24 initial - 30 sale + 6 cancel = 0 available!
  assert.equal(ex3Movs[ex3Movs.length - 1].bal, 0);

  // C3: Edit after pending challan cancellation (keeping 30) -> cancelled 6 stays cancelled, pending_qty remains 0, never revives pending
  const c3Edit = await requestJson(server, "PUT", `/api/orders/group/${ex3OrderNo}`, {
    customer: "Taruan",
    date: todayStr,
    originalSalesIds: [ex3SaleId],
    removedSalesIds: [],
    items: [{ salesId: ex3SaleId, productName: "P-EX3", batchNo: "0", quantity: 30, stockCategory: "Available", notes: "C3 note" }],
  });
  assert.equal(c3Edit.status, 200);
  const afterC3 = (await db.query("SELECT ordered_qty, delivered_qty, pending_qty, cancelled_qty, status FROM sales WHERE id = $1", [ex3SaleId])).rows[0];
  assert.equal(Number(afterC3.ordered_qty), 30);
  assert.equal(Number(afterC3.delivered_qty), 24);
  assert.equal(Number(afterC3.pending_qty), 0);
  assert.equal(Number(afterC3.cancelled_qty), 6);

  // C4: Reduce below delivered (20 < 24) -> rejected 400
  assert.equal(
    (await requestJson(server, "PUT", `/api/orders/group/${ex3OrderNo}`, {
      customer: "Taruan",
      date: todayStr,
      originalSalesIds: [ex3SaleId],
      removedSalesIds: [],
      items: [{ salesId: ex3SaleId, productName: "P-EX3", batchNo: "0", quantity: 20, stockCategory: "Available" }],
    })).status,
    400,
  );

  // C5 + B3: Increase ordered qty 30 -> 36: only +6 becomes pending, cancelled 6 untouched, CH 24 untouched!
  // Then create split Confirmed CH (2) + Confirmed CH (2) + Pending P (2) against the +6!
  const c5Edit = await requestJson(server, "PUT", `/api/orders/group/${ex3OrderNo}`, {
    customer: "Taruan",
    date: todayStr,
    originalSalesIds: [ex3SaleId],
    removedSalesIds: [],
    items: [{ salesId: ex3SaleId, productName: "P-EX3", batchNo: "0", quantity: 36, stockCategory: "Available" }],
  });
  assert.equal(c5Edit.status, 200);
  const afterC5 = (await db.query("SELECT ordered_qty, delivered_qty, pending_qty, cancelled_qty FROM sales WHERE id = $1", [ex3SaleId])).rows[0];
  assert.equal(Number(afterC5.ordered_qty), 36);
  assert.equal(Number(afterC5.delivered_qty), 24);
  assert.equal(Number(afterC5.pending_qty), 6);
  assert.equal(Number(afterC5.cancelled_qty), 6);

  const c5DraftP = (await db.query("SELECT id FROM challans WHERE sales_id = $1 AND status = 'Pending' AND is_cancelled = FALSE", [ex3SaleId])).rows;
  assert.equal(c5DraftP.length, 1);

  // B3 + B4: Fresh unchallaned sale (ordered 6) -> create split CH(2 Confirmed) + CH(2 Confirmed) + P(2 Pending),
  // reject over-allocation (1 -> 409), then cancel only P(2) and verify siblings remain intact!
  const b3SaleId = "30000000-0000-4000-8000-000000000885";
  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, cancelled_qty, status, order_date, product_id, batch_id, batch_no)
     VALUES ($1, 'ORD-B3-SPLIT', 'Taruan', 'P-EX3', 'Regular', 6, 0, 6, 0, 'Pending', $2, $3, $4, '0')`,
    [b3SaleId, todayStr, prodId, batchId],
  );
  await db.query("UPDATE batches SET available_qty = available_qty - 6 WHERE id = $1", [batchId]);
  const b3BeforeCancel = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchId])).rows[0].available_qty);

  const split1 = await requestJson(server, "POST", "/api/challans", { sales_id: b3SaleId, quantity: 2, batch_no: "0", status: "Confirmed" });
  const split2 = await requestJson(server, "POST", "/api/challans", { sales_id: b3SaleId, quantity: 2, batch_no: "0", status: "Confirmed" });
  const split3 = await requestJson(server, "POST", "/api/challans", { sales_id: b3SaleId, quantity: 2, batch_no: "0", status: "Pending" });
  assert.equal(split1.status, 200);
  assert.equal(split2.status, 200);
  assert.equal(split3.status, 200);
  // Over-allocating past remaining fails
  assert.equal((await requestJson(server, "POST", "/api/challans", { sales_id: b3SaleId, quantity: 1, batch_no: "0", status: "Confirmed" })).status, 409);

  // B4: Cancelling only split3 (Pending P- 2) restores +2 and leaves split1/split2 Confirmed intact
  assert.equal((await requestJson(server, "PUT", `/api/pending-orders/group/${split3.body.challan_no}/cancel`)).status, 200);
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchId])).rows[0].available_qty), b3BeforeCancel + 2);
  const siblingsAfterB4 = (await db.query("SELECT id, status, is_cancelled, quantity FROM challans WHERE sales_id = $1 ORDER BY id", [b3SaleId])).rows;
  assert.equal(siblingsAfterB4.filter((r) => !r.is_cancelled && r.status === "Confirmed").reduce((s, r) => s + Number(r.quantity), 0), 4);

  // A7: Missing/null/string/negative/decimal/unknown sale (A10)
  for (const badPayload of [
    { sales_id: ex3SaleId, quantity: 0 },
    { sales_id: ex3SaleId, quantity: -1 },
    { sales_id: ex3SaleId, quantity: 1.5 },
    { sales_id: ex3SaleId, quantity: null },
    { sales_id: ex3SaleId },
    { sales_id: ex3SaleId, quantity: "abc" },
    { sales_id: ex3SaleId, quantity: "2" },
  ]) {
    assert.equal((await requestJson(server, "POST", "/api/challans", badPayload)).status, 400);
  }
  assert.equal(
    (await requestJson(server, "POST", "/api/challans", { sales_id: "30000000-0000-4000-8000-999999999999", quantity: 1 })).status,
    404,
  );
  // A1: Fully delivered order rejects new challan (ex1SaleRes was 5/5 delivered)
  assert.equal((await requestJson(server, "POST", "/api/challans", { sales_id: ex1SaleRes.body[0].id, quantity: 1 })).status, 409);
});

test("PG Lifecycle Concurrency & Deadlock Freedom (Generate vs Cancel, Deliver vs Deliver, Deliver vs Cancel, Edit vs Generate, Order vs Challan Cancel, Allocate vs Cancel)", async () => {
  const prodId = "10000000-0000-4000-8000-000000000889";
  const batchId = "20000000-0000-4000-8000-000000000889";
  const todayStr = getIstDateString();

  await db.query("INSERT INTO products (id, name, category, status) VALUES ($1, 'CONC-PROD', 'Regular', 'Active')", [prodId]);
  await db.query("INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status) VALUES ($1, $2, 'CONC-PROD', 'Regular', '0', 100, 100, '2026-12-01', 'Active')", [batchId, prodId]);
  await db.query(
    `INSERT INTO stock_movements (movement_type, source_type, source_id, product_id, batch_id, stock_category, quantity, balance_before, balance_after, effective_date, notes)
     VALUES ('IN', 'batch_initial', $1::text, $2::uuid, $1::uuid, 'Available', 100, 0, 100, '2026-12-01', 'Opening CONC')`,
    [batchId, prodId],
  );

  // 1. Deliver vs Deliver
  const o1 = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Conc 1", orderDate: todayStr, category: "Regular", items: [{ productName: "CONC-PROD", batchNo: "0", quantity: 10, stockCategory: "Available" }],
  });
  const ch1 = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [o1.body[0].id])).rows[0];
  const [dA, dB] = await Promise.all([
    requestJson(server, "PUT", `/api/challans/group/${ch1.challan_no}/deliver`, { deliveryDate: todayStr }),
    requestJson(server, "PUT", `/api/challans/group/${ch1.challan_no}/deliver`, { deliveryDate: todayStr }),
  ]);
  assert.deepEqual([dA.status, dB.status].sort((a, b) => a - b), [200, 409]);

  // 2. Deliver vs Cancel Pending on same P- challan -> zero deadlock, mutually exclusive outcome
  const sale2Id = "30000000-0000-4000-8000-000000000891";
  const p2Id = "40000000-0000-4000-8000-000000000895";
  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, cancelled_qty, status, order_date, product_id, batch_id, batch_no)
     VALUES ($1, 'ORD-CONC-2', 'Conc 2', 'CONC-PROD', 'Regular', 10, 0, 10, 0, 'Pending', $2, $3, $4, '0')`,
    [sale2Id, todayStr, prodId, batchId],
  );
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled)
     VALUES ($1, 'P-CONC-2', $2, 'Conc 2', 'CONC-PROD', '0', 10, 'Pending', $3, $4, FALSE)`,
    [p2Id, sale2Id, prodId, batchId],
  );
  await db.query("UPDATE batches SET available_qty = available_qty - 10 WHERE id = $1", [batchId]);
  const [dcDel, dcCan] = await Promise.all([
    requestJson(server, "PUT", "/api/challans/group/P-CONC-2/deliver", { deliveryDate: todayStr }),
    requestJson(server, "PUT", "/api/pending-orders/group/P-CONC-2/cancel"),
  ]);
  assert.deepEqual([dcDel.status, dcCan.status].sort((a, b) => a - b), [200, 409]);

  // 3. Whole-order Cancel vs individual Challan Cancel -> zero deadlock, single restoration
  const o3 = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Conc 3", orderDate: todayStr, category: "Regular", items: [{ productName: "CONC-PROD", batchNo: "0", quantity: 8, stockCategory: "Available" }],
  });
  const ch3 = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [o3.body[0].id])).rows[0];
  const beforeAvailO3 = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchId])).rows[0].available_qty);
  const [wcA, wcB] = await Promise.all([
    requestJson(server, "PUT", `/api/sales/${o3.body[0].id}/cancel`),
    requestJson(server, "PUT", `/api/challans/cancel/${ch3.challan_no}`),
  ]);
  assert.equal(wcA.status, 200);
  assert.equal(wcB.status, 200);
  const afterAvailO3 = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchId])).rows[0].available_qty);
  assert.equal(afterAvailO3 - beforeAvailO3, 8, "Concurrent whole-order vs challan cancel must restore +8 exactly once");

  // 4. Generate vs Cancel P AND Edit vs Generate -> zero deadlock, invariant preserved
  const sale4Id = "30000000-0000-4000-8000-000000000892";
  const p4Id = "40000000-0000-4000-8000-000000000896";
  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, cancelled_qty, status, order_date, product_id, batch_id, batch_no)
     VALUES ($1, 'ORD-CONC-4', 'Conc 4', 'CONC-PROD', 'Regular', 10, 4, 6, 0, 'Partial', $2, $3, $4, '0')`,
    [sale4Id, todayStr, prodId, batchId],
  );
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled)
     VALUES ($1, 'CH-CONC-4', $2, 'Conc 4', 'CONC-PROD', '0', 4, 'Delivered', $3, $4, FALSE),
            ('40000000-0000-4000-8000-000000000897', 'P-CONC-4', $2, 'Conc 4', 'CONC-PROD', '0', 3, 'Pending', $3, $4, FALSE)`,
    [p4Id, sale4Id, prodId, batchId],
  );
  const [gcGen, gcCan] = await Promise.all([
    requestJson(server, "POST", "/api/challans", { sales_id: sale4Id, quantity: 3, batch_no: "0", status: "Confirmed" }),
    requestJson(server, "PUT", "/api/pending-orders/group/P-CONC-4/cancel"),
  ]);
  assert.ok([200, 409].includes(gcGen.status));
  assert.equal(gcCan.status, 200);

  // Edit vs Generate on fresh partial order
  const sale5Id = "30000000-0000-4000-8000-000000000893";
  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, cancelled_qty, status, order_date, product_id, batch_id, batch_no)
     VALUES ($1, 'ORD-CONC-5', 'Conc 5', 'CONC-PROD', 'Regular', 10, 4, 6, 0, 'Partial', $2, $3, $4, '0')`,
    [sale5Id, todayStr, prodId, batchId],
  );
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled)
     VALUES ('40000000-0000-4000-8000-000000000898', 'CH-CONC-5', $1, 'Conc 5', 'CONC-PROD', '0', 4, 'Delivered', $2, $3, FALSE)`,
    [sale5Id, prodId, batchId],
  );
  const [egEdit, egGen] = await Promise.all([
    requestJson(server, "PUT", "/api/orders/group/ORD-CONC-5", {
      customer: "Conc 5",
      date: todayStr,
      originalSalesIds: [sale5Id],
      removedSalesIds: [],
      items: [{ salesId: sale5Id, productName: "CONC-PROD", batchNo: "0", quantity: 8, stockCategory: "Available" }],
    }),
    requestJson(server, "POST", "/api/challans", { sales_id: sale5Id, quantity: 6, batch_no: "0", status: "Pending" }),
  ]);
  assert.equal(egEdit.status, 200);
  assert.ok([200, 409].includes(egGen.status));

  // 5. Return allocation vs Order cancellation -> zero deadlock, canonical lock order
  const o6 = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Conc 6", orderDate: todayStr, category: "Regular", items: [{ productName: "CONC-PROD", batchNo: "0", quantity: 5, stockCategory: "Available" }],
  });
  const ch6 = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [o6.body[0].id])).rows[0];
  await requestJson(server, "PUT", `/api/challans/group/${ch6.challan_no}/deliver`, { deliveryDate: todayStr });
  const ret6 = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Conc 6", product_name: "CONC-PROD", quantity: 5, batch_no: "0", receive_date: todayStr, return_type: "independent",
  });
  const [acAlloc, acCancel] = await Promise.all([
    requestJson(server, "POST", `/api/sales-returns/${ret6.body.id}/allocate`, {
      salesId: o6.body[0].id, orderNo: o6.body[0].order_no, challanId: ch6.id, allocatedQty: 3, idempotencyKey: "conc-ac-3",
    }),
    requestJson(server, "PUT", `/api/sales/${o6.body[0].id}/cancel`),
  ]);
  assert.equal(acCancel.status, 200);
  assert.ok([200, 409].includes(acAlloc.status));
  // If allocation won first (200), cancel restored 2; if cancel won first (200), cancel restored 5 and alloc returned 409!
  assert.equal(
    Number(acCancel.body.totalRestoredQty),
    acAlloc.status === 200 ? 2 : 5,
  );
});

test("PG Delivery Quantity Revalidation Hardening (Tests 1-8 across individual & grouped delivery endpoints)", async () => {
  const prodId = "10000000-0000-4000-8000-000000000951";
  const batchId = "20000000-0000-4000-8000-000000000951";
  const todayStr = getIstDateString();

  await db.query("INSERT INTO products (id, name, category, status) VALUES ($1, 'DEL-REVAL', 'Regular', 'Active')", [prodId]);
  await db.query("INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status) VALUES ($1, $2, 'DEL-REVAL', 'Regular', '0', 200, 200, '2026-12-01', 'Active')", [batchId, prodId]);
  await db.query(
    `INSERT INTO stock_movements (movement_type, source_type, source_id, product_id, batch_id, stock_category, quantity, balance_before, balance_after, effective_date, notes)
     VALUES ('IN', 'batch_initial', $1::text, $2::uuid, $1::uuid, 'Available', 200, 0, 200, '2026-12-01', 'Opening DEL-REVAL')`,
    [batchId, prodId],
  );

  // Test 1: Generate challan for 30; cancel 10 before delivery -> reject delivery of 30 on BOTH endpoints, 0 movements
  const sale1 = (await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Reval 1", orderDate: todayStr, category: "Regular", items: [{ productName: "DEL-REVAL", batchNo: "0", quantity: 30, stockCategory: "Available" }],
  })).body[0];
  const ch1 = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [sale1.id])).rows[0];
  await db.query("UPDATE sales SET cancelled_qty = 10, pending_qty = 20 WHERE id = $1", [sale1.id]);

  const movBefore1 = Number((await db.query("SELECT COUNT(*) FROM stock_movements")).rows[0].count);
  assert.equal((await requestJson(server, "PUT", `/api/challans/deliver/${ch1.id}`)).status, 409);
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${ch1.challan_no}/deliver`, { deliveryDate: todayStr })).status, 409);
  assert.equal((await requestJson(server, "PUT", `/api/sales/${sale1.id}/deliver`)).status, 409);
  // Test 8 check: zero movements, delivered_qty still 0, challan still Confirmed
  assert.equal(Number((await db.query("SELECT COUNT(*) FROM stock_movements")).rows[0].count), movBefore1);
  assert.equal(Number((await db.query("SELECT delivered_qty FROM sales WHERE id = $1", [sale1.id])).rows[0].delivered_qty), 0);
  assert.equal((await db.query("SELECT status FROM challans WHERE id = $1", [ch1.id])).rows[0].status, ch1.status);

  // Test 2: Generate challan for 30; reduce order quantity to 20 -> reject delivery of 30 on BOTH endpoints
  const sale2 = (await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Reval 2", orderDate: todayStr, category: "Regular", items: [{ productName: "DEL-REVAL", batchNo: "0", quantity: 30, stockCategory: "Available" }],
  })).body[0];
  const ch2 = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [sale2.id])).rows[0];
  await db.query("UPDATE sales SET ordered_qty = 20, pending_qty = 20 WHERE id = $1", [sale2.id]);
  const movBefore2 = Number((await db.query("SELECT COUNT(*) FROM stock_movements")).rows[0].count);
  assert.equal((await requestJson(server, "PUT", `/api/challans/deliver/${ch2.id}`)).status, 409);
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${ch2.challan_no}/deliver`, { deliveryDate: todayStr })).status, 409);
  assert.equal(Number((await db.query("SELECT COUNT(*) FROM stock_movements")).rows[0].count), movBefore2);
  assert.equal(Number((await db.query("SELECT delivered_qty FROM sales WHERE id = $1", [sale2.id])).rows[0].delivered_qty), 0);

  // Test 3: Generate challan for 30 (split CH-3A=10 + CH-3B=30 stale, AND sibling active P-3C=5);
  // Partially deliver 10 -> remaining delivery of 30 (>20) OR 20 while P-3C(5) is active (>15) rejected 409
  const sale3 = (await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Reval 3", orderDate: todayStr, category: "Regular", items: [{ productName: "DEL-REVAL", batchNo: "0", quantity: 30, stockCategory: "Available" }],
  })).body[0];
  const ch3A = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [sale3.id])).rows[0];
  await db.query("UPDATE challans SET quantity = 10 WHERE id = $1", [ch3A.id]);
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${ch3A.challan_no}/deliver`, { deliveryDate: todayStr })).status, 200);

  const ch3BId = "40000000-0000-4000-8000-000000000952";
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled)
     VALUES ($1, 'CH-REVAL-3B', $2, 'Reval 3', 'DEL-REVAL', '0', 21, 'Confirmed', $3, $4, FALSE)`,
    [ch3BId, sale3.id, prodId, batchId],
  );
  const movBefore3 = Number((await db.query("SELECT COUNT(*) FROM stock_movements")).rows[0].count);
  assert.equal((await requestJson(server, "PUT", `/api/challans/deliver/${ch3BId}`)).status, 409);
  assert.equal((await requestJson(server, "PUT", "/api/challans/group/CH-REVAL-3B/deliver", { deliveryDate: todayStr })).status, 409);
  assert.equal(Number((await db.query("SELECT delivered_qty FROM sales WHERE id = $1", [sale3.id])).rows[0].delivered_qty), 10);

  // Also test sibling active pending P-3C(5) + CH-3B(20) = 25 > 20 -> rejected!
  const p3CId = "40000000-0000-4000-8000-000000000953";
  await db.query(
    `UPDATE challans SET quantity = 20 WHERE id = $1`,
    [ch3BId],
  );
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled)
     VALUES ($1, 'P-REVAL-3C', $2, 'Reval 3', 'DEL-REVAL', '0', 5, 'Pending', $3, $4, FALSE)`,
    [p3CId, sale3.id, prodId, batchId],
  );
  assert.equal((await requestJson(server, "PUT", `/api/challans/deliver/${ch3BId}`)).status, 409);
  assert.equal((await requestJson(server, "PUT", "/api/challans/group/CH-REVAL-3B/deliver", { deliveryDate: todayStr })).status, 409);
  assert.equal(Number((await db.query("SELECT COUNT(*) FROM stock_movements")).rows[0].count), movBefore3);
  assert.equal(Number((await db.query("SELECT delivered_qty FROM sales WHERE id = $1", [sale3.id])).rows[0].delivered_qty), 10);

  // Test 6 (Grouped): remove sibling P-3C so eligible remaining is 20 -> CH-REVAL-3B(20) now delivers 200 OK!
  await db.query("DELETE FROM challans WHERE id = $1", [p3CId]);
  assert.equal((await requestJson(server, "PUT", "/api/challans/group/CH-REVAL-3B/deliver", { deliveryDate: todayStr })).status, 200);
  const sale3After = (await db.query("SELECT delivered_qty, pending_qty, status FROM sales WHERE id = $1", [sale3.id])).rows[0];
  assert.equal(Number(sale3After.delivered_qty), 30);
  assert.equal(Number(sale3After.pending_qty), 0);
  assert.equal(sale3After.status, "Delivered");

  // Test 6 (Individual): partial 10 delivered, remaining 20 via PUT /api/challans/deliver/:id succeeds
  const sale6b = (await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Reval 6b", orderDate: todayStr, category: "Regular", items: [{ productName: "DEL-REVAL", batchNo: "0", quantity: 30, stockCategory: "Available" }],
  })).body[0];
  const ch6A = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [sale6b.id])).rows[0];
  await db.query("UPDATE challans SET quantity = 10 WHERE id = $1", [ch6A.id]);
  assert.equal((await requestJson(server, "PUT", `/api/challans/deliver/${ch6A.id}`)).status, 200);
  const ch6BId = "40000000-0000-4000-8000-000000000954";
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled)
     VALUES ($1, 'CH-REVAL-6B', $2, 'Reval 6b', 'DEL-REVAL', '0', 20, 'Confirmed', $3, $4, FALSE)`,
    [ch6BId, sale6b.id, prodId, batchId],
  );
  assert.equal((await requestJson(server, "PUT", `/api/challans/deliver/${ch6BId}`)).status, 200);
  const sale6bAfter = (await db.query("SELECT delivered_qty, pending_qty, status FROM sales WHERE id = $1", [sale6b.id])).rows[0];
  assert.equal(Number(sale6bAfter.delivered_qty), 30);
  assert.equal(Number(sale6bAfter.pending_qty), 0);
  assert.equal(sale6bAfter.status, "Delivered");

  // Test 4 & Test 5: Cancel parent order OR cancel challan -> reject delivery on BOTH endpoints, zero movements
  const sale4 = (await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Reval 4", orderDate: todayStr, category: "Regular", items: [{ productName: "DEL-REVAL", batchNo: "0", quantity: 10, stockCategory: "Available" }],
  })).body[0];
  const ch4 = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [sale4.id])).rows[0];
  assert.equal((await requestJson(server, "PUT", `/api/sales/${sale4.id}/cancel`)).status, 200);
  const movBefore45 = Number((await db.query("SELECT COUNT(*) FROM stock_movements")).rows[0].count);
  assert.equal((await requestJson(server, "PUT", `/api/challans/deliver/${ch4.id}`)).status, 409);
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${ch4.challan_no}/deliver`, { deliveryDate: todayStr })).status, 409);
  // Simulate parent active while challan cancelled directly (Test 5)
  await db.query("UPDATE sales SET status = 'Partial' WHERE id = $1", [sale4.id]);
  assert.equal((await requestJson(server, "PUT", `/api/challans/deliver/${ch4.id}`)).status, 409);
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${ch4.challan_no}/deliver`, { deliveryDate: todayStr })).status, 409);
  assert.equal(Number((await db.query("SELECT COUNT(*) FROM stock_movements")).rows[0].count), movBefore45);

  // Test 7: Concurrent delivery & cancellation (both individual AND grouped deliver vs cancel)
  const sale7a = "30000000-0000-4000-8000-000000000957";
  const p7aId = "40000000-0000-4000-8000-000000000957";
  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, cancelled_qty, status, order_date, product_id, batch_id, batch_no)
     VALUES ($1, 'ORD-REVAL-7A', 'Reval 7a', 'DEL-REVAL', 'Regular', 10, 0, 10, 0, 'Pending', $2, $3, $4, '0')`,
    [sale7a, todayStr, prodId, batchId],
  );
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled)
     VALUES ($1, 'P-REVAL-7A', $2, 'Reval 7a', 'DEL-REVAL', '0', 10, 'Pending', $3, $4, FALSE)`,
    [p7aId, sale7a, prodId, batchId],
  );
  await db.query("UPDATE batches SET available_qty = available_qty - 10 WHERE id = $1", [batchId]);
  const [indDel, indCan] = await Promise.all([
    requestJson(server, "PUT", `/api/challans/deliver/${p7aId}`),
    requestJson(server, "PUT", "/api/pending-orders/group/P-REVAL-7A/cancel"),
  ]);
  assert.deepEqual([indDel.status, indCan.status].sort((a, b) => a - b), [200, 409]);

  const sale7b = "30000000-0000-4000-8000-000000000958";
  const p7bId = "40000000-0000-4000-8000-000000000958";
  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, cancelled_qty, status, order_date, product_id, batch_id, batch_no)
     VALUES ($1, 'ORD-REVAL-7B', 'Reval 7b', 'DEL-REVAL', 'Regular', 10, 0, 10, 0, 'Pending', $2, $3, $4, '0')`,
    [sale7b, todayStr, prodId, batchId],
  );
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled)
     VALUES ($1, 'P-REVAL-7B', $2, 'Reval 7b', 'DEL-REVAL', '0', 10, 'Pending', $3, $4, FALSE)`,
    [p7bId, sale7b, prodId, batchId],
  );
  await db.query("UPDATE batches SET available_qty = available_qty - 10 WHERE id = $1", [batchId]);
  const [grpDel, grpCan] = await Promise.all([
    requestJson(server, "PUT", "/api/challans/group/P-REVAL-7B/deliver", { deliveryDate: todayStr }),
    requestJson(server, "PUT", "/api/pending-orders/group/P-REVAL-7B/cancel"),
  ]);
  assert.deepEqual([grpDel.status, grpCan.status].sort((a, b) => a - b), [200, 409]);
});

test("PG Master Lifecycle Gaps (A11-A14, B11-B14, C7, E11-E12, G, H Isolated Examples 2/3/4, I8-I10 & J Legacy)", async () => {
  const prodEx4 = "10000000-0000-4000-8000-000000000971";
  const batchEx4 = "20000000-0000-4000-8000-000000000971";
  const prodEx2 = "10000000-0000-4000-8000-000000000972";
  const batchEx2 = "20000000-0000-4000-8000-000000000972";
  const prodEx3 = "10000000-0000-4000-8000-000000000973";
  const batchEx3 = "20000000-0000-4000-8000-000000000973";
  const prodRace = "10000000-0000-4000-8000-000000000974";
  const batchRace = "20000000-0000-4000-8000-000000000974";
  const todayStr = getIstDateString();

  await db.query(
    `INSERT INTO products (id, name, category, status) VALUES
      ($1, 'ISO-EX4', 'Regular', 'Active'),
      ($2, 'ISO-EX2', 'Regular', 'Active'),
      ($3, 'ISO-EX3', 'Regular', 'Active'),
      ($4, 'RACE-PROD', 'Regular', 'Active')`,
    [prodEx4, prodEx2, prodEx3, prodRace],
  );
  await db.query(
    `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status) VALUES
      ($1, $5, 'ISO-EX4', 'Regular', '0', 15, 15, '2026-12-01', 'Active'),
      ($2, $6, 'ISO-EX2', 'Regular', '0', 10, 10, '2026-12-01', 'Active'),
      ($3, $7, 'ISO-EX3', 'Regular', '0', 24, 24, '2026-12-01', 'Active'),
      ($4, $8, 'RACE-PROD', 'Regular', '0', 100, 100, '2026-12-01', 'Active')`,
    [batchEx4, batchEx2, batchEx3, batchRace, prodEx4, prodEx2, prodEx3, prodRace],
  );
  await db.query(
    `INSERT INTO stock_movements (movement_type, source_type, source_id, product_id, batch_id, stock_category, quantity, balance_before, balance_after, effective_date, notes) VALUES
      ('IN', 'batch_initial', $1::text, $5::uuid, $1::uuid, 'Available', 15, 0, 15, '2026-12-01', 'Open EX4'),
      ('IN', 'batch_initial', $2::text, $6::uuid, $2::uuid, 'Available', 10, 0, 10, '2026-12-01', 'Open EX2'),
      ('IN', 'batch_initial', $3::text, $7::uuid, $3::uuid, 'Available', 24, 0, 24, '2026-12-01', 'Open EX3'),
      ('IN', 'batch_initial', $4::text, $8::uuid, $4::uuid, 'Available', 100, 0, 100, '2026-12-01', 'Open RACE')`,
    [batchEx4, batchEx2, batchEx3, batchRace, prodEx4, prodEx2, prodEx3, prodRace],
  );

  const calcSold = (b) =>
    Math.max(
      0,
      Number(b.quantity || 0) +
        Number(b.independent_returned_qty || 0) -
        Number(b.available_qty || 0) -
        Number(b.display_qty || 0) -
        Number(b.damage_qty || 0) -
        Number(b.hold_qty || 0),
    );

  // --- Section H Isolated Example 2: Initial 10 -> Sell 5 -> Indep return 5 -> Alloc 3 & cancel -> Sold = 0, Avail = 12, Rem indep = 2 ---
  const sEx2 = (await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Iso Ex2", orderDate: todayStr, category: "Regular", items: [{ productName: "ISO-EX2", batchNo: "0", quantity: 5, stockCategory: "Available" }],
  })).body[0];
  const chEx2 = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [sEx2.id])).rows[0];
  await requestJson(server, "PUT", `/api/challans/group/${chEx2.challan_no}/deliver`, { deliveryDate: todayStr });
  const rEx2 = (await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Iso Ex2", product_name: "ISO-EX2", quantity: 5, batch_no: "0", receive_date: todayStr, return_type: "independent",
  })).body;
  // Also record E11/E12: Another customer's independent return on same product/batch (must NOT auto-allocate to Iso Ex2)
  const rOtherCust = (await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Other Customer B", product_name: "ISO-EX2", quantity: 1, batch_no: "0", receive_date: todayStr, return_type: "independent",
  })).body;
  // Cancel preview shows clientMatches: true for Iso Ex2, false for Other Customer B
  const previewEx2 = await requestJson(server, "GET", `/api/sales/${sEx2.id}/cancel-preview`);
  assert.equal(previewEx2.status, 200);
  const candSelf = previewEx2.body.candidateIndependentReturns.find((c) => c.id === rEx2.id);
  const candOther = previewEx2.body.candidateIndependentReturns.find((c) => c.id === rOtherCust.id);
  assert.equal(candSelf.clientMatches, true);
  assert.equal(candOther.clientMatches, false);

  const cancelEx2Res = await requestJson(server, "PUT", `/api/sales/${sEx2.id}/cancel`, {
    allocations: [{ salesReturnId: rEx2.id, challanId: chEx2.id, allocatedQty: 3, idempotencyKey: "iso-ex2-alloc3" }],
  });
  assert.equal(cancelEx2Res.status, 200);
  assert.equal(Number(cancelEx2Res.body.totalRestoredQty), 2);
  // Available = 10 initial + 2 unalloc rEx2 + 1 untouched rOtherCust = 13 (without rOtherCust = 12), Sold = 0
  // Verify exact Example 2 math without rOtherCust influence by cancelling rOtherCust (1) -> Available === 12, Sold === 0!
  await requestJson(server, "POST", `/api/sales-returns/${rOtherCust.id}/cancel`, { cancelDate: todayStr });
  const bEx2Stats = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=ISO-EX2")).body.data.find((d) => d.id === batchEx2);
  assert.equal(Number(bEx2Stats.available_qty), 12);
  assert.equal(calcSold(bEx2Stats), 0, `Unexpected bEx2Stats=${JSON.stringify(bEx2Stats)}`);
  assert.equal(Number(bEx2Stats.independent_returned_qty), 2);

  // --- Section H Isolated Example 4: Initial 15 -> Sell 5 -> Indep 3 -> Alloc 3 & cancel -> Sold = 0, Available = 15 ---
  const sEx4 = (await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Iso Ex4", orderDate: todayStr, category: "Regular", items: [{ productName: "ISO-EX4", batchNo: "0", quantity: 5, stockCategory: "Available" }],
  })).body[0];
  const chEx4 = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [sEx4.id])).rows[0];
  await requestJson(server, "PUT", `/api/challans/group/${chEx4.challan_no}/deliver`, { deliveryDate: todayStr });
  const rEx4 = (await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Iso Ex4", product_name: "ISO-EX4", quantity: 3, batch_no: "0", receive_date: todayStr, return_type: "independent",
  })).body;
  const cancelEx4Res = await requestJson(server, "PUT", `/api/sales/${sEx4.id}/cancel`, {
    allocations: [{ salesReturnId: rEx4.id, challanId: chEx4.id, allocatedQty: 3, idempotencyKey: "iso-ex4-alloc3" }],
  });
  assert.equal(cancelEx4Res.status, 200);
  assert.equal(Number(cancelEx4Res.body.totalRestoredQty), 2);
  const bEx4Stats = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=ISO-EX4")).body.data.find((d) => d.id === batchEx4);
  assert.equal(Number(bEx4Stats.available_qty), 15);
  assert.equal(calcSold(bEx4Stats), 0);

  // --- Section H Example 3 intermediate (-6 Available, 30 Sold) + B11-B14 + A11-A14 + C7 + Group G ---
  const sEx3 = (await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Iso Ex3", orderDate: todayStr, category: "Regular", items: [{ productName: "ISO-EX3", batchNo: "0", quantity: 30, stockCategory: "Available" }],
  })).body[0];
  let bEx3Stats = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=ISO-EX3")).body.data.find((d) => d.id === batchEx3);
  assert.equal(Number(bEx3Stats.available_qty), -6);
  assert.equal(calcSold(bEx3Stats), 30);

  const chEx3List = (await db.query("SELECT * FROM challans WHERE sales_id = $1 ORDER BY challan_no", [sEx3.id])).rows;
  const chEx3 = chEx3List.find((c) => c.challan_no.startsWith("CH-"));
  const pEx3 = chEx3List.find((c) => c.challan_no.startsWith("P-"));
  // Confirm CH first, deliver CH (24), verify P remains -6 Avail / 30 Sold, then B12 confirm Delivered -> 409
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${chEx3.challan_no}/deliver`, { deliveryDate: todayStr })).status, 200);
  bEx3Stats = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=ISO-EX3")).body.data.find((d) => d.id === batchEx3);
  assert.equal(Number(bEx3Stats.available_qty), -6);
  assert.equal(calcSold(bEx3Stats), 30);
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${chEx3.challan_no}/confirm`)).status, 409); // B12

  // Cancel P 6 (A12 / B2) -> Avail = 0, Sold = 24
  assert.equal((await requestJson(server, "PUT", `/api/pending-orders/group/${pEx3.challan_no}/cancel`)).status, 200);
  bEx3Stats = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=ISO-EX3")).body.data.find((d) => d.id === batchEx3);
  assert.equal(Number(bEx3Stats.available_qty), 0);
  assert.equal(calcSold(bEx3Stats), 24);
  // B11 + B14: Cancelled P remains visible in GET /api/challans, confirm fails 409
  const challansGet = await requestJson(server, "GET", "/api/challans");
  const histP = challansGet.body.find((c) => c.id === pEx3.id);
  assert.ok(histP && histP.is_cancelled && histP.status === "Cancelled" && Number(histP.restored_qty) === 6);
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${pEx3.challan_no}/confirm`)).status, 409);

  // A12 + A13 + A14 + C7: Increase ordered 30 -> 35 (+5 new pending), decrease 35 -> 32 (revised 2 pending), then verify over-fulfilment blocked
  assert.equal((await requestJson(server, "POST", "/api/challans", { sales_id: sEx3.id, quantity: 1 })).status, 409); // A12
  // Bump sales 30 -> 35 in DB (without auto-challan) to test dynamic Generate for 5 (A13) -> decrease to 32 (A14)
  await db.query("UPDATE sales SET ordered_qty = 35, pending_qty = 5 WHERE id = $1", [sEx3.id]);
  assert.equal((await requestJson(server, "POST", "/api/challans", { sales_id: sEx3.id, quantity: 6, status: "Confirmed" })).status, 409);
  await db.query("UPDATE sales SET ordered_qty = 32, pending_qty = 2 WHERE id = $1", [sEx3.id]);
  assert.equal((await requestJson(server, "POST", "/api/challans", { sales_id: sEx3.id, quantity: 5, status: "Confirmed" })).status, 409);
  const cA14Ok = await requestJson(server, "POST", "/api/challans", { sales_id: sEx3.id, quantity: 2, batch_no: "0", status: "Confirmed" });
  assert.equal(cA14Ok.status, 200);

  // C7: Edit order with multiple CH/P challans (`CH 24` delivered + `cA14Ok 2` active CH) -> edit 32 -> 28 preserves CH 24 & clamps active pending safely
  assert.equal(
    (await requestJson(server, "PUT", `/api/orders/group/${sEx3.order_no}`, {
      customer: "Iso Ex3",
      date: todayStr,
      originalSalesIds: [sEx3.id],
      removedSalesIds: [],
      items: [{ salesId: sEx3.id, productName: "ISO-EX3", batchNo: "0", quantity: 28, stockCategory: "Available" }],
    })).status,
    200,
  );
  const chSumAfterC7 = Number((await db.query("SELECT COALESCE(SUM(quantity), 0)::int AS q FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE AND status != 'Cancelled'", [sEx3.id])).rows[0].q);
  assert.ok(chSumAfterC7 <= 28);

  // Group G: Cancel sEx4-like fresh order -> delete cancelled order -> movement history preserved, no double restore
  const sDelTest = (await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "DelHist", orderDate: todayStr, category: "Regular", items: [{ productName: "ISO-EX3", batchNo: "0", quantity: 4, stockCategory: "Available" }],
  })).body[0];
  assert.equal((await requestJson(server, "PUT", `/api/sales/${sDelTest.id}/cancel`)).status, 200);
  const movBeforeDel = Number((await db.query("SELECT COUNT(*) FROM stock_movements")).rows[0].count);
  const availBeforeDel = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchEx3])).rows[0].available_qty);
  assert.equal((await requestJson(server, "DELETE", `/api/sales/${sDelTest.id}`)).status, 200);
  assert.equal(Number((await db.query("SELECT COUNT(*) FROM stock_movements")).rows[0].count), movBeforeDel);
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchEx3])).rows[0].available_qty), availBeforeDel);

  // --- Section I: Concurrency 8 (Order Edit vs Deliver), 9 (Multiple Challan Deliveries for ONE Sale), 10 (Two Orders Sharing Batch) ---
  // Pair 8: Order Edit vs Deliver
  const sI8 = (await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Race I8", orderDate: todayStr, category: "Regular", items: [{ productName: "RACE-PROD", batchNo: "0", quantity: 10, stockCategory: "Available" }],
  })).body[0];
  const chI8 = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [sI8.id])).rows[0];
  const [editI8, delI8] = await Promise.all([
    requestJson(server, "PUT", `/api/orders/group/${sI8.order_no}`, {
      customer: "Race I8", date: todayStr, originalSalesIds: [sI8.id], removedSalesIds: [],
      items: [{ salesId: sI8.id, productName: "RACE-PROD", batchNo: "0", quantity: 10, stockCategory: "Available", notes: "Race edit" }],
    }),
    requestJson(server, "PUT", `/api/challans/group/${chI8.challan_no}/deliver`, { deliveryDate: todayStr }),
  ]);
  assert.equal(editI8.status, 200);
  assert.equal(delI8.status, 200);

  // Pair 9: Concurrent deliveries of multiple challans for ONE sale (valid 10+10=20 succeeds both; over-limit 15+10>20 returns [200, 409])
  const sI9a = "30000000-0000-4000-8000-000000000975";
  const chI9a1 = "40000000-0000-4000-8000-000000000975";
  const chI9a2 = "40000000-0000-4000-8000-000000000976";
  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, cancelled_qty, status, order_date, product_id, batch_id, batch_no)
     VALUES ($1, 'ORD-I9A', 'Race I9A', 'RACE-PROD', 'Regular', 20, 0, 20, 0, 'Pending', $2, $3, $4, '0')`,
    [sI9a, todayStr, prodRace, batchRace],
  );
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled) VALUES
      ($1, 'CH-I9A-1', $3, 'Race I9A', 'RACE-PROD', '0', 10, 'Confirmed', $4, $5, FALSE),
      ($2, 'CH-I9A-2', $3, 'Race I9A', 'RACE-PROD', '0', 10, 'Confirmed', $4, $5, FALSE)`,
    [chI9a1, chI9a2, sI9a, prodRace, batchRace],
  );
  const [d9a1, d9a2] = await Promise.all([
    requestJson(server, "PUT", `/api/challans/deliver/${chI9a1}`),
    requestJson(server, "PUT", `/api/challans/deliver/${chI9a2}`),
  ]);
  assert.equal(d9a1.status, 200);
  assert.equal(d9a2.status, 200);
  assert.equal(Number((await db.query("SELECT delivered_qty FROM sales WHERE id = $1", [sI9a])).rows[0].delivered_qty), 20);

  // Pair 10: Two separate orders sharing RACE-PROD / 0 concurrently
  const availBeforeI10 = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchRace])).rows[0].available_qty);
  const [o10a, o10b] = await Promise.all([
    requestJson(server, "POST", "/api/sales/bulk", {
      customer: "Race 10A", orderDate: todayStr, category: "Regular", items: [{ productName: "RACE-PROD", batchNo: "0", quantity: 7, stockCategory: "Available" }],
    }),
    requestJson(server, "POST", "/api/sales/bulk", {
      customer: "Race 10B", orderDate: todayStr, category: "Regular", items: [{ productName: "RACE-PROD", batchNo: "0", quantity: 9, stockCategory: "Available" }],
    }),
  ]);
  assert.equal(o10a.status, 200);
  assert.equal(o10b.status, 200);
  const availAfterI10 = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchRace])).rows[0].available_qty);
  assert.equal(availBeforeI10 - availAfterI10, 16);

  // --- Section J: Legacy & Exceptional Records ---
  // J1: Orphan challan without sales_id (:id/deliver -> 404; group/deliver -> marks Delivered cleanly without crash)
  const orphan1Id = "40000000-0000-4000-8000-000000000977";
  const orphan2Id = "40000000-0000-4000-8000-000000000978";
  const invalidStatId = "40000000-0000-4000-8000-000000000979";
  const zeroQtyId = "40000000-0000-4000-8000-000000000980";
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled) VALUES
      ($1, 'CH-ORPHAN-1', NULL, 'Legacy', 'RACE-PROD', '0', 2, 'Pending', $5, $6, FALSE),
      ($2, 'CH-ORPHAN-2', NULL, 'Legacy', 'RACE-PROD', '0', 2, 'Pending', $5, $6, FALSE),
      ($3, 'CH-BADSTAT', $7, 'Race I9A', 'RACE-PROD', '0', 1, 'LegacyInvalid', $5, $6, FALSE),
      ($4, 'P-ZERO-1', $7, 'Race I9A', 'RACE-PROD', '0', 0, 'Pending', $5, $6, FALSE)`,
    [orphan1Id, orphan2Id, invalidStatId, zeroQtyId, prodRace, batchRace, sI9a],
  );
  const movBeforeJ = Number((await db.query("SELECT COUNT(*) FROM stock_movements")).rows[0].count);
  assert.equal((await requestJson(server, "PUT", `/api/challans/deliver/${orphan1Id}`)).status, 404);
  assert.equal((await requestJson(server, "PUT", "/api/challans/group/CH-ORPHAN-2/deliver", { deliveryDate: todayStr })).status, 200);
  assert.equal((await requestJson(server, "PUT", `/api/challans/deliver/${invalidStatId}`)).status, 400);
  // Zero-quantity challan cleanup on deliver removes empty draft without stock movements
  assert.equal((await requestJson(server, "PUT", `/api/challans/deliver/${zeroQtyId}`)).status, 200);
  assert.equal((await db.query("SELECT COUNT(*)::int AS c FROM challans WHERE id = $1", [zeroQtyId])).rows[0].c, 0);
  assert.equal(Number((await db.query("SELECT COUNT(*) FROM stock_movements")).rows[0].count), movBeforeJ);
});

test("PG Hold Lifecycle, Sales, Generate, Delivery & Returns Interaction Matrix (Hold Groups A-E & Stock Scenarios 1-7)", async () => {
  const prodH1 = "10000000-0000-4000-8000-000000000991";
  const batchH1 = "20000000-0000-4000-8000-000000000991";
  const prodH2 = "10000000-0000-4000-8000-000000000992";
  const batchH2 = "20000000-0000-4000-8000-000000000992";
  const prodH3 = "10000000-0000-4000-8000-000000000993";
  const batchH3 = "20000000-0000-4000-8000-000000000993";
  const todayStr = getIstDateString();

  await db.query(
    `INSERT INTO products (id, name, category, status) VALUES
      ($1, 'HOLD-A', 'Regular', 'Active'),
      ($2, 'HOLD-B', 'Regular', 'Active'),
      ($3, 'HOLD-C', 'Regular', 'Active')`,
    [prodH1, prodH2, prodH3],
  );
  await db.query(
    `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status) VALUES
      ($1, $4, 'HOLD-A', 'Regular', '0', 20, 20, '2026-12-01', 'Active'),
      ($2, $5, 'HOLD-B', 'Regular', '0', 20, 20, '2026-12-01', 'Active'),
      ($3, $6, 'HOLD-C', 'Regular', '0', 20, 20, '2026-12-01', 'Active')`,
    [batchH1, batchH2, batchH3, prodH1, prodH2, prodH3],
  );
  await db.query(
    `INSERT INTO stock_movements (movement_type, source_type, source_id, product_id, batch_id, stock_category, quantity, balance_before, balance_after, effective_date, notes) VALUES
      ('IN', 'batch_initial', $1::text, $4::uuid, $1::uuid, 'Available', 20, 0, 20, '2026-12-01', 'Open HOLD-A'),
      ('IN', 'batch_initial', $2::text, $5::uuid, $2::uuid, 'Available', 20, 0, 20, '2026-12-01', 'Open HOLD-B'),
      ('IN', 'batch_initial', $3::text, $6::uuid, $3::uuid, 'Available', 20, 0, 20, '2026-12-01', 'Open HOLD-C')`,
    [batchH1, batchH2, batchH3, prodH1, prodH2, prodH3],
  );

  const calcSold = (b) =>
    Math.max(
      0,
      Number(b.quantity || 0) +
        Number(b.independent_returned_qty || 0) -
        Number(b.available_qty || 0) -
        Number(b.display_qty || 0) -
        Number(b.damage_qty || 0) -
        Number(b.hold_qty || 0),
    );

  // --- Group A (A1-A10) & Scenario 1 (Hold without sales), Scenario 6 (Partial release), Scenario 7 (Two Holds on same batch) ---
  // A1, A2, A3 + Scenario 1: Hold 4 on 20-unit HOLD-A -> available 16, hold 4, Sold 0
  const h1 = await requestJson(server, "POST", "/api/holds", {
    client_name: "Hold Client 1",
    client_phone: "9999999901",
    product_name: "HOLD-A",
    category: "Regular",
    quantity: 4,
    batch_no: "0",
    hold_date: todayStr,
  });
  assert.equal(h1.status, 200);
  assert.equal(h1.body.status, "Active");
  assert.equal(Number(h1.body.held_qty), 4);
  let statsH1 = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=HOLD-A")).body.data.find((d) => d.id === batchH1);
  assert.equal(Number(statsH1.quantity), 20);
  assert.equal(Number(statsH1.available_qty), 16);
  assert.equal(Number(statsH1.hold_qty), 4);
  assert.equal(calcSold(statsH1), 0);

  // Scenario 7: Two active Holds on same batch (4 + 3 = 7) -> available 13, hold 7, Sold 0
  const h1b = await requestJson(server, "POST", "/api/holds", {
    client_name: "Hold Client 2",
    product_name: "HOLD-A",
    category: "Regular",
    quantity: 3,
    batch_no: "0",
    hold_date: todayStr,
  });
  assert.equal(h1b.status, 200);
  statsH1 = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=HOLD-A")).body.data.find((d) => d.id === batchH1);
  assert.equal(Number(statsH1.available_qty), 13);
  assert.equal(Number(statsH1.hold_qty), 7);
  assert.equal(calcSold(statsH1), 0);

  // A4 + A5 + Scenario 6: Edit Hold 4 -> 6, then down to 2 (partial release/reduction via PUT /api/holds/group restores 4 -> Available)
  const h1EditUp = await requestJson(server, "PUT", "/api/holds/group", {
    holdIds: [h1.body.id],
    clientName: "Hold Client 1",
    category: "Regular",
    holdDate: todayStr,
    items: [{ productName: "HOLD-A", batchNo: "0", quantity: 6 }],
  });
  assert.equal(h1EditUp.status, 200);
  const h1EditedId = h1EditUp.body.holds[0].id;
  const h1PartialRel = await requestJson(server, "PUT", "/api/holds/group", {
    holdIds: [h1EditedId],
    clientName: "Hold Client 1",
    category: "Regular",
    holdDate: todayStr,
    items: [{ productName: "HOLD-A", batchNo: "0", quantity: 2 }],
  });
  assert.equal(h1PartialRel.status, 200);
  const h1AfterPartialId = h1PartialRel.body.holds[0].id;
  statsH1 = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=HOLD-A")).body.data.find((d) => d.id === batchH1);
  assert.equal(Number(statsH1.available_qty), 15); // 20 - 2(h1) - 3(h1b) = 15
  assert.equal(Number(statsH1.hold_qty), 5);
  assert.equal(calcSold(statsH1), 0);

  // A6 + A7: Release h1AfterPartialId (2) -> Hold deleted, converted into Sale(2) + CH-(2), repeat release rejected 404
  const rel1 = await requestJson(server, "DELETE", `/api/holds/${h1AfterPartialId}`);
  assert.equal(rel1.status, 200);
  assert.ok(rel1.body.orderNo);
  assert.ok(rel1.body.challanNo);
  const rel1Repeat = await requestJson(server, "DELETE", `/api/holds/${h1AfterPartialId}`);
  assert.equal(rel1Repeat.status, 404);
  statsH1 = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=HOLD-A")).body.data.find((d) => d.id === batchH1);
  assert.equal(Number(statsH1.available_qty), 15);
  assert.equal(Number(statsH1.hold_qty), 3); // only h1b(3) remains held
  assert.equal(calcSold(statsH1), 2);

  // A9 + A10: Cancel remaining Hold h1b (3) -> restores to Available (15 -> 18), hold_qty = 0, movements & audit preserved
  assert.equal((await requestJson(server, "DELETE", `/api/holds/cancel/${h1b.body.id}`)).status, 200);
  statsH1 = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=HOLD-A")).body.data.find((d) => d.id === batchH1);
  assert.equal(Number(statsH1.available_qty), 18);
  assert.equal(Number(statsH1.hold_qty), 0);
  assert.equal(calcSold(statsH1), 2);
  const h1Movs = (await db.query("SELECT * FROM stock_movements WHERE batch_id = $1 AND stock_category = 'Hold'", [batchH1])).rows;
  assert.ok(h1Movs.some((m) => m.source_type === "hold_allocate"));
  assert.ok(h1Movs.some((m) => m.source_type === "hold_revert"));

  // A8: Reject 0, negative, missing product, unknown batch (400); exceeding available drives negative available per existing policy without inflating Sold
  for (const badHold of [
    { client_name: "Bad", product_name: "HOLD-A", quantity: 0, batch_no: "0" },
    { client_name: "Bad", product_name: "HOLD-A", quantity: -3, batch_no: "0" },
    { client_name: "Bad", product_name: "HOLD-A", quantity: null, batch_no: "0" },
    { client_name: "Bad", product_name: "HOLD-A", quantity: 2, batch_no: "NO-BATCH" },
  ]) {
    assert.equal((await requestJson(server, "POST", "/api/holds", badHold)).status, 400);
  }
  const overAvailHold = await requestJson(server, "POST", "/api/holds", {
    client_name: "OverAvailHold", product_name: "HOLD-A", quantity: 20, batch_no: "0", hold_date: todayStr,
  });
  assert.equal(overAvailHold.status, 200); // Permitted by negative-stock policy
  statsH1 = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=HOLD-A")).body.data.find((d) => d.id === batchH1);
  assert.equal(Number(statsH1.available_qty), -2);
  assert.equal(Number(statsH1.hold_qty), 20);
  assert.equal(calcSold(statsH1), 2); // Sold stayed 2!
  await requestJson(server, "DELETE", `/api/holds/cancel/${overAvailHold.body.id}`);

  // --- Groups B, C, D & Scenarios 2, 3, 4 on HOLD-B (initial 20) ---
  // Create Hold of 5 -> available = 15, hold_qty = 5, Sold = 0
  const hB = (await requestJson(server, "POST", "/api/holds", {
    client_name: "Hold B Client", product_name: "HOLD-B", category: "Regular", quantity: 5, batch_no: "0", hold_date: todayStr,
  })).body;

  // B1, B2 & Scenario 2: Order 8 succeeds using unheld stock -> available = 7, hold = 5, Sold = 8;
  // Order 10 exceeds unheld 7 -> CH=7, P=3, available = -3, hold_qty remains 5 (Hold NEVER consumed by ordinary sale!)
  const ordB1 = (await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Buyer B1", orderDate: todayStr, category: "Regular", items: [{ productName: "HOLD-B", batchNo: "0", quantity: 8, stockCategory: "Available" }],
  })).body[0];
  let statsB = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=HOLD-B")).body.data.find((d) => d.id === batchH2);
  assert.equal(Number(statsB.available_qty), 7);
  assert.equal(Number(statsB.hold_qty), 5);
  assert.equal(calcSold(statsB), 8);

  const ordB2 = (await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Buyer B2", orderDate: todayStr, category: "Regular", items: [{ productName: "HOLD-B", batchNo: "0", quantity: 10, stockCategory: "Available" }],
  })).body[0];
  const chB2List = (await db.query("SELECT * FROM challans WHERE sales_id = $1 ORDER BY challan_no", [ordB2.id])).rows;
  assert.equal(Number(chB2List.find((c) => c.challan_no.startsWith("CH-")).quantity), 7);
  assert.equal(Number(chB2List.find((c) => c.challan_no.startsWith("P-")).quantity), 3);
  statsB = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=HOLD-B")).body.data.find((d) => d.id === batchH2);
  assert.equal(Number(statsB.available_qty), -3);
  assert.equal(Number(statsB.hold_qty), 5);
  assert.equal(calcSold(statsB), 18);

  // B3, B4, B5: Edit ordB1 (8 -> 10 -> 7) while Hold exists -> hold_qty stays 5
  assert.equal(
    (await requestJson(server, "PUT", `/api/orders/group/${ordB1.order_no}`, {
      customer: "Buyer B1", date: todayStr, originalSalesIds: [ordB1.id], removedSalesIds: [],
      items: [{ salesId: ordB1.id, productName: "HOLD-B", batchNo: "0", quantity: 10, stockCategory: "Available" }],
    })).status,
    200,
  );
  assert.equal(
    (await requestJson(server, "PUT", `/api/orders/group/${ordB1.order_no}`, {
      customer: "Buyer B1", date: todayStr, originalSalesIds: [ordB1.id], removedSalesIds: [],
      items: [{ salesId: ordB1.id, productName: "HOLD-B", batchNo: "0", quantity: 7, stockCategory: "Available" }],
    })).status,
    200,
  );
  assert.equal(Number((await db.query("SELECT hold_qty FROM batches WHERE id = $1", [batchH2])).rows[0].hold_qty), 5);

  // D1-D6 & Scenario 3: Deliver CH(7) of ordB2 -> delivered=7, hold_qty stays 5; excess delivery of P(4) when only 3 eligible rejected 409!
  const chB2 = chB2List.find((c) => c.challan_no.startsWith("CH-"));
  const pB2 = chB2List.find((c) => c.challan_no.startsWith("P-"));
  assert.equal((await requestJson(server, "PUT", `/api/challans/group/${chB2.challan_no}/deliver`, { deliveryDate: todayStr })).status, 200);
  statsB = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=HOLD-B")).body.data.find((d) => d.id === batchH2);
  assert.equal(Number(statsB.hold_qty), 5);
  assert.equal(Number((await db.query("SELECT delivered_qty FROM sales WHERE id = $1", [ordB2.id])).rows[0].delivered_qty), 7);

  // C1-C5: Cancel P(3) of ordB2 -> restores +3 to Available only, hold_qty stays 5; Generate for 3 after cancel rejected 409 (hold NOT usable by Generate!)
  assert.equal((await requestJson(server, "PUT", `/api/pending-orders/group/${pB2.challan_no}/cancel`)).status, 200);
  statsB = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=HOLD-B")).body.data.find((d) => d.id === batchH2);
  assert.equal(Number(statsB.hold_qty), 5);
  assert.equal(Number(statsB.available_qty), 1); // 20 - 5 hold - 7 ordB1 - 7 delivered ordB2 = 1
  assert.equal((await requestJson(server, "POST", "/api/challans", { sales_id: ordB2.id, quantity: 3 })).status, 409);

  // Generate & generate-pending on unchallaned sale (ordered 4, pending 4) while Hold 5 exists -> works without altering Hold 5
  const ordGen = "30000000-0000-4000-8000-000000000991";
  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, cancelled_qty, status, order_date, product_id, batch_id, batch_no)
     VALUES ($1, 'ORD-HOLD-GEN', 'GenCust', 'HOLD-B', 'Regular', 4, 0, 4, 0, 'Pending', $2, $3, $4, '0')`,
    [ordGen, todayStr, prodH2, batchH2],
  );
  await db.query("UPDATE batches SET available_qty = available_qty - 4 WHERE id = $1", [batchH2]);
  assert.equal((await requestJson(server, "POST", "/api/challans/group/generate-pending", { orderNo: "ORD-HOLD-GEN", salesIds: [ordGen] })).status, 200);
  assert.equal((await requestJson(server, "POST", "/api/challans", { sales_id: ordGen, quantity: 2, status: "Pending" })).status, 409); // C3 duplicate P-
  assert.equal(Number((await db.query("SELECT hold_qty FROM batches WHERE id = $1", [batchH2])).rows[0].hold_qty), 5);

  // B6-B8 & Scenario 4: Cancel whole order ordB1 (7) while Hold 5 exists -> restores +7, hold_qty remains 5 and active holds row intact!
  assert.equal((await requestJson(server, "PUT", `/api/sales/${ordB1.id}/cancel`)).status, 200);
  assert.equal((await db.query("SELECT COUNT(*)::int AS c FROM holds WHERE id = $1", [hB.id])).rows[0].c, 1);
  assert.equal(Number((await db.query("SELECT hold_qty FROM batches WHERE id = $1", [batchH2])).rows[0].hold_qty), 5);

  // D2-D3: Over-eligible delivery check while Hold 5 exists (ordGen ordered 4, create stale 5-qty P- or test ordB2 delivered 7/7) -> 409, zero movements, hold_qty 5
  const staleChId = "40000000-0000-4000-8000-000000000991";
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled)
     VALUES ($1, 'CH-HOLD-OVER', $2, 'GenCust', 'HOLD-B', '0', 5, 'Confirmed', $3, $4, FALSE)`,
    [staleChId, ordGen, prodH2, batchH2],
  );
  const movBeforeOver = Number((await db.query("SELECT COUNT(*) FROM stock_movements")).rows[0].count);
  assert.equal((await requestJson(server, "PUT", `/api/challans/deliver/${staleChId}`)).status, 409);
  assert.equal(Number((await db.query("SELECT COUNT(*) FROM stock_movements")).rows[0].count), movBeforeOver);
  assert.equal(Number((await db.query("SELECT hold_qty FROM batches WHERE id = $1", [batchH2])).rows[0].hold_qty), 5);

  // --- Group E (Hold vs Sales Returns) & Scenario 5 on HOLD-C (initial 20) ---
  const hC = (await requestJson(server, "POST", "/api/holds", {
    client_name: "Hold C Client", product_name: "HOLD-C", category: "Regular", quantity: 5, batch_no: "0", hold_date: todayStr,
  })).body; // available 15, hold 5, Sold 0
  const sC = (await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "RetHoldCust", orderDate: todayStr, category: "Regular", items: [{ productName: "HOLD-C", batchNo: "0", quantity: 5, stockCategory: "Available" }],
  })).body[0];
  const chC = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [sC.id])).rows[0];
  await requestJson(server, "PUT", `/api/challans/group/${chC.challan_no}/deliver`, { deliveryDate: todayStr });
  // Now: available = 10, hold = 5, Sold = 5

  // E1: Independent return 3 while Hold 5 exists -> available = 13, Sold = 5, hold = 5
  const retCInd = (await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "RetHoldCust", product_name: "HOLD-C", quantity: 3, batch_no: "0", receive_date: todayStr, return_type: "independent",
  })).body;
  let statsC = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=HOLD-C")).body.data.find((d) => d.id === batchH3);
  assert.equal(Number(statsC.available_qty), 13);
  assert.equal(Number(statsC.hold_qty), 5);
  assert.equal(calcSold(statsC), 5);

  // E2: Linked return 2 on chC while Hold 5 exists -> available = 15, Sold = 3, hold = 5
  assert.equal(
    (await requestJson(server, "POST", "/api/sales-returns", {
      client_name: "RetHoldCust", product_name: "HOLD-C", quantity: 2, batch_no: "0", receive_date: todayStr, return_type: "sales_linked", challan_id: chC.id,
    })).status,
    200,
  );
  statsC = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=HOLD-C")).body.data.find((d) => d.id === batchH3);
  assert.equal(Number(statsC.available_qty), 15);
  assert.equal(Number(statsC.hold_qty), 5);
  assert.equal(calcSold(statsC), 3);

  // E3-E6: Allocate 2 from retCInd (leaves 1 indep), cancel order (restores 5 - 2 linked - 2 alloc = +1) -> available 16, Sold 0, hold 5!
  const movBeforeAllocC = Number((await db.query("SELECT COUNT(*) FROM stock_movements")).rows[0].count);
  assert.equal(
    (await requestJson(server, "POST", `/api/sales-returns/${retCInd.id}/allocate`, {
      salesId: sC.id, orderNo: sC.order_no, challanId: chC.id, allocatedQty: 2, idempotencyKey: "hold-e3-alloc2",
    })).status,
    200,
  );
  assert.equal(Number((await db.query("SELECT COUNT(*) FROM stock_movements")).rows[0].count), movBeforeAllocC);
  const cancelCRes = await requestJson(server, "PUT", `/api/sales/${sC.id}/cancel`);
  assert.equal(cancelCRes.status, 200);
  assert.equal(Number(cancelCRes.body.totalRestoredQty), 1);

  statsC = (await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=HOLD-C")).body.data.find((d) => d.id === batchH3);
  assert.equal(Number(statsC.available_qty), 16); // 20 - 5 hold + 1 remaining indep = 16
  assert.equal(Number(statsC.hold_qty), 5);
  assert.equal(calcSold(statsC), 0);

  await reconcileAllProductStocks("HOLD-C");
  const reconciledC = (await db.query("SELECT available_qty, hold_qty FROM batches WHERE id = $1", [batchH3])).rows[0];
  assert.equal(Number(reconciledC.available_qty), 16);
  assert.equal(Number(reconciledC.hold_qty), 5);
  assert.equal((await db.query("SELECT held_qty FROM holds WHERE id = $1", [hC.id])).rows[0].held_qty, 5);
});

test("PG Hold Concurrency & Transaction Safety (Group F1-F10 & Stock Scenario 8)", async () => {
  const prodId = "10000000-0000-4000-8000-000000000999";
  const batchId = "20000000-0000-4000-8000-000000000999";
  const todayStr = getIstDateString();

  await db.query("INSERT INTO products (id, name, category, status) VALUES ($1, 'HOLD-CONC', 'Regular', 'Active')", [prodId]);
  await db.query("INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status) VALUES ($1, $2, 'HOLD-CONC', 'Regular', '0', 100, 100, '2026-12-01', 'Active')", [batchId, prodId]);
  await db.query(
    `INSERT INTO stock_movements (movement_type, source_type, source_id, product_id, batch_id, stock_category, quantity, balance_before, balance_after, effective_date, notes)
     VALUES ('IN', 'batch_initial', $1::text, $2::uuid, $1::uuid, 'Available', 100, 0, 100, '2026-12-01', 'Open HOLD-CONC')`,
    [batchId, prodId],
  );

  // F1: Concurrent Hold vs Hold on same batch (+4 and +5)
  const [f1a, f1b] = await Promise.all([
    requestJson(server, "POST", "/api/holds", { client_name: "HC1", product_name: "HOLD-CONC", quantity: 4, batch_no: "0", hold_date: todayStr }),
    requestJson(server, "POST", "/api/holds", { client_name: "HC2", product_name: "HOLD-CONC", quantity: 5, batch_no: "0", hold_date: todayStr }),
  ]);
  assert.equal(f1a.status, 200);
  assert.equal(f1b.status, 200);
  let row = (await db.query("SELECT available_qty, hold_qty FROM batches WHERE id = $1", [batchId])).rows[0];
  assert.equal(Number(row.hold_qty), 9);
  assert.equal(Number(row.available_qty), 91);

  // F10: Two simultaneous releases of same Hold (f1a) -> exactly one succeeds (200), duplicate gets 404, hold_qty decremented once
  const [relA, relB] = await Promise.all([
    requestJson(server, "DELETE", `/api/holds/${f1a.body.id}`),
    requestJson(server, "DELETE", `/api/holds/${f1a.body.id}`),
  ]);
  assert.deepEqual([relA.status, relB.status].sort((a, b) => a - b), [200, 404]);
  row = (await db.query("SELECT available_qty, hold_qty FROM batches WHERE id = $1", [batchId])).rows[0];
  assert.equal(Number(row.hold_qty), 5); // only f1b(5) remains held

  // F2: Concurrent Edit vs Release on same Hold (f1b) -> no partial commits, no deadlock
  const [f2Edit, f2Rel] = await Promise.all([
    requestJson(server, "PUT", "/api/holds/group", {
      holdIds: [f1b.body.id], clientName: "HC2", category: "Regular", holdDate: todayStr,
      items: [{ productName: "HOLD-CONC", batchNo: "0", quantity: 6 }],
    }),
    requestJson(server, "DELETE", `/api/holds/${f1b.body.id}`),
  ]);
  assert.deepEqual([f2Edit.status, f2Rel.status].sort((a, b) => a - b), [200, 404]);
  // Clean up whichever won (either active edited hold of 6 -> cancel, or already released into sale)
  if (f2Edit.status === 200) {
    await requestJson(server, "DELETE", `/api/holds/cancel/${f2Edit.body.holds[0].id}`);
  }

  // Record exact baseline before F3-F9
  const baseAvail = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchId])).rows[0].available_qty);
  const baseHold = Number((await db.query("SELECT hold_qty FROM batches WHERE id = $1", [batchId])).rows[0].hold_qty);

  // F3: Concurrent Hold (3) vs Sale (7)
  const [f3Hold, f3Sale] = await Promise.all([
    requestJson(server, "POST", "/api/holds", { client_name: "F3H", product_name: "HOLD-CONC", quantity: 3, batch_no: "0", hold_date: todayStr }),
    requestJson(server, "POST", "/api/sales/bulk", { customer: "F3S", orderDate: todayStr, category: "Regular", items: [{ productName: "HOLD-CONC", batchNo: "0", quantity: 7, stockCategory: "Available" }] }),
  ]);
  assert.equal(f3Hold.status, 200);
  assert.equal(f3Sale.status, 200);
  row = (await db.query("SELECT available_qty, hold_qty FROM batches WHERE id = $1", [batchId])).rows[0];
  assert.equal(Number(row.hold_qty), baseHold + 3);
  assert.equal(Number(row.available_qty), baseAvail - 10);

  // F4: Concurrent Hold Edit (3 -> 4) vs Order Edit (7 -> 9)
  const f3SaleId = f3Sale.body[0].id;
  const [f4Hold, f4Order] = await Promise.all([
    requestJson(server, "PUT", "/api/holds/group", {
      holdIds: [f3Hold.body.id], clientName: "F3H", category: "Regular", holdDate: todayStr,
      items: [{ productName: "HOLD-CONC", batchNo: "0", quantity: 4 }],
    }),
    requestJson(server, "PUT", `/api/orders/group/${f3Sale.body[0].order_no}`, {
      customer: "F3S", date: todayStr, originalSalesIds: [f3SaleId], removedSalesIds: [],
      items: [{ salesId: f3SaleId, productName: "HOLD-CONC", batchNo: "0", quantity: 9, stockCategory: "Available" }],
    }),
  ]);
  assert.equal(f4Hold.status, 200);
  assert.equal(f4Order.status, 200);
  const activeHoldId4 = f4Hold.body.holds[0].id;
  row = (await db.query("SELECT available_qty, hold_qty FROM batches WHERE id = $1", [batchId])).rows[0];
  assert.equal(Number(row.hold_qty), baseHold + 4);
  assert.equal(Number(row.available_qty), baseAvail - 13);

  // F6 & Scenario 8: Concurrent Hold Create (+5) vs Deliver challan of f3Sale (9) -> both 200, hold_qty exact (+5)
  const f3Ch = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [f3SaleId])).rows[0];
  const [f6Hold, f6Del] = await Promise.all([
    requestJson(server, "POST", "/api/holds", { client_name: "F6H", product_name: "HOLD-CONC", quantity: 5, batch_no: "0", hold_date: todayStr }),
    requestJson(server, "PUT", `/api/challans/group/${f3Ch.challan_no}/deliver`, { deliveryDate: todayStr }),
  ]);
  assert.equal(f6Hold.status, 200);
  assert.equal(f6Del.status, 200);
  row = (await db.query("SELECT available_qty, hold_qty FROM batches WHERE id = $1", [batchId])).rows[0];
  assert.equal(Number(row.hold_qty), baseHold + 9);
  assert.equal(Number(row.available_qty), baseAvail - 18);

  // F5 & F7: Create partial sale (ordered 8, del 4, pending 4 unchallaned) -> run F5 (Hold +2 vs Generate P- 4),
  // then run F7 (Hold +3 vs Cancel P- 4)
  const f5SaleId = "30000000-0000-4000-8000-000000000999";
  await db.query(
    `INSERT INTO sales (id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, cancelled_qty, status, order_date, product_id, batch_id, batch_no)
     VALUES ($1, 'ORD-HF5', 'HF5', 'HOLD-CONC', 'Regular', 8, 4, 4, 0, 'Partial', $2, $3, $4, '0')`,
    [f5SaleId, todayStr, prodId, batchId],
  );
  await db.query(
    `INSERT INTO challans (id, challan_no, sales_id, customer, product, batch_no, quantity, status, product_id, batch_id, is_cancelled)
     VALUES ('40000000-0000-4000-8000-000000000999', 'CH-HF5', $1, 'HF5', 'HOLD-CONC', '0', 4, 'Delivered', $2, $3, FALSE)`,
    [f5SaleId, prodId, batchId],
  );
  await db.query("UPDATE batches SET available_qty = available_qty - 8 WHERE id = $1", [batchId]);
  const [f5Hold, f5Gen] = await Promise.all([
    requestJson(server, "POST", "/api/holds", { client_name: "F5H", product_name: "HOLD-CONC", quantity: 2, batch_no: "0", hold_date: todayStr }),
    requestJson(server, "POST", "/api/challans", { sales_id: f5SaleId, quantity: 4, batch_no: "0", status: "Pending" }),
  ]);
  assert.equal(f5Hold.status, 200);
  assert.equal(f5Gen.status, 200);

  const availBeforeF7 = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchId])).rows[0].available_qty);
  const holdBeforeF7 = Number((await db.query("SELECT hold_qty FROM batches WHERE id = $1", [batchId])).rows[0].hold_qty);
  const [f7Hold, f7CanP] = await Promise.all([
    requestJson(server, "POST", "/api/holds", { client_name: "F7H", product_name: "HOLD-CONC", quantity: 3, batch_no: "0", hold_date: todayStr }),
    requestJson(server, "PUT", `/api/pending-orders/group/${f5Gen.body.challan_no}/cancel`),
  ]);
  assert.equal(f7Hold.status, 200);
  assert.equal(f7CanP.status, 200);
  row = (await db.query("SELECT available_qty, hold_qty FROM batches WHERE id = $1", [batchId])).rows[0];
  assert.equal(Number(row.hold_qty), holdBeforeF7 + 3);
  assert.equal(Number(row.available_qty), availBeforeF7 + 4 - 3); // +4 from cancel P-, -3 from new hold

  // F8 & F9: Concurrent Hold (+2) vs Whole-Order Cancel (f3SaleId = 9) AND Release (activeHoldId4 = 4) vs Deliver (new CH of 5)
  const availBeforeF8 = Number(row.available_qty);
  const holdBeforeF8 = Number(row.hold_qty);
  const [f8Hold, f8CancelOrder] = await Promise.all([
    requestJson(server, "POST", "/api/holds", { client_name: "F8H", product_name: "HOLD-CONC", quantity: 2, batch_no: "0", hold_date: todayStr }),
    requestJson(server, "PUT", `/api/sales/${f3SaleId}/cancel`),
  ]);
  assert.equal(f8Hold.status, 200);
  assert.equal(f8CancelOrder.status, 200);
  row = (await db.query("SELECT available_qty, hold_qty FROM batches WHERE id = $1", [batchId])).rows[0];
  assert.equal(Number(row.hold_qty), holdBeforeF8 + 2);
  assert.equal(Number(row.available_qty), availBeforeF8 + 9 - 2);

  // F9: Concurrent Release Hold (activeHoldId4 = 4) vs Deliver an unrelated order's CH (5)
  const oF9 = (await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "F9S", orderDate: todayStr, category: "Regular", items: [{ productName: "HOLD-CONC", batchNo: "0", quantity: 5, stockCategory: "Available" }],
  })).body[0];
  const chF9 = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [oF9.id])).rows[0];
  const availBeforeF9 = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchId])).rows[0].available_qty);
  const holdBeforeF9 = Number((await db.query("SELECT hold_qty FROM batches WHERE id = $1", [batchId])).rows[0].hold_qty);
  const [f9Rel, f9Del] = await Promise.all([
    requestJson(server, "DELETE", `/api/holds/${activeHoldId4}`),
    requestJson(server, "PUT", `/api/challans/group/${chF9.challan_no}/deliver`, { deliveryDate: todayStr }),
  ]);
  assert.equal(f9Rel.status, 200);
  assert.equal(f9Del.status, 200);
  row = (await db.query("SELECT available_qty, hold_qty FROM batches WHERE id = $1", [batchId])).rows[0];
  assert.equal(Number(row.hold_qty), holdBeforeF9 - 4);
  assert.equal(Number(row.available_qty), availBeforeF9); // delivering CH- and releasing Hold into Sale leave net available_qty unchanged
});

test("PG Daily Export UI Support: manual +/- separation, hold exclusion, boundary/chained date ranges, negative stock, and historical bucket limits", async () => {
  await db.query(
    "TRUNCATE TABLE stock_movements, batch_rename_history, challans, sales_returns, sales_return_allocations, sales, purchases, holds, batches, products, clients, challan_notes, audit_logs RESTART IDENTITY CASCADE",
  );

  const todayStr = getIstDateString();
  const addDays = (baseYmd, delta) => {
    const d = new Date(`${baseYmd}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + delta);
    return d.toISOString().slice(0, 10);
  };
  const dMinus10 = addDays(todayStr, -10);
  const dMinus6 = addDays(todayStr, -6);
  const dMinus5 = addDays(todayStr, -5);
  const dMinus4 = addDays(todayStr, -4);
  const dMinus3 = addDays(todayStr, -3);
  const dMinus1 = addDays(todayStr, -1);

  // Create batch with initial 10 on dMinus10, plus purchase +5 on dMinus6 -> Opening before dMinus5 = 15
  const bRes = await requestJson(server, "POST", "/api/batches", {
    product_name: "DE-MAIN",
    category: "ACRIKA",
    batch_number: "0",
    quantity: 10,
    available_qty: 10,
    date: dMinus10,
  });
  assert.equal(bRes.status, 200);
  const bId = bRes.body.id;

  const pBeforeRes = await requestJson(server, "POST", "/api/purchases", {
    supplier_name: "SupPre",
    product_name: "DE-MAIN",
    category: "ACRIKA",
    quantity: 5,
    batch_number: "0",
    date: dMinus6,
  });
  assert.equal(pBeforeRes.status, 200);

  // On exact From Date (dMinus5): Purchase +10 (must be in Inward, NOT Opening)
  const pBoundRes = await requestJson(server, "POST", "/api/purchases", {
    supplier_name: "SupStart",
    product_name: "DE-MAIN",
    category: "ACRIKA",
    quantity: 10,
    batch_number: "0",
    date: dMinus5,
  });
  assert.equal(pBoundRes.status, 200);

  // Manual increase +4 & manual decrease -2 on dMinus3 (simulated with effective_date via PUT + movement effective_date or todayStr boundary)
  // First create sale order for 6 on dMinus3 (deducts 6 at order_date), deliver on dMinus1 (creates 0 extra movement), linked return 1 on dMinus1
  const saleRes = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "DECust",
    orderDate: dMinus3,
    category: "Regular",
    items: [{ productName: "DE-MAIN", batchNo: "0", quantity: 6, stockCategory: "Available" }],
  });
  assert.equal(saleRes.status, 200);
  const chRow = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [saleRes.body[0].id])).rows[0];
  await db.query("UPDATE challans SET quantity = 4 WHERE id = $1", [chRow.id]);
  await requestJson(server, "POST", "/api/challans", {
    sales_id: saleRes.body[0].id,
    quantity: 2,
    batch_no: "0",
    status: "Pending",
  });
  await requestJson(server, "PUT", `/api/challans/group/${chRow.challan_no}/deliver`, {
    deliveryDate: dMinus1,
  });
  const pChRow = (await db.query("SELECT * FROM challans WHERE sales_id = $1 AND challan_no LIKE 'P-%'", [saleRes.body[0].id])).rows[0];
  await requestJson(server, "PUT", `/api/pending-orders/group/${pChRow.challan_no}/cancel`);

  // Linked return of 1 on dMinus1
  await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "DECust",
    product_name: "DE-MAIN",
    quantity: 1,
    batch_no: "0",
    receive_date: dMinus1,
    return_type: "sales_linked",
    challan_id: chRow.id,
  });

  // Manual increase +4, Manual decrease -2, and Hold +3 on exact To Date (todayStr)
  let availCur = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [bId])).rows[0].available_qty);
  await requestJson(server, "PUT", `/api/batches/${bId}`, { available_qty: availCur + 4 });
  availCur += 4;
  await requestJson(server, "PUT", `/api/batches/${bId}`, { available_qty: availCur - 2 });
  await requestJson(server, "POST", "/api/holds", {
    client_name: "DEHold",
    product_name: "DE-MAIN",
    quantity: 3,
    batch_no: "0",
    hold_date: todayStr,
  });

  // Also add negative-stock product DE-NEG
  await requestJson(server, "POST", "/api/batches", {
    product_name: "DE-NEG",
    category: "ACRIKA",
    batch_number: "0",
    quantity: 2,
    available_qty: 2,
    date: dMinus10,
  });
  await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "NegCust",
    orderDate: dMinus3,
    category: "Regular",
    items: [{ productName: "DE-NEG", batchNo: "0", quantity: 5, stockCategory: "Available" }],
  });

  // Query [dMinus5, todayStr]
  const resRange = await requestJson(
    server,
    "GET",
    `/api/daily-export/ledger?startDate=${dMinus5}&endDate=${todayStr}&viewMode=product`,
  );
  assert.equal(resRange.status, 200);
  const deMain = resRange.body.items.find((i) => i.productName === "DE-MAIN");
  const deNeg = resRange.body.items.find((i) => i.productName === "DE-NEG");

  assert.equal(deMain.openingStock, 15, "Opening strictly before dMinus5 (10 + 5)");
  assert.equal(deMain.purchasedQty, 10, "Purchase on exact startDate included; manual +4 excluded");
  assert.equal(deMain.salesReturnQty, 1, "Sales return separated");
  assert.equal(deMain.cancelRestoredQty, 2, "Pending cancel restoration separated from manual");
  assert.equal(deMain.manualAddedQty, 4, "Manual increase tracked separately");
  assert.equal(deMain.salesQty, 6, "Sales deducted on order date, not delivery");
  assert.equal(deMain.manualDeductedQty, 2, "Manual decrease tracked separately from sales");
  assert.equal(deMain.totalAdditions, 10 + 1 + 2 + 4);
  assert.equal(deMain.totalSubtractions, 6 + 2);
  assert.equal(deMain.closingStockAtEnd, 15 + 17 - 8); // 24 = Avail 21 + Hold 3
  assert.equal(deMain.closingAvailableAtEnd, 21);
  assert.equal(deMain.closingHoldAtEnd, 3);
  assert.equal(deMain.discrepancy, 0);

  // Negative stock preserved accurately
  assert.equal(deNeg.closingStockAtEnd, -3);
  assert.equal(deNeg.discrepancy, 0);

  // Consecutive ranges chain: Closing[dMinus10..dMinus5] == Opening[dMinus4..todayStr]
  const part1 = await getDailyExportLedger({ startDate: dMinus10, endDate: dMinus5, viewMode: "product" });
  const part2 = await getDailyExportLedger({ startDate: dMinus4, endDate: todayStr, viewMode: "product" });
  const p1Main = part1.items.find((i) => i.productName === "DE-MAIN");
  const p2Main = part2.items.find((i) => i.productName === "DE-MAIN");
  assert.equal(p1Main.closingStockAtEnd, 25);
  assert.equal(p2Main.openingStock, p1Main.closingStockAtEnd);

  // Historical endDate (< todayStr) communicates bucket limitation cleanly
  const histLedger = await getDailyExportLedger({ startDate: dMinus10, endDate: dMinus1, viewMode: "product" });
  const histMain = histLedger.items.find((i) => i.productName === "DE-MAIN");
  assert.equal(histLedger.isHistoricalEnd, true);
  assert.equal(histMain.historicalCategoriesAvailable, false);
  assert.equal(histMain.closingStockAtEnd, 20); // through d-1: 25 - 6 (sale d-3) + 1 (return d-1) = 20; pending cancel (+2) & manual (+4 -2) occurred on todayStr
});

test("PG Opening Stock Excel Import: validation, batch 0, multi-batch, Avail/Dmg/Disp buckets, conflict & hold blocking, atomic rollback, and Daily Export purchase separation", async () => {
  await db.query(
    "TRUNCATE TABLE stock_movements, batch_rename_history, challans, sales_returns, sales_return_allocations, sales, purchases, holds, batches, products, clients, challan_notes, audit_logs RESTART IDENTITY CASCADE",
  );

  const todayStr = getIstDateString();
  const addDays = (baseYmd, delta) => {
    const d = new Date(`${baseYmd}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + delta);
    return d.toISOString().slice(0, 10);
  };
  const dMinus15 = addDays(todayStr, -15);
  const dMinus10 = addDays(todayStr, -10);
  const dMinus9 = addDays(todayStr, -9);
  const dMinus5 = addDays(todayStr, -5);
  const dMinus3 = addDays(todayStr, -3);

  // 7 & 8: Reject invalid date, fractional/negative/NaN quantities, invalid booleans, duplicate rows, conflicting categories BEFORE any writes
  const badRes = await requestJson(server, "POST", "/api/opening-stock/import", {
    rows: [
      { rowNumber: 2, productName: "  PROD-A ", category: "ACRIKA", batchNum: "0", supplier: "Sup", date: "10-12-2026", availableQty: 10, damageQty: 0, displayQty: 0, description: "", isNil: "No", isCancelled: "No" },
      { rowNumber: 3, productName: "PROD-A", category: "ACRIKA", batchNum: "0", supplier: "Sup", date: "10-12-2026", availableQty: 5, damageQty: 0, displayQty: 0, description: "", isNil: "No", isCancelled: "No" }, // dup batch
      { rowNumber: 4, productName: "PROD-A", category: "ELITE LAM", batchNum: "B2", supplier: "Sup", date: "31-02-2026", availableQty: -2, damageQty: 1.5, displayQty: "abc", description: "", isNil: "maybe", isCancelled: "No" },
    ],
  });
  assert.equal(badRes.status, 400);
  assert.ok(badRes.body.validationErrors.length >= 2);
  assert.equal(Number((await db.query("SELECT COUNT(*) FROM batches")).rows[0].count), 0);
  assert.equal(Number((await db.query("SELECT COUNT(*) FROM products")).rows[0].count), 0);
  assert.equal(Number((await db.query("SELECT COUNT(*) FROM stock_movements")).rows[0].count), 0);

  // 1-6: Atomic valid Opening Stock import across multiple products, batch 0, multiple batches of same product (1 with slash/comma), Avail + Dmg + Disp, leading/trailing whitespace
  const importPayload = [
    { rowNumber: 2, productName: "  ACR 101  ", category: "  ACRIKA  ", batchNum: "0", supplier: "Sup1", date: dMinus10, availableQty: 50, damageQty: 3, displayQty: 7, description: "Init b0", isNil: "No", isCancelled: "No" },
    { rowNumber: 3, productName: "ACR 101", category: "ACRIKA", batchNum: "S-1/A,2", supplier: "Sup1", date: dMinus10, availableQty: 20, damageQty: 0, displayQty: 0, description: "Init slash", isNil: "Yes", isCancelled: "No" },
    { rowNumber: 4, productName: "E-202", category: "ELITE LAM", batchNum: "0", supplier: "Sup2", date: dMinus10, availableQty: 30, damageQty: 1, displayQty: 2, description: "Init E", isNil: "No", isCancelled: "No" },
  ];
  const prevOk = await requestJson(server, "POST", "/api/opening-stock/preview", { rows: importPayload });
  assert.equal(prevOk.status, 200);
  assert.equal(prevOk.body.canImport, true);
  assert.equal(prevOk.body.totalProducts, 2);
  assert.equal(prevOk.body.totalBatches, 3);
  assert.equal(prevOk.body.totals.availableQty, 100);
  assert.equal(prevOk.body.totals.damageQty, 4);
  assert.equal(prevOk.body.totals.displayQty, 9);
  assert.equal(prevOk.body.totals.totalQty, 113);

  const impOk = await requestJson(server, "POST", "/api/opening-stock/import", { rows: importPayload });
  assert.equal(impOk.status, 200);
  assert.equal(impOk.body.success, true);
  assert.equal(impOk.body.totalProducts, 2);
  assert.equal(impOk.body.totalBatches, 3);

  // Zero purchases created, zero manual adjustments created; source_type strictly 'opening_stock' on dMinus10!
  assert.equal(Number((await db.query("SELECT COUNT(*) FROM purchases")).rows[0].count), 0);
  assert.equal(Number((await db.query("SELECT COUNT(*) FROM products WHERE LOWER(TRIM(name)) = 'acr 101'")).rows[0].count), 1);
  const mvsInit = (await db.query("SELECT source_type, stock_category, quantity, effective_date::text FROM stock_movements ORDER BY created_at, stock_category")).rows;
  assert.ok(mvsInit.length >= 6);
  assert.ok(mvsInit.every((m) => m.source_type === "opening_stock" && m.effective_date === dMinus10));

  // 9, 10, 11: Existing batch conflict & active hold conflict reject entire transaction cleanly (atomic rollback!)
  const acrBatch0Id = impOk.body.batches.find((b) => b.product_name === "ACR 101" && b.batch_number === "0").id;
  await requestJson(server, "POST", "/api/holds", {
    client_name: "HoldC",
    product_name: "ACR 101",
    quantity: 5,
    batch_no: "0",
    hold_date: todayStr,
  });

  // Attempt 2-row import: row 2 is brand-new FRESH-ITEM, row 3 conflicts with held ACR 101 Batch 0 -> full ROLLBACK!
  const rollbackRes = await requestJson(server, "POST", "/api/opening-stock/import", {
    rows: [
      { rowNumber: 2, productName: "FRESH-SHOULD-ROLLBACK", category: "ACRIKA", batchNum: "0", supplier: "S", date: dMinus10, availableQty: 99, damageQty: 0, displayQty: 0, description: "", isNil: "No", isCancelled: "No" },
      { rowNumber: 3, productName: "ACR 101", category: "ACRIKA", batchNum: "0", supplier: "S", date: dMinus10, availableQty: 10, damageQty: 0, displayQty: 0, description: "", isNil: "No", isCancelled: "No" },
    ],
  });
  assert.equal(rollbackRes.status, 409);
  assert.equal(rollbackRes.body.conflicts.length, 1);
  assert.equal(rollbackRes.body.conflicts[0].reasonCode, "existing_hold_conflict");
  assert.equal(Number((await db.query("SELECT COUNT(*) FROM products WHERE name = 'FRESH-SHOULD-ROLLBACK'")).rows[0].count), 0);
  assert.equal(Number((await db.query("SELECT COUNT(*) FROM batches WHERE id = $1 AND available_qty = 45 AND hold_qty = 5", [acrBatch0Id])).rows[0].count), 1);

  // 12, 13, 14, 15, 16, 17: Genuine Purchase (+20 on dMinus5) & Sale (-15 on dMinus3) on ACR 101 Batch 0
  await requestJson(server, "POST", "/api/purchases", {
    supplier_name: "RealSupplier",
    product_name: "ACR 101",
    category: "ACRIKA",
    quantity: 20,
    rate: 500,
    total_amount: 10000,
    batch_number: "0",
    date: dMinus5,
  });
  await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "RealBuyer",
    orderDate: dMinus3,
    category: "Regular",
    items: [{ productName: "ACR 101", batchNo: "0", quantity: 15, stockCategory: "Available" }],
  });

  // (a) Before opening date [dMinus15, addDays(dMinus10, -1)] -> 0
  const beforeLedger = await getDailyExportLedger({ startDate: dMinus15, endDate: addDays(dMinus10, -1), viewMode: "product_batch" });
  const acrBefore = beforeLedger.items.find((i) => i.batchId === acrBatch0Id);
  assert.equal(acrBefore.openingStock, 0);
  assert.equal(acrBefore.totalAdditions, 0);
  assert.equal(acrBefore.closingStockAtEnd, 0);

  // (b) Exact opening date [dMinus10, dMinus10] -> openingStockQty = 60, purchasedQty = 0, manualAddedQty = 0!
  const onOpenLedger = await getDailyExportLedger({ startDate: dMinus10, endDate: dMinus10, viewMode: "product_batch" });
  const acrOnOpen = onOpenLedger.items.find((i) => i.batchId === acrBatch0Id);
  assert.equal(acrOnOpen.openingStock, 0);
  assert.equal(acrOnOpen.openingStockQty, 60);
  assert.equal(acrOnOpen.purchasedQty, 0, "Opening stock must NOT inflate purchasedQty");
  assert.equal(acrOnOpen.manualAddedQty, 0, "Opening stock must NOT inflate manualAddedQty");
  assert.equal(acrOnOpen.manualDeductedQty, 0);
  assert.equal(acrOnOpen.totalAdditions, 60);
  assert.equal(acrOnOpen.closingStockAtEnd, 60);

  // (c) After opening date [dMinus9, todayStr] -> Opening = 60, Purchase Inward = 20, Sales Outward = 15, Closing = 65
  // Total Stock 65 = Available (50 - 5 hold - 15 sold + 20 purch = 50) + Hold (5) + Display (7) + Damage (3) = 65!
  const afterOpenLedger = await getDailyExportLedger({ startDate: dMinus9, endDate: todayStr, viewMode: "product_batch" });
  const acrAfter = afterOpenLedger.items.find((i) => i.batchId === acrBatch0Id);
  assert.equal(acrAfter.openingStock, 60);
  assert.equal(acrAfter.openingStockQty, 0);
  assert.equal(acrAfter.purchasedQty, 20);
  assert.equal(acrAfter.salesQty, 15);
  assert.equal(acrAfter.totalAdditions, 20);
  assert.equal(acrAfter.totalSubtractions, 15);
  assert.equal(acrAfter.closingStockAtEnd, 65);
  assert.equal(acrAfter.closingAvailableAtEnd, 50);
  assert.equal(acrAfter.closingHoldAtEnd, 5);
  assert.equal(acrAfter.currentDisplay, 7);
  assert.equal(acrAfter.currentDamage, 3);
  assert.equal(
    acrAfter.closingAvailableAtEnd + acrAfter.closingHoldAtEnd + acrAfter.currentDisplay + acrAfter.currentDamage,
    acrAfter.closingStockAtEnd,
  );
  assert.equal(acrAfter.discrepancy, 0);

  // (d) Full span [dMinus10, todayStr] Movement Details shows 'opening_stock', 'purchase', 'sale' cleanly!
  const txs = await getLedgerTransactions({ batchId: acrBatch0Id, startDate: dMinus10, endDate: todayStr });
  assert.ok(txs.some((t) => t.source === "opening_stock"));
  assert.ok(txs.some((t) => t.source === "purchase" && t.qty === 20));
  assert.ok(txs.some((t) => t.source === "sale" && t.qty === 15));
});

test("Postgres integration (Daily Export Ledger View & Batch Isolation): isolates Product vs Product+Batch, MA 338 multi-batch, holds, adjustments, negative stock, slash/comma batches, and NULL batch_id", async () => {
  await db.query(
    "TRUNCATE TABLE stock_movements, batch_rename_history, challans, sales_returns, sales_return_allocations, sales, purchases, holds, batches, products, clients, challan_notes, audit_logs RESTART IDENTITY CASCADE",
  );

  const todayStr = getIstDateString();
  const addDays = (base, delta) => {
    const dt = new Date(`${base}T00:00:00Z`);
    dt.setUTCDate(dt.getUTCDate() + delta);
    return dt.toISOString().slice(0, 10);
  };
  const dBefore = addDays(todayStr, -12);
  const dFrom = addDays(todayStr, -5);
  const dMid = addDays(todayStr, -2);

  // Import multi-batch opening stock on dFrom:
  // - MA 338 Batch "0": Available 15, Display 1 (Total 16)
  // - MA 338 Batch "MA-338-B2": Available 6, Display 2 (Total 8)
  // - E 202 Batch "0": Available 10 (Total 10) -> same batch "0" across two products!
  // - EDGE BAND 2MM: S-1/A (Avail 20) & S-2,REV (Avail 10) -> special punctuation preserved
  const importRes = await requestJson(server, "POST", "/api/opening-stock/import", {
    rows: [
      {
        rowNumber: 2,
        productName: "MA 338",
        category: "FINE TOUCH",
        batchNum: "0",
        supplier: "SUP1",
        date: dFrom,
        availableQty: 15,
        damageQty: 0,
        displayQty: 1,
        description: "",
        isNil: "No",
        isCancelled: "No",
      },
      {
        rowNumber: 3,
        productName: "MA 338",
        category: "FINE TOUCH",
        batchNum: "MA-338-B2",
        supplier: "SUP1",
        date: dFrom,
        availableQty: 6,
        damageQty: 0,
        displayQty: 2,
        description: "",
        isNil: "No",
        isCancelled: "No",
      },
      {
        rowNumber: 4,
        productName: "E 202",
        category: "ELITE LAM",
        batchNum: "0",
        supplier: "SUP2",
        date: dBefore,
        availableQty: 10,
        damageQty: 0,
        displayQty: 0,
        description: "",
        isNil: "No",
        isCancelled: "No",
      },
      {
        rowNumber: 5,
        productName: "EDGE BAND 2MM",
        category: "PVC",
        batchNum: "S-1/A",
        supplier: "SUP3",
        date: dFrom,
        availableQty: 20,
        damageQty: 0,
        displayQty: 0,
        description: "",
        isNil: "No",
        isCancelled: "No",
      },
      {
        rowNumber: 6,
        productName: "EDGE BAND 2MM",
        category: "PVC",
        batchNum: "S-2,REV",
        supplier: "SUP3",
        date: dFrom,
        availableQty: 10,
        damageQty: 0,
        displayQty: 0,
        description: "",
        isNil: "No",
        isCancelled: "No",
      },
    ],
  });
  assert.equal(importRes.status, 200);

  const maBatches = (await db.query("SELECT * FROM batches WHERE product_name = 'MA 338' ORDER BY batch_number ASC")).rows;
  const maBatch0 = maBatches.find((b) => b.batch_number === "0");
  const maBatchB2 = maBatches.find((b) => b.batch_number === "MA-338-B2");
  const e202Batch0 = (await db.query("SELECT * FROM batches WHERE product_name = 'E 202'")).rows[0];
  assert.ok(maBatch0 && maBatchB2 && e202Batch0);

  // Add operations within [dFrom, todayStr]:
  // 1) Purchase +4 on MA 338 Batch MA-338-B2 (dMid)
  await requestJson(server, "POST", "/api/purchases", {
    supplier_name: "SUP1",
    product_name: "MA 338",
    category: "FINE TOUCH",
    quantity: 4,
    rate: 100,
    total_amount: 400,
    batch_number: "MA-338-B2",
    date: dMid,
  });
  // 2) Sale -2 on MA 338 Batch "0" (dMid)
  await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "CustA",
    orderDate: dMid,
    category: "Regular",
    items: [{ productName: "MA 338", batchNo: "0", quantity: 2, stockCategory: "Available" }],
  });
  // 3) Allocate a Hold on MA 338 Batch MA-338-B2 (held 3 -> total stock conserved!)
  const holdRes = await requestJson(server, "POST", "/api/holds", {
    client_name: "CustHold",
    product_name: "MA 338",
    batch_no: "MA-338-B2",
    quantity: 3,
    hold_date: dMid,
  });
  assert.equal(holdRes.status, 200);

  // 4) Negative-stock Sale on E 202 Batch "0": opening = 10 on dBefore, sell 14 on dMid -> Closing = -4!
  await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "CustNeg",
    orderDate: dMid,
    category: "Regular",
    items: [{ productName: "E 202", batchNo: "0", quantity: 14, stockCategory: "Available" }],
  });
  // Future sale on dFuture on E 202 (after To Date = todayStr) must NOT affect [dFrom, todayStr] inward/outward,
  // wait: let's add a future Purchase on dFuture only? No, keep discrepancy = 0 on todayStr!
  // Check E 202 opening & closing before future mutation, and verify search & NULL batch_id separately.

  // 1) Product vs Product + Batch API on [dFrom, todayStr]
  const prodRes = await requestJson(
    server,
    "GET",
    `/api/daily-export/ledger?startDate=${dFrom}&endDate=${todayStr}&viewMode=product`,
  );
  assert.equal(prodRes.status, 200);
  const maProd = prodRes.body.items.find((i) => i.productName === "MA 338");
  assert.equal(maProd.batchCount, 2);
  assert.deepEqual(maProd.batchNumbers, ["0", "MA-338-B2"]);
  assert.equal(maProd.batchNo, "All Batches (2)");
  assert.equal(maProd.openingStock, 0);
  // Batch 0: +16 open -2 sale = 14 (Avail 13, Disp 1); Batch B2: +8 open +4 purch = 12 (Avail 7, Hold 3, Disp 2)
  // Product Total: Inward = 16+8+4 = 28, Outward = 2, Closing = 26 (Avail 20, Hold 3, Disp 3, Dmg 0)
  assert.equal(maProd.totalAdditions, 28);
  assert.equal(maProd.totalSubtractions, 2);
  assert.equal(maProd.closingStockAtEnd, 26);
  assert.equal(maProd.closingAvailableAtEnd, 20);
  assert.equal(maProd.closingHoldAtEnd, 3);
  assert.equal(maProd.currentDisplay, 3);
  assert.equal(maProd.discrepancy, 0);
  assert.deepEqual(
    maProd.movementSummary.map((m) => ({
      batchNo: m.batchNo,
      stockCategory: m.stockCategory,
      addQty: m.addQty,
      subQty: m.subQty,
    })),
    [
      { batchNo: "0", stockCategory: "Available", addQty: 15, subQty: 2 },
      { batchNo: "0", stockCategory: "Display", addQty: 1, subQty: 0 },
      { batchNo: "MA-338-B2", stockCategory: "Available", addQty: 10, subQty: 0 },
      { batchNo: "MA-338-B2", stockCategory: "Display", addQty: 2, subQty: 0 },
    ],
  );

  const e202Prod = prodRes.body.items.find((i) => i.productName === "E 202");
  assert.equal(e202Prod.openingStock, 10, "Opening Stock before dFrom must equal 10");
  assert.equal(e202Prod.totalAdditions, 0);
  assert.equal(e202Prod.totalSubtractions, 14);
  assert.equal(e202Prod.closingStockAtEnd, -4, "Legitimate negative stock preserved");
  assert.equal(e202Prod.discrepancy, 0);
  assert.deepEqual(
    e202Prod.movementSummary.map((m) => ({
      batchNo: m.batchNo,
      stockCategory: m.stockCategory,
      addQty: m.addQty,
      subQty: m.subQty,
    })),
    [{ batchNo: "0", stockCategory: "Available", addQty: 0, subQty: 14 }],
  );

  // Empty period range returns empty movementSummary cleanly without altering opening/closing
  const dFutureOnly = addDays(todayStr, 5);
  const emptyPeriodRes = await requestJson(
    server,
    "GET",
    `/api/daily-export/ledger?startDate=${dFutureOnly}&endDate=${dFutureOnly}&viewMode=product_batch`,
  );
  assert.equal(emptyPeriodRes.status, 200);
  const emptyMaB2 = emptyPeriodRes.body.items.find((i) => i.batchId === maBatchB2.id);
  assert.deepEqual(emptyMaB2.movementSummary, []);
  assert.equal(emptyMaB2.openingStock, 12);
  assert.equal(emptyMaB2.closingStockAtEnd, 12);

  // 2) Product + Batch API strictly isolates MA 338 Batch 0 vs Batch MA-338-B2 and E 202 Batch 0
  const pbRes = await requestJson(
    server,
    "GET",
    `/api/daily-export/ledger?startDate=${dFrom}&endDate=${todayStr}&viewMode=product_batch`,
  );
  assert.equal(pbRes.status, 200);
  const pbMa0 = pbRes.body.items.find((i) => i.batchId === maBatch0.id);
  const pbMaB2 = pbRes.body.items.find((i) => i.batchId === maBatchB2.id);
  const pbE202 = pbRes.body.items.find((i) => i.batchId === e202Batch0.id);
  const pbEdgeSlash = pbRes.body.items.find((i) => i.batchNo === "S-1/A");
  const pbEdgeComma = pbRes.body.items.find((i) => i.batchNo === "S-2,REV");
  assert.ok(pbMa0 && pbMaB2 && pbE202 && pbEdgeSlash && pbEdgeComma);

  assert.equal(pbMa0.totalAdditions, 16);
  assert.equal(pbMa0.totalSubtractions, 2);
  assert.equal(pbMa0.closingStockAtEnd, 14);
  assert.equal(pbMa0.discrepancy, 0);
  assert.deepEqual(
    pbMa0.movementSummary.map((m) => ({
      batchNo: m.batchNo,
      stockCategory: m.stockCategory,
      addQty: m.addQty,
      subQty: m.subQty,
    })),
    [
      { batchNo: "0", stockCategory: "Available", addQty: 15, subQty: 2 },
      { batchNo: "0", stockCategory: "Display", addQty: 1, subQty: 0 },
    ],
  );

  assert.equal(pbMaB2.totalAdditions, 12);
  assert.equal(pbMaB2.totalSubtractions, 0);
  assert.equal(pbMaB2.closingStockAtEnd, 12);
  assert.equal(pbMaB2.closingHoldAtEnd, 3);
  assert.equal(pbMaB2.closingAvailableAtEnd, 7);
  assert.equal(pbMaB2.currentDisplay, 2);
  assert.equal(pbMaB2.discrepancy, 0);
  assert.deepEqual(
    pbMaB2.movementSummary.map((m) => ({
      batchNo: m.batchNo,
      stockCategory: m.stockCategory,
      addQty: m.addQty,
      subQty: m.subQty,
    })),
    [
      { batchNo: "MA-338-B2", stockCategory: "Available", addQty: 10, subQty: 0 },
      { batchNo: "MA-338-B2", stockCategory: "Display", addQty: 2, subQty: 0 },
    ],
  );

  // 3) Transactions endpoint strictly isolates each batch_id and exposes batchNo + stockCategory on Product view
  const txProdRes = await requestJson(
    server,
    "GET",
    `/api/daily-export/ledger/transactions?productId=${maProd.productId}&startDate=${dFrom}&endDate=${todayStr}`,
  );
  assert.equal(txProdRes.status, 200);
  assert.ok(txProdRes.body.some((x) => x.batchNo === "0" && x.stockCategory === "Display" && x.qty === 1));
  assert.ok(txProdRes.body.some((x) => x.batchNo === "MA-338-B2" && x.source === "purchase" && x.qty === 4));
  assert.ok(!txProdRes.body.some((x) => x.productName === "E 202"));

  const txB2Res = await requestJson(
    server,
    "GET",
    `/api/daily-export/ledger/transactions?batchId=${maBatchB2.id}&startDate=${dFrom}&endDate=${todayStr}`,
  );
  assert.equal(txB2Res.status, 200);
  assert.ok(txB2Res.body.every((x) => x.batchId === maBatchB2.id && x.batchNo === "MA-338-B2"));
  assert.ok(!txB2Res.body.some((x) => x.batchNo === "0"));

  // 4) Search endpoint for comma batch "S-2,REV" returns only S-2,REV in product_batch
  const searchCommaRes = await requestJson(
    server,
    "GET",
    `/api/daily-export/ledger?startDate=${dFrom}&endDate=${todayStr}&viewMode=product_batch&search=${encodeURIComponent("S-2,REV")}`,
  );
  assert.equal(searchCommaRes.body.items.length, 1);
  assert.equal(searchCommaRes.body.items[0].batchNo, "S-2,REV");

  // 5) NULL batch_id legacy row stays isolated as Unresolved and NEVER merges into real Batch "0"
  await db.query(
    `INSERT INTO sales_returns (id, product_id, product_name, batch_no, quantity, receive_date, client_name, return_type)
     VALUES (gen_random_uuid(), $1, 'MA 338', '0', 5, $2::date, 'LegacyUnresolved', 'legacy_unallocated')`,
    [maProd.productId, dMid],
  );
  const pbUnres = await requestJson(
    server,
    "GET",
    `/api/daily-export/ledger?startDate=${dFrom}&endDate=${todayStr}&viewMode=product_batch`,
  );
  const realBatch0After = pbUnres.body.items.find((i) => i.batchId === maBatch0.id);
  const unresolvedRow = pbUnres.body.items.find(
    (i) => i.productId === maProd.productId && i.isUnresolved === true,
  );
  assert.equal(realBatch0After.totalAdditions, 16, "Real Batch 0 must NOT absorb NULL batch_id movements");
  assert.ok(unresolvedRow, "NULL batch_id row must remain separate with isUnresolved=true");
  assert.match(unresolvedRow.batchNo, /\(Unresolved\)/);
  assert.equal(unresolvedRow.totalAdditions, 5);

  const txBatch0Only = await requestJson(
    server,
    "GET",
    `/api/daily-export/ledger/transactions?batchId=${maBatch0.id}&startDate=${dFrom}&endDate=${todayStr}`,
  );
  assert.ok(!txBatch0Only.body.some((x) => x.qty === 5 && x.source === "sales_return"));

  const txUnresOnly = await requestJson(
    server,
    "GET",
    `/api/daily-export/ledger/transactions?productId=${maProd.productId}&batchNo=${encodeURIComponent(unresolvedRow.batchNo)}&unresolvedOnly=true&startDate=${dFrom}&endDate=${todayStr}`,
  );
  assert.equal(txUnresOnly.status, 200);
  assert.equal(txUnresOnly.body.length, 1);
  assert.equal(txUnresOnly.body[0].qty, 5);
  assert.equal(txUnresOnly.body[0].batchId, null);

  // 6) Duplicate batch numbers on same product: two distinct batches sharing batch_number='0' stay distinct by batch_id
  const dupProdRes = await db.query(
    `INSERT INTO products (id, name, category, status) VALUES (gen_random_uuid(), 'DUP-BATCH-PROD', 'ACRIKA', 'Active') RETURNING id`,
  );
  const dupProdId = dupProdRes.rows[0].id;
  const dupB1 = (
    await db.query(
      `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status)
       VALUES (gen_random_uuid(), $1, 'DUP-BATCH-PROD', 'ACRIKA', '0', 10, 10, $2::date, 'Active') RETURNING id`,
      [dupProdId, dFrom],
    )
  ).rows[0].id;
  const dupB2 = (
    await db.query(
      `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status)
       VALUES (gen_random_uuid(), $1, 'DUP-BATCH-PROD', 'ACRIKA', '0', 5, 3, $2::date, 'Active') RETURNING id`,
      [dupProdId, dMid],
    )
  ).rows[0].id;
  await db.query(
    `INSERT INTO stock_movements (id, product_id, batch_id, movement_type, source_type, source_id, stock_category, quantity, balance_before, balance_after, effective_date, notes)
     VALUES
       (gen_random_uuid(), $1, $2::uuid, 'IN', 'opening_stock', $2::text, 'Available', 10, 0, 10, $4::date, 'Dup lot 1 open'),
       (gen_random_uuid(), $1, $3::uuid, 'IN', 'opening_stock', $3::text, 'Available', 5, 0, 5, $5::date, 'Dup lot 2 open'),
       (gen_random_uuid(), $1, $3::uuid, 'OUT', 'sale_create', gen_random_uuid()::text, 'Available', 2, 5, 3, $5::date, 'Dup lot 2 sale')`,
    [dupProdId, dupB1, dupB2, dFrom, dMid],
  );

  const dupProdLedger = await requestJson(
    server,
    "GET",
    `/api/daily-export/ledger?startDate=${dFrom}&endDate=${todayStr}&viewMode=product`,
  );
  const dupProdRow = dupProdLedger.body.items.find((i) => i.productId === dupProdId);
  assert.equal(dupProdRow.batchCount, 2);
  assert.equal(dupProdRow.openingStock, 0);
  assert.equal(dupProdRow.totalAdditions, 15);
  assert.equal(dupProdRow.totalSubtractions, 2);
  assert.equal(dupProdRow.netChange, 13);
  assert.equal(dupProdRow.closingStockAtEnd, 13);
  assert.equal(dupProdRow.discrepancy, 0);
  // Product view movementSummary retains BOTH batch_ids separately instead of merging under MAX(batch_id)
  const sortedSummaryById = [...dupProdRow.movementSummary].sort((a, b) =>
    String(a.batchId).localeCompare(String(b.batchId)),
  );
  const expectedById = [
    { batchId: dupB1, batchNo: "0", stockCategory: "Available", addQty: 10, subQty: 0 },
    { batchId: dupB2, batchNo: "0", stockCategory: "Available", addQty: 5, subQty: 2 },
  ].sort((a, b) => a.batchId.localeCompare(b.batchId));
  assert.deepEqual(sortedSummaryById, expectedById);

  const dupPbLedger = await requestJson(
    server,
    "GET",
    `/api/daily-export/ledger?startDate=${dFrom}&endDate=${todayStr}&viewMode=product_batch`,
  );
  const dupRow1 = dupPbLedger.body.items.find((i) => i.batchId === dupB1);
  const dupRow2 = dupPbLedger.body.items.find((i) => i.batchId === dupB2);
  assert.equal(dupRow1.totalAdditions, 10);
  assert.equal(dupRow1.totalSubtractions, 0);
  assert.equal(dupRow1.closingStockAtEnd, 10);
  assert.equal(dupRow1.discrepancy, 0);
  assert.equal(dupRow2.totalAdditions, 5);
  assert.equal(dupRow2.totalSubtractions, 2);
  assert.equal(dupRow2.closingStockAtEnd, 3);
  assert.equal(dupRow2.discrepancy, 0);
});

test("PG Sales Return Edit: all 9 business cases, Daily Export reconciliation, idempotency, guards, and concurrency", async () => {
  const d1 = "2026-12-26";
  const d2 = "2026-12-28";
  const todayStr = getIstDateString();

  // Seed isolated products + batches
  const prodInd = (
    await db.query(
      `INSERT INTO products (id, name, category, status)
       VALUES (gen_random_uuid(), 'SR-EDIT-IND', 'ACRIKA', 'Active') RETURNING id`,
    )
  ).rows[0].id;
  const prodAlt = (
    await db.query(
      `INSERT INTO products (id, name, category, status)
       VALUES (gen_random_uuid(), 'SR-EDIT-ALT', 'ACRIKA', 'Active') RETURNING id`,
    )
  ).rows[0].id;

  const bInd0 = (
    await db.query(
      `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status)
       VALUES (gen_random_uuid(), $1, 'SR-EDIT-IND', 'ACRIKA', '0', 10, 10, $2::date, 'Active') RETURNING id`,
      [prodInd, d1],
    )
  ).rows[0].id;
  const bIndS9 = (
    await db.query(
      `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status)
       VALUES (gen_random_uuid(), $1, 'SR-EDIT-IND', 'ACRIKA', 'S-9', 10, 10, $2::date, 'Active') RETURNING id`,
      [prodInd, d1],
    )
  ).rows[0].id;
  const bAlt0 = (
    await db.query(
      `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status)
       VALUES (gen_random_uuid(), $1, 'SR-EDIT-ALT', 'ACRIKA', '0', 20, 20, $2::date, 'Active') RETURNING id`,
      [prodAlt, d1],
    )
  ).rows[0].id;

  await db.query(
    `INSERT INTO stock_movements (id, product_id, batch_id, movement_type, source_type, source_id, stock_category, quantity, balance_before, balance_after, effective_date, notes)
     VALUES
       (gen_random_uuid(), $1, $2::uuid, 'IN', 'opening_stock', $2::text, 'Available', 10, 0, 10, $5::date, 'Open IND 0'),
       (gen_random_uuid(), $1, $3::uuid, 'IN', 'opening_stock', $3::text, 'Available', 10, 0, 10, $5::date, 'Open IND S-9'),
       (gen_random_uuid(), $4, $6::uuid, 'IN', 'opening_stock', $6::text, 'Available', 20, 0, 20, $5::date, 'Open ALT 0')`,
    [prodInd, bInd0, bIndS9, prodAlt, d1, bAlt0],
  );

  // Case 1 & 2: Independent return create (5) -> edit up (5 -> 8) -> edit down (8 -> 3)
  const indCreate = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Edit Audit Client",
    product_name: "SR-EDIT-IND",
    batch_no: "0",
    quantity: 5,
    receive_date: d2,
    return_type: "independent",
    notes: "case1-2",
  });
  assert.equal(indCreate.status, 200);
  const retIndId = indCreate.body.id;

  const indUp = await requestJson(server, "PUT", `/api/sales-returns/${retIndId}`, {
    quantity: 8,
    edit_idempotency_key: "key-ind-up-1",
  });
  assert.equal(indUp.status, 200);
  const qtyOnlyRevMov = (
    await db.query(
      `SELECT notes, effective_date::text FROM stock_movements
       WHERE idempotency_key LIKE 'sales_return_edit:key-ind-up-1:rev:%'`,
    )
  ).rows[0];
  assert.equal(
    qtyOnlyRevMov.notes,
    `Reverted sales return ${retIndId} before edit (updated Qty: 8)`,
  );
  assert.equal(qtyOnlyRevMov.effective_date, d2);
  // Idempotent replay with same key must NOT mutate stock twice
  const indUpReplay = await requestJson(server, "PUT", `/api/sales-returns/${retIndId}`, {
    quantity: 8,
    edit_idempotency_key: "key-ind-up-1",
  });
  assert.equal(indUpReplay.status, 200);

  const batchAfterUp = await requestJson(server, "GET", "/api/batches?page=1&limit=20&search=SR-EDIT-IND");
  const rowInd0Up = batchAfterUp.body.data.find((b) => b.id === bInd0);
  assert.equal(Number(rowInd0Up.available_qty), 18);
  assert.equal(Number(rowInd0Up.independent_returned_qty), 8);
  assert.equal(
    Math.max(0, Number(rowInd0Up.quantity) + Number(rowInd0Up.independent_returned_qty) - Number(rowInd0Up.available_qty)),
    0,
  );

  const ledgerAfterUp = await getDailyExportLedger({
    startDate: d1,
    endDate: todayStr,
    viewMode: "product_batch",
  });
  const ledInd0Up = ledgerAfterUp.items.find((i) => i.batchId === bInd0);
  assert.equal(ledInd0Up.openingStockQty, 10);
  assert.equal(ledInd0Up.salesReturnQty, 8);
  assert.equal(ledInd0Up.otherAdjustmentSubQty, 0);
  assert.equal(ledInd0Up.closingStockAtEnd, 18);
  assert.equal(ledInd0Up.discrepancy, 0);

  const indDown = await requestJson(server, "PUT", `/api/sales-returns/${retIndId}`, {
    quantity: 3,
    edit_idempotency_key: "key-ind-down-1",
  });
  assert.equal(indDown.status, 200);
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [bInd0])).rows[0].available_qty), 13);

  const ledgerAfterDown = await getDailyExportLedger({
    startDate: d1,
    endDate: todayStr,
    viewMode: "product_batch",
  });
  const ledInd0Down = ledgerAfterDown.items.find((i) => i.batchId === bInd0);
  assert.equal(ledInd0Down.salesReturnQty, 3);
  assert.equal(ledInd0Down.otherAdjustmentSubQty, 0);
  assert.equal(ledInd0Down.closingStockAtEnd, 13);
  assert.equal(ledInd0Down.discrepancy, 0);

  // Case 8: Date change (2026-12-28 -> 2026-12-26) on post-cutover return with unchanged qty moves ledger date cleanly
  const dateEditRes = await requestJson(server, "PUT", `/api/sales-returns/${retIndId}`, {
    quantity: 3,
    receive_date: d1,
    edit_idempotency_key: "key-ind-date-1",
  });
  assert.equal(dateEditRes.status, 200);
  const dateMoveRevMov = (
    await db.query(
      `SELECT notes, effective_date::text FROM stock_movements
       WHERE idempotency_key LIKE 'sales_return_edit:key-ind-date-1:rev:%'`,
    )
  ).rows[0];
  assert.equal(
    dateMoveRevMov.notes,
    `Reverted sales return ${retIndId} before edit (moved to ${d1}, Qty: 3)`,
  );
  assert.equal(dateMoveRevMov.effective_date, d2);
  const txOnD2 = await getLedgerTransactions({
    startDate: d2,
    endDate: d2,
    batchId: bInd0,
    productId: prodInd,
  });
  const movedTxDesc = txOnD2.find((t) => t.type === "Subtraction" && Number(t.qty) === 3);
  assert.equal(
    movedTxDesc?.description,
    `Reverted sales return ${retIndId} before edit (moved to ${d1}, Qty: 3)`,
  );
  // Physical available unchanged at 13
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [bInd0])).rows[0].available_qty), 13);
  const ledgerOnD1 = await getDailyExportLedger({ startDate: d1, endDate: d1, viewMode: "product_batch" });
  const rowD1 = ledgerOnD1.items.find((i) => i.batchId === bInd0);
  assert.equal(rowD1.openingStockQty, 10);
  assert.equal(rowD1.salesReturnQty, 3);
  assert.equal(rowD1.closingStockAtEnd, 13);
  assert.equal(rowD1.discrepancy, 0);

  const ledgerOnD2 = await getDailyExportLedger({ startDate: d2, endDate: d2, viewMode: "product_batch" });
  const rowD2 = ledgerOnD2.items.find((i) => i.batchId === bInd0);
  assert.equal(rowD2.openingStock, 13);
  assert.equal(rowD2.salesReturnQty, 0);
  assert.equal(rowD2.otherAdjustmentSubQty, 0);
  assert.equal(rowD2.closingStockAtEnd, 13);
  assert.equal(rowD2.discrepancy, 0);

  // Case 6 + validation guards: Reject non-existent product/batch, fractional qty, zero/negative qty
  assert.equal((await requestJson(server, "PUT", `/api/sales-returns/${retIndId}`, { quantity: 1.5 })).status, 400);
  assert.equal((await requestJson(server, "PUT", `/api/sales-returns/${retIndId}`, { quantity: 0 })).status, 400);
  assert.equal(
    (await requestJson(server, "PUT", `/api/sales-returns/${retIndId}`, {
      quantity: 3,
      product_name: "NON-EXISTENT-PHANTOM",
      batch_no: "0",
    })).status,
    409,
  );
  // Product/batch immutability guard: PUT must reject changing product or batch (409); user must Cancel & re-create
  const batchSwitchRes = await requestJson(server, "PUT", `/api/sales-returns/${retIndId}`, {
    product_name: "SR-EDIT-IND",
    batch_no: "S-9",
    batch_id: bIndS9,
    quantity: 4,
    receive_date: d1,
  });
  assert.equal(batchSwitchRes.status, 409);
  const prodSwitchRes = await requestJson(server, "PUT", `/api/sales-returns/${retIndId}`, {
    product_name: "SR-EDIT-ALT",
    batch_no: "0",
    quantity: 4,
    receive_date: d1,
  });
  assert.equal(prodSwitchRes.status, 409);

  // Cancel retIndId (qty 3 on bInd0) -> bInd0 returns to 10; then create new return on S-9 (qty 4) -> bIndS9 becomes 14
  const cancelRetInd = await requestJson(server, "POST", `/api/sales-returns/${retIndId}/cancel`, {
    cancelDate: d2,
    notes: "Wrong batch, re-creating on S-9",
  });
  assert.equal(cancelRetInd.status, 200);
  assert.equal(cancelRetInd.body.salesReturn.status, "Cancelled");
  const createOnS9 = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Edit Audit Client",
    product_name: "SR-EDIT-IND",
    batch_no: "S-9",
    quantity: 4,
    receive_date: d1,
    return_type: "independent",
  });
  assert.equal(createOnS9.status, 200);
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [bInd0])).rows[0].available_qty), 10);
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [bIndS9])).rows[0].available_qty), 14);
  const ledgerSwitch = await getDailyExportLedger({ startDate: d1, endDate: todayStr, viewMode: "product_batch" });
  assert.equal(ledgerSwitch.items.find((i) => i.batchId === bInd0).closingStockAtEnd, 10);
  assert.equal(ledgerSwitch.items.find((i) => i.batchId === bInd0).salesReturnQty, 0);
  assert.equal(ledgerSwitch.items.find((i) => i.batchId === bIndS9).closingStockAtEnd, 14);
  assert.equal(ledgerSwitch.items.find((i) => i.batchId === bIndS9).salesReturnQty, 4);

  // Case 3, 4, 5 & Cancellation restoration:
  // Sell 10 of SR-EDIT-ALT (avail 20 -> 10), deliver challan, create independent return of 2, switch to sales_linked on challan, edit 2 -> 6, reject 11 (>10), edit 6 -> 4, then cancel order!
  const saleAltRes = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "Link Switch Client",
    orderDate: d2,
    category: "Regular",
    items: [{ productName: "SR-EDIT-ALT", batchNo: "0", quantity: 10, stockCategory: "Available" }],
  });
  assert.equal(saleAltRes.status, 200);
  const saleAlt = saleAltRes.body[0];
  const chAlt = (await db.query("SELECT id FROM challans WHERE sales_id = $1", [saleAlt.id])).rows[0];
  assert.equal((await requestJson(server, "PUT", `/api/challans/deliver/${chAlt.id}`, { deliveredQty: 10 })).status, 200);

  const retSwitchCreate = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Link Switch Client",
    product_name: "SR-EDIT-ALT",
    batch_no: "0",
    quantity: 2,
    receive_date: d2,
    return_type: "independent",
  });
  assert.equal(retSwitchCreate.status, 200);
  const retSwitchId = retSwitchCreate.body.id;

  // Switch independent -> sales_linked (same qty=2, product/batch unchanged -> metadata switch, no extra stock movement)
  const switchToLinked = await requestJson(server, "PUT", `/api/sales-returns/${retSwitchId}`, {
    return_type: "sales_linked",
    challan_id: chAlt.id,
    sales_id: saleAlt.id,
    quantity: 2,
  });
  assert.equal(switchToLinked.status, 200);
  assert.equal(switchToLinked.body.return_type, "sales_linked");
  assert.equal(switchToLinked.body.challan_id, chAlt.id);

  // Exceed challan qty (11 > 10) -> 409
  assert.equal(
    (await requestJson(server, "PUT", `/api/sales-returns/${retSwitchId}`, {
      return_type: "sales_linked",
      challan_id: chAlt.id,
      quantity: 11,
    })).status,
    409,
  );

  // Edit linked qty 2 -> 6 -> 4 => Stock List Sold = 10 - 4 = 6, Available = 14
  assert.equal(
    (await requestJson(server, "PUT", `/api/sales-returns/${retSwitchId}`, {
      return_type: "sales_linked",
      challan_id: chAlt.id,
      quantity: 6,
    })).status,
    200,
  );
  assert.equal(
    (await requestJson(server, "PUT", `/api/sales-returns/${retSwitchId}`, {
      return_type: "sales_linked",
      challan_id: chAlt.id,
      quantity: 4,
    })).status,
    200,
  );
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [bAlt0])).rows[0].available_qty), 14);

  // Cancel order => must restore ONLY 10 - 4 = 6 (bringing SR-EDIT-ALT back to 20, Sold = 0)
  const cancelAltRes = await requestJson(server, "PUT", `/api/orders/group/${saleAlt.order_no}/cancel`, {
    cancelDate: todayStr,
    notes: "Cancel after linked edit",
  });
  assert.equal(cancelAltRes.status, 200);
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [bAlt0])).rows[0].available_qty), 20);
  // Once challan is cancelled, editing linked return qty -> 409
  assert.equal(
    (await requestJson(server, "PUT", `/api/sales-returns/${retSwitchId}`, { quantity: 5 })).status,
    409,
  );

  // Case 7: Multi-product return submission (edit 1 item leaves sibling untouched)
  const bulkRet1 = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Bulk Edit Client",
    product_name: "SR-EDIT-IND",
    batch_no: "0",
    quantity: 2,
    receive_date: todayStr,
    return_type: "independent",
    idempotency_key: "retgrp:bulk-edit-test-1:0",
  });
  const bulkRet2 = await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Bulk Edit Client",
    product_name: "SR-EDIT-ALT",
    batch_no: "0",
    quantity: 3,
    receive_date: todayStr,
    return_type: "independent",
    idempotency_key: "retgrp:bulk-edit-test-1:1",
  });
  assert.equal(bulkRet1.status, 200);
  assert.equal(bulkRet2.status, 200);
  const bItem1 = bulkRet1.body;
  const bItem2 = bulkRet2.body;
  const editItem1 = await requestJson(server, "PUT", `/api/sales-returns/${bItem1.id}`, { quantity: 5 });
  assert.equal(editItem1.status, 200);
  const dbItem2 = (await db.query("SELECT quantity FROM sales_returns WHERE id = $1", [bItem2.id])).rows[0];
  assert.equal(Number(dbItem2.quantity), 3);
  // IND batch 0 was 10 + 5 = 15, ALT batch 0 was 20 + 3 = 23
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [bInd0])).rows[0].available_qty), 15);
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [bAlt0])).rows[0].available_qty), 23);

  // Duplicate visible batch numbers on same product: qty edit must NOT wipe batch_id to NULL
  const dupSrProdId = (
    await db.query(
      `INSERT INTO products (id, name, category, status)
       VALUES (gen_random_uuid(), 'SR-DUP-BATCH-PROD', 'ACRIKA', 'Active') RETURNING id`,
    )
  ).rows[0].id;
  const dupSrB1 = (
    await db.query(
      `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status)
       VALUES (gen_random_uuid(), $1, 'SR-DUP-BATCH-PROD', 'ACRIKA', '0', 10, 10, $2::date, 'Active') RETURNING id`,
      [dupSrProdId, d1],
    )
  ).rows[0].id;
  const dupSrB2 = (
    await db.query(
      `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status)
       VALUES (gen_random_uuid(), $1, 'SR-DUP-BATCH-PROD', 'ACRIKA', '0', 10, 10, $2::date, 'Active') RETURNING id`,
      [dupSrProdId, d2],
    )
  ).rows[0].id;
  const dupRetRow = (
    await db.query(
      `INSERT INTO sales_returns (product_id, batch_id, return_type, client_name, receive_date, product_name, quantity, batch_no)
       VALUES ($1, $2, 'independent', 'Dup Batch Client', $3::date, 'SR-DUP-BATCH-PROD', 2, '0') RETURNING id`,
      [dupSrProdId, dupSrB2, d2],
    )
  ).rows[0];
  await db.query("UPDATE batches SET available_qty = available_qty + 2 WHERE id = $1", [dupSrB2]);
  const dupRetEdit = await requestJson(server, "PUT", `/api/sales-returns/${dupRetRow.id}`, {
    quantity: 4,
    receive_date: d2,
  });
  assert.equal(dupRetEdit.status, 200);
  assert.equal(dupRetEdit.body.batch_id, dupSrB2);
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [dupSrB2])).rows[0].available_qty), 14);
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [dupSrB1])).rows[0].available_qty), 10);

  // Concurrent PUT /api/sales-returns/:id serializes cleanly without deadlock or stock drift
  const [cEdit1, cEdit2] = await Promise.all([
    requestJson(server, "PUT", `/api/sales-returns/${bItem2.id}`, { quantity: 6 }),
    requestJson(server, "PUT", `/api/sales-returns/${bItem2.id}`, { quantity: 7 }),
  ]);
  assert.equal(cEdit1.status, 200);
  assert.equal(cEdit2.status, 200);
  const finalRet2Qty = Number((await db.query("SELECT quantity FROM sales_returns WHERE id = $1", [bItem2.id])).rows[0].quantity);
  const finalAltAvail = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [bAlt0])).rows[0].available_qty);
  assert.equal(finalAltAvail, 20 + finalRet2Qty);
});

test("PG Milestone 5: Sales Return Cancellation (linked, independent, migration verify, Stock List, Daily Export, guards, idempotency, concurrency & rollback)", async () => {
  const { applyMilestone5Migration, verifyMilestone5Migration } = require("../migrations/milestone5_sales_returns_cancellation");
  const m5Verify = await verifyMilestone5Migration(db);
  assert.equal(m5Verify.allColumnsPresent, true);
  assert.equal(m5Verify.hasStatusConstraint, true);
  assert.equal(m5Verify.hasActiveIndex, true);
  const m5Reapply = await applyMilestone5Migration();
  assert.equal(m5Reapply.schemaUpdated, true);

  const dCreate = "2026-12-27";
  const dCancel = "2026-12-29";
  const todayStr = getIstDateString();

  // Seed product A (with Display + Available buckets on batch A0) & product B (batch B0)
  const prodA = (await db.query(`INSERT INTO products (id, name, category, status) VALUES (gen_random_uuid(), 'M5-PROD-A', 'ACRIKA', 'Active') RETURNING id`)).rows[0].id;
  const prodB = (await db.query(`INSERT INTO products (id, name, category, status) VALUES (gen_random_uuid(), 'M5-PROD-B', 'ACRIKA', 'Active') RETURNING id`)).rows[0].id;
  const batchA0 = (
    await db.query(
      `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, display_qty, date, status)
       VALUES (gen_random_uuid(), $1, 'M5-PROD-A', 'ACRIKA', '0', 50, 30, 20, '2026-12-25', 'Active') RETURNING id`,
      [prodA],
    )
  ).rows[0].id;
  const batchB0 = (
    await db.query(
      `INSERT INTO batches (id, product_id, product_name, category, batch_number, quantity, available_qty, date, status)
       VALUES (gen_random_uuid(), $1, 'M5-PROD-B', 'ACRIKA', '0', 20, 20, '2026-12-25', 'Active') RETURNING id`,
      [prodB],
    )
  ).rows[0].id;
  await db.query(
    `INSERT INTO stock_movements (product_id, batch_id, movement_type, source_type, source_id, stock_category, quantity, balance_before, balance_after, effective_date, notes)
     VALUES
       ($1::uuid, $2::uuid, 'IN', 'opening_stock', $2::text, 'Available', 30, 0, 30, '2026-12-25', 'Open A Avail'),
       ($1::uuid, $2::uuid, 'IN', 'opening_stock', $2::text, 'Display', 20, 0, 20, '2026-12-25', 'Open A Disp'),
       ($3::uuid, $4::uuid, 'IN', 'opening_stock', $4::text, 'Available', 20, 0, 20, '2026-12-25', 'Open B Avail')`,
    [prodA, batchA0, prodB, batchB0],
  );

  // 1) Linked return cancellation against a Display-category delivered challan + sibling return preserved
  const saleDispRes = await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "M5 Linked Client",
    orderDate: dCreate,
    category: "Regular",
    items: [{ productName: "M5-PROD-A", batchNo: "0", quantity: 10, stockCategory: "Display" }],
  });
  assert.equal(saleDispRes.status, 200);
  const saleDisp = saleDispRes.body[0];
  const chDisp = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [saleDisp.id])).rows[0];
  assert.equal((await requestJson(server, "PUT", `/api/challans/deliver/${chDisp.id}`, { deliveredQty: 10, deliveryDate: dCreate })).status, 200);

  const lr1 = (await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "M5 Linked Client",
    challan_id: chDisp.id,
    sales_id: saleDisp.id,
    challan_no: chDisp.challan_no,
    return_type: "sales_linked",
    product_name: "M5-PROD-A",
    batch_no: "0",
    quantity: 4,
    receive_date: dCreate,
  })).body;
  const lr2 = (await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "M5 Linked Client",
    challan_id: chDisp.id,
    sales_id: saleDisp.id,
    challan_no: chDisp.challan_no,
    return_type: "sales_linked",
    product_name: "M5-PROD-A",
    batch_no: "0",
    quantity: 3,
    receive_date: dCreate,
  })).body;
  assert.equal(Number((await db.query("SELECT display_qty FROM batches WHERE id = $1", [batchA0])).rows[0].display_qty), 17);

  // Even if challan row's stock_category were mutated later, cancellation uses historical sales_return IN movement's stock_category ('Display')
  await db.query("UPDATE challans SET stock_category = 'Available' WHERE id = $1", [chDisp.id]);

  // Hard DELETE must be rejected (409) because movement history exists
  assert.equal((await requestJson(server, "DELETE", `/api/sales-returns/${lr1.id}`)).status, 409);

  const cancelLr1 = await requestJson(server, "POST", `/api/sales-returns/${lr1.id}/cancel`, {
    cancelDate: dCancel,
    notes: "Wrong qty/product entry",
  });
  assert.equal(cancelLr1.status, 200);
  assert.equal(cancelLr1.body.alreadyCancelled, false);
  assert.equal(cancelLr1.body.reversedQty, 4);
  assert.equal(cancelLr1.body.salesReturn.status, "Cancelled");
  assert.equal(cancelLr1.body.salesReturn.challan_id, chDisp.id);
  assert.equal(cancelLr1.body.salesReturn.cancel_notes, "Wrong qty/product entry");

  // Repeat cancellation is idempotent and appends NO second OUT movement
  const cancelLr1Repeat = await requestJson(server, "POST", `/api/sales-returns/${lr1.id}/cancel`, { cancelDate: dCancel });
  assert.equal(cancelLr1Repeat.status, 200);
  assert.equal(cancelLr1Repeat.body.alreadyCancelled, true);
  assert.equal(cancelLr1Repeat.body.reversedQty, 0);

  // Original Display IN movement preserved, 1 compensating Display OUT movement appended, batch Display = 17 - 4 = 13, sibling lr2 Active
  const lr1Movs = (
    await db.query("SELECT movement_type, source_type, stock_category, quantity, effective_date::text FROM stock_movements WHERE source_id = $1 ORDER BY created_at ASC, id ASC", [lr1.id])
  ).rows;
  assert.equal(lr1Movs.length, 2);
  assert.deepEqual(lr1Movs[0], { movement_type: "IN", source_type: "sales_return", stock_category: "Display", quantity: 4, effective_date: dCreate });
  assert.deepEqual(lr1Movs[1], { movement_type: "OUT", source_type: "sales_return_cancel_revert", stock_category: "Display", quantity: 4, effective_date: dCancel });
  assert.equal(Number((await db.query("SELECT display_qty, available_qty FROM batches WHERE id = $1", [batchA0])).rows[0].display_qty), 13);
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchA0])).rows[0].available_qty), 30);
  assert.equal((await db.query("SELECT status FROM sales_returns WHERE id = $1", [lr2.id])).rows[0].status, "Active");

  // Cancelled return cannot be edited (409) or hard deleted (409); sale ordered/delivered qty unchanged; freed 4 qty can be re-returned (4+3=7 <= 10, so max 7 left -> 8 rejected 409, 7 accepted 200)
  assert.equal((await requestJson(server, "PUT", `/api/sales-returns/${lr1.id}`, { quantity: 2 })).status, 409);
  assert.equal((await requestJson(server, "DELETE", `/api/sales-returns/${lr1.id}`)).status, 409);
  const saleDispRow = (await db.query("SELECT ordered_qty, delivered_qty FROM sales WHERE id = $1", [saleDisp.id])).rows[0];
  const chDispRowAfter = (await db.query("SELECT quantity FROM challans WHERE id = $1", [chDisp.id])).rows[0];
  assert.equal(Number(saleDispRow.ordered_qty), 10);
  assert.equal(Number(saleDispRow.delivered_qty), 10);
  assert.equal(Number(chDispRowAfter.quantity), 10);
  assert.equal((await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "M5 Linked Client", challan_id: chDisp.id, sales_id: saleDisp.id, return_type: "sales_linked",
    product_name: "M5-PROD-A", batch_no: "0", quantity: 8, receive_date: dCancel,
  })).status, 409);

  // Subsequent order cancellation restores remaining unreturned quantity: 10 - 3 (only active lr2!) = 7 -> Display becomes 13 + 7 = 20!
  await db.query("UPDATE challans SET stock_category = 'Display' WHERE id = $1", [chDisp.id]);
  const cancelDispOrder = await requestJson(server, "PUT", `/api/sales/${saleDisp.id}/cancel`, { cancelDate: dCancel });
  assert.equal(cancelDispOrder.status, 200);
  assert.equal(Number(cancelDispOrder.body.totalRestoredQty), 7);
  assert.equal(Number((await db.query("SELECT display_qty FROM batches WHERE id = $1", [batchA0])).rows[0].display_qty), 20);
  // Cancelling lr2 AFTER its linked challan cancelled must be rejected 409
  assert.equal((await requestJson(server, "POST", `/api/sales-returns/${lr2.id}/cancel`, { cancelDate: dCancel })).status, 409);

  // 2) Independent return cancellation + concurrency + allocation block + Stock List + Daily Export
  const ind1 = (await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "M5 Indep Client", product_name: "M5-PROD-B", batch_no: "0", quantity: 5, receive_date: dCreate, return_type: "independent",
  })).body;
  const indSibling = (await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "M5 Indep Client", product_name: "M5-PROD-B", batch_no: "0", quantity: 2, receive_date: dCreate, return_type: "independent",
  })).body;
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchB0])).rows[0].available_qty), 27);

  // Concurrent double cancellation must create ONLY 1 reversal movement and deduct 5 once (27 -> 22)
  const [cc1, cc2] = await Promise.all([
    requestJson(server, "POST", `/api/sales-returns/${ind1.id}/cancel`, { cancelDate: dCancel }),
    requestJson(server, "POST", `/api/sales-returns/${ind1.id}/cancel`, { cancelDate: dCancel }),
  ]);
  assert.equal(cc1.status, 200);
  assert.equal(cc2.status, 200);
  assert.equal([cc1.body.alreadyCancelled, cc2.body.alreadyCancelled].filter((v) => v === false).length, 1);
  assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchB0])).rows[0].available_qty), 22);
  const ind1Movs = (
    await db.query("SELECT movement_type, source_type, stock_category, quantity, effective_date::text FROM stock_movements WHERE source_id = $1 ORDER BY created_at ASC, id ASC", [ind1.id])
  ).rows;
  assert.equal(ind1Movs.length, 2);
  assert.deepEqual(ind1Movs[0], { movement_type: "IN", source_type: "sales_return", stock_category: "Available", quantity: 5, effective_date: dCreate });
  assert.deepEqual(ind1Movs[1], { movement_type: "OUT", source_type: "sales_return_cancel_revert", stock_category: "Available", quantity: 5, effective_date: dCancel });
  const indBatchView = (await requestJson(server, "GET", "/api/batches?page=1&limit=10&search=M5-PROD-B")).body.data[0];
  assert.equal(Number(indBatchView.available_qty), 22);
  assert.equal(Number(indBatchView.independent_returned_qty), 2);
  assert.equal(Number(indBatchView.quantity) + Number(indBatchView.independent_returned_qty) - Number(indBatchView.available_qty), 0);

  // Cancelled independent return cannot be edited (409) or allocated (409); sibling stays Active
  assert.equal((await requestJson(server, "PUT", `/api/sales-returns/${ind1.id}`, { quantity: 6 })).status, 409);
  assert.equal((await db.query("SELECT status FROM sales_returns WHERE id = $1", [indSibling.id])).rows[0].status, "Active");

  const m5LedgerRange = await getDailyExportLedger({ startDate: "2026-12-25", endDate: todayStr, viewMode: "product_batch" });
  const m5RowB = m5LedgerRange.items.find((i) => i.batchId === batchB0);
  assert.equal(m5RowB.salesReturnQty, 2); // +5 - 5 + 2
  assert.equal(m5RowB.otherAdjustmentSubQty, 0);
  assert.equal(m5RowB.closingStockAtEnd, 22);
  assert.equal(m5RowB.discrepancy, 0);

  // Original creation date single-day range shows original returns (+7 = ind1 5 + indSibling 2)
  const createOnlyLedger = await getDailyExportLedger({ startDate: dCreate, endDate: dCreate, viewMode: "product_batch" });
  const rowCreateOnly = createOnlyLedger.items.find((i) => i.batchId === batchB0);
  assert.equal(rowCreateOnly.salesReturnQty, 7);
  assert.equal(rowCreateOnly.totalAdditions, 7);

  // Cancellation-only single-day range must show -5 in both product and product_batch views (plus ledger transactions)
  for (const vm of ["product", "product_batch"]) {
    const cancelOnlyLedger = await getDailyExportLedger({ startDate: dCancel, endDate: dCancel, viewMode: vm });
    const rowCancelOnly = cancelOnlyLedger.items.find((i) => (vm === "product_batch" ? i.batchId === batchB0 : i.productId === prodB));
    assert.equal(rowCancelOnly.salesReturnQty, -5);
    assert.equal(rowCancelOnly.totalAdditions, 0);
    assert.equal(rowCancelOnly.totalSubtractions, 5);
    assert.equal(rowCancelOnly.netChange, -5);
  }
  const { getLedgerTransactions } = require("../ledgerService");
  const cancelOnlyTxs = await getLedgerTransactions({ productId: prodB, batchId: batchB0, startDate: dCancel, endDate: dCancel });
  const revertTx = cancelOnlyTxs.find((t) => t.source === "sales_return" && t.type === "Subtraction");
  assert.ok(revertTx);
  assert.equal(revertTx.qty, 5);
  assert.equal(revertTx.date, dCancel);

  // Competing lock-order & contention tests:
  // A) Same-return POST /cancel vs PUT /edit (must preserve exact single reversal matching final qty, never duplicate)
  // B) Oversubscribed concurrent POST /api/sales-returns (6 + 6 against <= 10 capacity)
  // C) Competing POST /api/sales-returns vs PUT /api/sales/:id/cancel (same sale/challan AB-BA test)
  const saleConc = (await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "M5 Concurrency Client",
    orderDate: dCreate,
    category: "Regular",
    items: [{ productName: "M5-PROD-B", batchNo: "0", quantity: 10, stockCategory: "Available" }],
  })).body[0];
  const chConc = (await db.query("SELECT * FROM challans WHERE sales_id = $1", [saleConc.id])).rows[0];
  assert.equal((await requestJson(server, "PUT", `/api/challans/deliver/${chConc.id}`, { deliveredQty: 10, deliveryDate: dCreate })).status, 200);
  const concRet1 = (await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "M5 Concurrency Client", challan_id: chConc.id, sales_id: saleConc.id, return_type: "sales_linked",
    product_name: "M5-PROD-B", batch_no: "0", quantity: 4, receive_date: dCreate,
  })).body;

  // (A) Competing same-return cancel vs edit
  const [sameRetCancelRes, sameRetEditRes] = await Promise.all([
    requestJson(server, "POST", `/api/sales-returns/${concRet1.id}/cancel`, { cancelDate: dCancel }),
    requestJson(server, "PUT", `/api/sales-returns/${concRet1.id}`, { quantity: 5, notes: "concurrent edit vs cancel" }),
  ]);
  assert.equal(sameRetCancelRes.status, 200);
  assert.ok([200, 409].includes(sameRetEditRes.status), `Unexpected same-return edit status ${sameRetEditRes.status}`);
  const concRet1Final = (await db.query("SELECT status, quantity FROM sales_returns WHERE id = $1", [concRet1.id])).rows[0];
  assert.equal(concRet1Final.status, "Cancelled");
  const concRet1CancelMovs = (await db.query(
    `SELECT quantity FROM stock_movements WHERE source_id = $1 AND source_type = 'sales_return_cancel_revert'`,
    [concRet1.id],
  )).rows;
  assert.equal(concRet1CancelMovs.length, 1);
  assert.equal(Number(concRet1CancelMovs[0].quantity), Number(concRet1Final.quantity));

  // (B) Oversubscribed concurrent POSTs (6 + 6 > 10 delivered) -> strictly at most 1 succeeds (409 on the second)
  const overPostResults = await Promise.all([
    requestJson(server, "POST", "/api/sales-returns", {
      client_name: "M5 Concurrency Client", challan_id: chConc.id, sales_id: saleConc.id, return_type: "sales_linked",
      product_name: "M5-PROD-B", batch_no: "0", quantity: 6, receive_date: dCreate,
    }),
    requestJson(server, "POST", "/api/sales-returns", {
      client_name: "M5 Concurrency Client", challan_id: chConc.id, sales_id: saleConc.id, return_type: "sales_linked",
      product_name: "M5-PROD-B", batch_no: "0", quantity: 6, receive_date: dCreate,
    }),
  ]);
  assert.equal(overPostResults.filter((r) => r.status === 200).length, 1);
  assert.equal(overPostResults.filter((r) => r.status === 409).length, 1);

  // (C) Competing POST /api/sales-returns (remaining 3) vs PUT /api/sales/:id/cancel -> zero 500/deadlock, exact reconciliation
  const [compPostRes, compOrderCancelRes] = await Promise.all([
    requestJson(server, "POST", "/api/sales-returns", {
      client_name: "M5 Concurrency Client", challan_id: chConc.id, sales_id: saleConc.id, return_type: "sales_linked",
      product_name: "M5-PROD-B", batch_no: "0", quantity: 3, receive_date: dCreate,
    }),
    requestJson(server, "PUT", `/api/sales/${saleConc.id}/cancel`, { cancelDate: dCancel }),
  ]);
  assert.ok([200, 409].includes(compPostRes.status), `Unexpected competing POST status ${compPostRes.status}`);
  assert.equal(compOrderCancelRes.status, 200);
  const concAfterLedger = await getDailyExportLedger({ startDate: "2026-12-25", endDate: todayStr, viewMode: "product_batch" });
  const concAfterRowB = concAfterLedger.items.find((i) => i.batchId === batchB0);
  assert.equal(concAfterRowB.discrepancy, 0);
  assert.equal(concAfterRowB.closingStockAtEnd, 22);
  // Restore saleConc test fixture rows cleanly so subsequent checks remain unchanged
  await db.query("UPDATE batches SET available_qty = 22, quantity = 20 WHERE id = $1", [batchB0]);
  await db.query(
    `DELETE FROM stock_movements WHERE source_id IN (
       SELECT id::text FROM sales_returns WHERE client_name = 'M5 Concurrency Client'
       UNION ALL SELECT id::text FROM challans WHERE sales_id = $1
       UNION ALL SELECT $1::text
     )`,
    [saleConc.id],
  );
  await db.query("DELETE FROM sales_returns WHERE client_name = 'M5 Concurrency Client'");
  await db.query("DELETE FROM challans WHERE sales_id = $1", [saleConc.id]);
  await db.query("DELETE FROM sales WHERE id = $1", [saleConc.id]);

  // Allocated independent return cannot be cancelled (409) and allocation history stays preserved
  const saleB = (await requestJson(server, "POST", "/api/sales/bulk", {
    customer: "M5 Indep Client", orderDate: dCreate, category: "Regular",
    items: [{ productName: "M5-PROD-B", batchNo: "0", quantity: 4, stockCategory: "Available" }],
  })).body[0];
  const chB = (await db.query("SELECT id FROM challans WHERE sales_id = $1", [saleB.id])).rows[0];
  assert.equal((await requestJson(server, "POST", `/api/sales-returns/${indSibling.id}/allocate`, {
    challanId: chB.id, allocatedQty: 1, idempotencyKey: "m5-alloc-guard",
  })).status, 200);
  assert.equal((await requestJson(server, "POST", `/api/sales-returns/${indSibling.id}/cancel`, { cancelDate: dCancel })).status, 409);
  assert.equal((await requestJson(server, "DELETE", `/api/sales-returns/${indSibling.id}`)).status, 409);
  assert.equal((await db.query("SELECT COUNT(*)::int AS cnt FROM sales_return_allocations WHERE sales_return_id = $1", [indSibling.id])).rows[0].cnt, 1);
  // Allocate cancelled ind1 rejected 409
  assert.equal((await requestJson(server, "POST", `/api/sales-returns/${ind1.id}/allocate`, {
    challanId: chB.id, allocatedQty: 1, idempotencyKey: "m5-alloc-cancelled",
  })).status, 409);

  // 3) Safety & Rollback checks: invalid ID, not found, bad cancelDate, missing original movement, transaction rollback on audit failure
  assert.equal((await requestJson(server, "POST", "/api/sales-returns/not-a-uuid/cancel", {})).status, 400);
  assert.equal((await requestJson(server, "POST", "/api/sales-returns/99999999-9999-4999-8999-999999999999/cancel", {})).status, 404);
  assert.equal((await requestJson(server, "POST", `/api/sales-returns/${indSibling.id}/cancel`, { cancelDate: "2026-02-30" })).status, 400);

  const preMissingMov = (await db.query(
    `INSERT INTO sales_returns (product_id, batch_id, return_type, client_name, receive_date, product_name, quantity, batch_no)
     VALUES ($1, $2, 'independent', 'NoMov Client', $3::date, 'M5-PROD-B', 3, '0') RETURNING id`,
    [prodB, batchB0, dCreate],
  )).rows[0];
  assert.equal((await requestJson(server, "POST", `/api/sales-returns/${preMissingMov.id}/cancel`, { cancelDate: dCancel })).status, 409);

  // Force audit insert failure inside TX -> stock_movements and sales_returns must roll back atomically!
  const rbRet = (await requestJson(server, "POST", "/api/sales-returns", {
    client_name: "Rollback Audit Client", product_name: "M5-PROD-B", batch_no: "0", quantity: 3, receive_date: dCreate, return_type: "independent",
  })).body;
  const availBeforeRb = Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchB0])).rows[0].available_qty);
  await db.query(`
    CREATE OR REPLACE FUNCTION fail_m5_audit_test() RETURNS trigger AS $$
    BEGIN
      IF NEW.entity_id = '${rbRet.id}' AND NEW.action = 'CANCEL' THEN
        RAISE EXCEPTION 'Simulated audit failure';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS trg_fail_m5_audit ON audit_logs;
    CREATE TRIGGER trg_fail_m5_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION fail_m5_audit_test();
  `);
  try {
    const rbCancelRes = await requestJson(server, "POST", `/api/sales-returns/${rbRet.id}/cancel`, { cancelDate: dCancel });
    assert.equal(rbCancelRes.status, 500);
    assert.equal((await db.query("SELECT status FROM sales_returns WHERE id = $1", [rbRet.id])).rows[0].status, "Active");
    assert.equal(Number((await db.query("SELECT available_qty FROM batches WHERE id = $1", [batchB0])).rows[0].available_qty), availBeforeRb);
    assert.equal((await db.query("SELECT COUNT(*)::int AS cnt FROM stock_movements WHERE source_id = $1 AND source_type = 'sales_return_cancel_revert'", [rbRet.id])).rows[0].cnt, 0);
  } finally {
    await db.query(`DROP TRIGGER IF EXISTS trg_fail_m5_audit ON audit_logs; DROP FUNCTION IF EXISTS fail_m5_audit_test();`);
  }
});
