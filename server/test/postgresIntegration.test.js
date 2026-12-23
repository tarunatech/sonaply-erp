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
if (
  process.env.DB_NAME === "Sonaply" ||
  process.env.DB_NAME === "sonaply_db" ||
  process.env.DB_NAME === "postgres"
) {
  // Never run integration tests against real application databases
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
let server;
let ensureAuditLogsTable;
let getDailyExportLedger;
let getLedgerTransactions;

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
    `TRUNCATE TABLE batch_rename_history, challans, sales_returns, sales, purchases, holds, batches, products, clients, challan_notes, audit_logs RESTART IDENTITY CASCADE`,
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
  ({ getDailyExportLedger, getLedgerTransactions } = require("../ledgerService"));
  ({ app } = require("../index"));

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
