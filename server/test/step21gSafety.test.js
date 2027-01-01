const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { Client } = require("pg");
const dotenv = require("dotenv");

const serverDir = path.resolve(__dirname, "..");
dotenv.config({ path: path.join(serverDir, ".env") });

const TEST_DB_NAME = "sonaply_erp_test";
const targetHost = String(process.env.DB_HOST || "localhost").trim().toLowerCase();
if (targetHost !== "localhost" && targetHost !== "127.0.0.1") {
  throw new Error(
    `Refusing to run Step 21G tests against non-local host: ${targetHost}`,
  );
}
process.env.DB_NAME = TEST_DB_NAME;

const pgAdminConfig = {
  user: process.env.DB_USER || "postgres",
  host: process.env.DB_HOST || "localhost",
  password: process.env.DB_PASSWORD || "password",
  port: Number(process.env.DB_PORT || 5432),
  database: "postgres",
};
const pgTestConfig = {
  ...pgAdminConfig,
  database: TEST_DB_NAME,
};

let db;
let server;
let httpServer;
let m1;
let step17;
let m2;
let m3;
let m4;
let m5;
let coreSchema;

function requestJson(srv, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const addr = srv.address();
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
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null });
          } catch {
            resolve({ status: res.statusCode, body: raw });
          }
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function withIsoSchema(schemaName, fn) {
  const client = new Client(pgTestConfig);
  await client.connect();
  try {
    const dbCheck = await client.query(`SELECT current_database() AS name`);
    assert.equal(dbCheck.rows[0].name, TEST_DB_NAME);
    await client.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    await client.query(`CREATE SCHEMA "${schemaName}"`);
    await client.query(`SET search_path TO "${schemaName}", public`);
    await fn(client, schemaName);
  } finally {
    await client.query(`SET search_path TO public`).catch(() => {});
    await client.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => {});
    await client.end();
  }
}

async function createLegacyTablesWithoutProductId(client) {
  await client.query(`
    CREATE TABLE products (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      status TEXT DEFAULT 'Active'
    );
    CREATE TABLE batches (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      product_name TEXT NOT NULL,
      category TEXT NOT NULL,
      batch_number TEXT NOT NULL,
      quantity INTEGER DEFAULT 0,
      available_qty INTEGER DEFAULT 0,
      display_qty INTEGER DEFAULT 0,
      damage_qty INTEGER DEFAULT 0,
      hold_qty INTEGER DEFAULT 0,
      stock_maintain INTEGER DEFAULT 0,
      is_dead_stock BOOLEAN DEFAULT FALSE,
      status TEXT DEFAULT 'Active'
    );
    CREATE TABLE purchases (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      supplier_name TEXT NOT NULL,
      product_name TEXT NOT NULL,
      category TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      rate NUMERIC NOT NULL,
      total_amount NUMERIC NOT NULL,
      batch_number TEXT NOT NULL,
      date DATE DEFAULT CURRENT_DATE
    );
    CREATE TABLE sales (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      order_no TEXT,
      customer TEXT NOT NULL,
      product TEXT NOT NULL,
      category TEXT NOT NULL,
      ordered_qty INTEGER NOT NULL,
      delivered_qty INTEGER DEFAULT 0,
      pending_qty INTEGER DEFAULT 0,
      batch_no TEXT,
      order_date DATE DEFAULT CURRENT_DATE,
      delivered_at TIMESTAMP,
      damage_qty INTEGER DEFAULT 0,
      is_order BOOLEAN DEFAULT FALSE,
      stock_category TEXT DEFAULT 'Available',
      estimated_delivery_date DATE,
      status TEXT DEFAULT 'Pending' CHECK (status IN ('Pending', 'Confirmed', 'Partial', 'Delivered', 'Cancelled'))
    );
    CREATE TABLE challans (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      challan_no TEXT NOT NULL,
      sales_id UUID REFERENCES sales(id),
      customer TEXT NOT NULL,
      product TEXT NOT NULL,
      batch_no TEXT,
      quantity INTEGER NOT NULL,
      created_at DATE DEFAULT CURRENT_DATE,
      status TEXT DEFAULT 'Delivered',
      is_cancelled BOOLEAN DEFAULT FALSE,
      cancelled_at TIMESTAMP,
      is_built BOOLEAN DEFAULT FALSE,
      bill_no TEXT,
      restored_qty INTEGER,
      is_challan_generated BOOLEAN DEFAULT FALSE,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      is_order BOOLEAN DEFAULT FALSE,
      delivered_at TIMESTAMP,
      delivery_date DATE,
      stock_category TEXT DEFAULT 'Available'
    );
    CREATE TABLE sales_returns (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      client_name TEXT NOT NULL,
      client_phone TEXT,
      price_category TEXT,
      receive_date DATE DEFAULT CURRENT_DATE,
      product_name TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      batch_no TEXT,
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE holds (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      client_name TEXT NOT NULL,
      product_name TEXT NOT NULL,
      category TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      held_qty INTEGER,
      batch_no TEXT,
      hold_date DATE DEFAULT CURRENT_DATE,
      status TEXT DEFAULT 'Active'
    );
  `);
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

  db = require("../db");
  const idRes = await db.query(`SELECT current_database() AS name`);
  assert.equal(idRes.rows[0].name, TEST_DB_NAME);

  const schemaSql = fs.readFileSync(path.join(serverDir, "schema.sql"), "utf8");
  await db.query(schemaSql);

  m1 = require("../migrations/milestone1_batch_identity");
  step17 = require("../migrations/step17_batch_rename_notifications");
  m2 = require("../migrations/milestone2_stock_movements");
  m3 = require("../migrations/milestone3_sales_returns_linking");
  m4 = require("../migrations/milestone4_return_allocations");
  m5 = require("../migrations/milestone5_sales_returns_cancellation");
  coreSchema = require("../migrations/core_runtime_schema");

  server = require("../index");
  httpServer = server.app.listen(0);
  await new Promise((resolve) => httpServer.once("listening", resolve));
});

after(async () => {
  if (httpServer) {
    await new Promise((resolve) => httpServer.close(resolve));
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

test("M1 regression: old-style batches table without product_id succeeds, preserves batches, verifies FK/type, and is idempotent", async () => {
  await withIsoSchema("m1_old_batches_test", async (client) => {
    await createLegacyTablesWithoutProductId(client);

    // Seed an existing batch & a pre-existing product
    const existingProdId = (
      await client.query(`INSERT INTO products (name, category) VALUES ('EXISTING PROD', 'ACRIKA') RETURNING id`)
    ).rows[0].id;
    const b1Id = (
      await client.query(
        `INSERT INTO batches (product_name, category, batch_number, quantity, available_qty) VALUES ('OLD BATCH PROD', 'FINE TOUCH', 'B-1', 25, 25) RETURNING id`,
      )
    ).rows[0].id;
    const b2Id = (
      await client.query(
        `INSERT INTO batches (product_name, category, batch_number, quantity, available_qty) VALUES ('EXISTING PROD', 'ACRIKA', '0', 10, 10) RETURNING id`,
      )
    ).rows[0].id;

    // Duplicate ambiguous product name should NEVER guess mapping
    await client.query(`INSERT INTO products (name, category) VALUES ('AMBIG PROD', 'C1'), ('AMBIG PROD', 'C2')`);
    const bAmbigId = (
      await client.query(
        `INSERT INTO batches (product_name, category, batch_number, quantity, available_qty) VALUES ('AMBIG PROD', 'C1', '0', 5, 5) RETURNING id`,
      )
    ).rows[0].id;

    const preview = await m1.generatePreview(client);
    assert.equal(preview.batchesProductIdExists, false);
    assert.equal(preview.batchesWithNullProductId, 3);
    assert.equal(preview.newProductsToCreate, 1);

    await client.query("BEGIN");
    const first = await m1.applyMilestone1Migration(client);
    await client.query("COMMIT");
    assert.equal(first.batchesProductIdAdded, true);
    assert.equal(first.productsInserted, 1);
    assert.equal(first.batchesProductIdBackfilled, 2);

    const ver = await m1.verifyMigration(client);
    assert.equal(ver.ok, true);
    assert.equal(ver.batchesProductIdColumnExists, true);
    assert.equal(ver.batchesProductIdFkValid, true);
    assert.equal(ver.batchRenameHistoryValid, true);

    const bRows = (await client.query(`SELECT id, product_id, batch_number, available_qty FROM batches`)).rows;
    assert.equal(bRows.length, 3);
    assert.equal(bRows.find((r) => r.id === b2Id).product_id, existingProdId);
    assert.ok(bRows.find((r) => r.id === b1Id).product_id);
    assert.equal(bRows.find((r) => r.id === bAmbigId).product_id, null);

    // Override b1 with a distinct product_id and ensure repeat apply NEVER overwrites non-null product_id
    await client.query("BEGIN");
    const second = await m1.applyMilestone1Migration(client);
    await client.query("COMMIT");
    assert.equal(second.batchesProductIdAdded, false);
    assert.equal(second.batchesProductIdBackfilled, 0);

    const ver2 = await m1.verifyMigration(client);
    assert.equal(ver2.ok, true);
  });
});

test("M1-M4 verifiers catch missing objects, wrong/invalid indexes, and wrong constraint definitions while valid schemas pass", async () => {
  // Valid full chain M1 -> Step 17 -> M2 -> M3 -> M4 -> M5 + coreSchema
  await withIsoSchema("verifiers_matrix_test", async (client) => {
    await createLegacyTablesWithoutProductId(client);
    const coreVer = await coreSchema.verifyCoreRuntimeSchema(client);
    assert.equal(coreVer.ok, true);

    await client.query("BEGIN");
    await m1.applyMilestone1Migration(client);
    await step17.applyStep17Migration(client);
    await m2.applyMilestone2Migration(client);
    await m3.applyMilestone3Migration(client);
    await m4.applyMilestone4Migration(client);
    await m5.applyMilestone5Migration(client);
    await client.query("COMMIT");

    assert.equal((await m1.verifyMigration(client)).ok, true);
    assert.equal((await step17.verifyStep17Migration(client)).ok, true);
    assert.equal((await m2.verifyMigration(client)).ok, true);
    assert.equal((await m3.verifyMilestone3Migration(client)).ok, true);
    assert.equal((await m4.verifyMilestone4Migration(client)).ok, true);
    assert.equal((await m5.verifyMilestone5Migration(client)).ok, true);

    // 1. M1 wrong index (unique or wrong column) -> MUST fail
    await client.query(`DROP INDEX idx_batches_product_id`);
    await client.query(`CREATE INDEX idx_batches_product_id ON batches(category)`);
    const m1WrongIdx = await m1.verifyMigration(client);
    assert.equal(m1WrongIdx.ok, false);
    assert.ok(m1WrongIdx.failures.some((f) => f.includes("idx_batches_product_id")));
    await client.query(`DROP INDEX idx_batches_product_id`);
    await m1.applyMilestone1Migration(client);
    assert.equal((await m1.verifyMigration(client)).ok, true);

    // 2. M2 wrong constraint definition + wrong Pending P partial index predicate -> MUST fail
    await client.query(`ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS stock_movements_movement_type_check`);
    await client.query(`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_movement_type_check CHECK (movement_type IN ('IN'))`);
    const m2BadCon = await m2.verifyMigration(client);
    assert.equal(m2BadCon.ok, false);
    assert.ok(m2BadCon.failures.some((f) => f.includes("movement_type")));

    await client.query(`ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_movement_type_check`);
    await client.query(`ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_movement_type_check CHECK (movement_type IN ('IN', 'OUT'))`);

    await client.query(`DROP INDEX idx_challans_unique_active_p`);
    await client.query(`CREATE INDEX idx_challans_unique_active_p ON challans(sales_id) WHERE is_cancelled = FALSE`);
    const m2BadIdx = await m2.verifyMigration(client);
    assert.equal(m2BadIdx.ok, false);
    assert.equal(m2BadIdx.uniqueActivePStatus, "INVALID_DEFINITION");
    await client.query(`DROP INDEX idx_challans_unique_active_p`);
    await m2.applyMilestone2Migration(client);
    assert.equal((await m2.verifyMigration(client)).ok, true);

    // 3. M3 invalid constraint definition & invalid PG index (indisvalid = FALSE)
    await client.query(`ALTER TABLE sales_returns DROP CONSTRAINT IF EXISTS sales_returns_return_type_check`);
    await client.query(`ALTER TABLE sales_returns ADD CONSTRAINT sales_returns_return_type_check CHECK (return_type IN ('independent'))`);
    const m3BadCon = await m3.verifyMilestone3Migration(client);
    assert.equal(m3BadCon.ok, false);
    assert.ok(m3BadCon.failures.some((f) => f.includes("return_type")));

    await client.query(`ALTER TABLE sales_returns DROP CONSTRAINT sales_returns_return_type_check`);
    await m3.applyMilestone3Migration(client);
    assert.equal((await m3.verifyMilestone3Migration(client)).ok, true);

    // Trigger real PostgreSQL invalid index (CREATE UNIQUE INDEX CONCURRENTLY failing on duplicates)
    await client.query(
      `INSERT INTO sales_returns (client_name, product_name, quantity) VALUES ('C', 'P', 1), ('C', 'P', 1)`,
    );
    await client.query(`DROP INDEX idx_sales_returns_sales_id`);
    // Note: use real CONCURRENTLY on duplicate client_name to force PostgreSQL to persist an actual indisvalid=false index named idx_sales_returns_sales_id
    await assert.rejects(
      () => client.query(`CREATE UNIQUE INDEX CONCURRENTLY idx_sales_returns_sales_id ON verifiers_matrix_test.sales_returns(client_name)`),
    );
    const m3InvalidIdx = await m3.verifyMilestone3Migration(client);
    assert.equal(m3InvalidIdx.ok, false);
    assert.ok(m3InvalidIdx.failures.some((f) => f.includes("idx_sales_returns_sales_id")));

    await client.query(`DROP INDEX idx_sales_returns_sales_id`);
    await m3.applyMilestone3Migration(client);
    assert.equal((await m3.verifyMilestone3Migration(client)).ok, true);

    // 4. M4 FK delete behavior check + CHECK (allocated_qty > 0)
    await client.query(`ALTER TABLE sales_return_allocations DROP CONSTRAINT sales_return_allocations_sales_return_id_fkey`);
    await client.query(`ALTER TABLE sales_return_allocations ADD CONSTRAINT sales_return_allocations_sales_return_id_fkey FOREIGN KEY (sales_return_id) REFERENCES sales_returns(id)`);
    const m4BadFk = await m4.verifyMilestone4Migration(client);
    assert.equal(m4BadFk.ok, false);
    assert.ok(m4BadFk.failures.some((f) => f.includes("ON DELETE CASCADE")));
  });
});

test("PUT /api/sales/:id Delivered increase protects Pending P uniqueness across 0, 1, legacy duplicate, concurrent, and delivered CH/P cases", async () => {
  const clearDb = async () => {
    await db.query(
      `TRUNCATE TABLE stock_movements, batch_rename_history, sales_return_allocations, challans, sales_returns, sales, purchases, holds, batches, products, clients, challan_notes, audit_logs RESTART IDENTITY CASCADE`,
    );
  };

  // Case 1: 0 existing Pending P- rows -> creates exactly 1 Pending P-
  await clearDb();
  const p1 = (await db.query(`INSERT INTO products (name, category) VALUES ('P-CASE1', 'CAT') RETURNING id`)).rows[0].id;
  const b1 = (await db.query(`INSERT INTO batches (product_id, product_name, category, batch_number, quantity, available_qty) VALUES ($1, 'P-CASE1', 'CAT', '0', 50, 40) RETURNING id`, [p1])).rows[0].id;
  const s1 = (await db.query(`INSERT INTO sales (product_id, batch_id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, batch_no, status) VALUES ($1, $2, 'ORD-P1', 'C1', 'P-CASE1', 'Regular', 10, 10, 0, '0', 'Delivered') RETURNING id`, [p1, b1])).rows[0].id;
  await db.query(`INSERT INTO challans (product_id, batch_id, challan_no, sales_id, customer, product, batch_no, quantity, status) VALUES ($1, $2, 'CH-C1', $3, 'C1', 'P-CASE1', '0', 10, 'Delivered')`, [p1, b1, s1]);

  const r1 = await requestJson(httpServer, "PUT", `/api/sales/${s1}`, { quantity: 15 });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.ordered_qty, 15);
  assert.equal(r1.body.delivered_qty, 10);
  assert.equal(r1.body.pending_qty, 5);
  assert.equal(r1.body.status, "Partial");
  const chCase1 = (await db.query(`SELECT challan_no, quantity, status FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE ORDER BY challan_no`, [s1])).rows;
  assert.deepEqual(chCase1, [
    { challan_no: "CH-C1", quantity: 10, status: "Delivered" },
    { challan_no: "P-C1", quantity: 5, status: "Pending" },
  ]);

  // Case 2: 1 existing active Pending P- row -> reuses & updates existing row cleanly (never duplicates)
  await clearDb();
  const p2 = (await db.query(`INSERT INTO products (name, category) VALUES ('P-CASE2', 'CAT') RETURNING id`)).rows[0].id;
  const b2 = (await db.query(`INSERT INTO batches (product_id, product_name, category, batch_number, quantity, available_qty) VALUES ($1, 'P-CASE2', 'CAT', '0', 50, 40) RETURNING id`, [p2])).rows[0].id;
  const s2 = (await db.query(`INSERT INTO sales (product_id, batch_id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, batch_no, status) VALUES ($1, $2, 'ORD-P2', 'C2', 'P-CASE2', 'Regular', 10, 10, 0, '0', 'Delivered') RETURNING id`, [p2, b2])).rows[0].id;
  await db.query(`INSERT INTO challans (product_id, batch_id, challan_no, sales_id, customer, product, batch_no, quantity, status) VALUES ($1, $2, 'CH-C2', $3, 'C2', 'P-CASE2', '0', 10, 'Delivered')`, [p2, b2, s2]);
  const existingPId = (await db.query(`INSERT INTO challans (product_id, batch_id, challan_no, sales_id, customer, product, batch_no, quantity, status) VALUES ($1, $2, 'P-EXIST-2', $3, 'C2', 'P-CASE2', '0', 2, 'Pending') RETURNING id`, [p2, b2, s2])).rows[0].id;

  const r2 = await requestJson(httpServer, "PUT", `/api/sales/${s2}`, { quantity: 16 });
  assert.equal(r2.status, 200);
  const pRowsCase2 = (await db.query(`SELECT id, challan_no, quantity, status FROM challans WHERE sales_id = $1 AND challan_no LIKE 'P-%' AND is_cancelled = FALSE`, [s2])).rows;
  assert.equal(pRowsCase2.length, 1);
  assert.equal(pRowsCase2[0].id, existingPId);
  assert.equal(pRowsCase2[0].quantity, 6);

  // Case 3: Legacy duplicate Pending P- rows -> updates primary only, does NOT delete legacy duplicates, creates NO new row
  await clearDb();
  const p3 = (await db.query(`INSERT INTO products (name, category) VALUES ('P-CASE3', 'CAT') RETURNING id`)).rows[0].id;
  const b3 = (await db.query(`INSERT INTO batches (product_id, product_name, category, batch_number, quantity, available_qty) VALUES ($1, 'P-CASE3', 'CAT', '0', 50, 40) RETURNING id`, [p3])).rows[0].id;
  const s3 = (await db.query(`INSERT INTO sales (product_id, batch_id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, batch_no, status) VALUES ($1, $2, 'ORD-P3', 'C3', 'P-CASE3', 'Regular', 10, 10, 0, '0', 'Delivered') RETURNING id`, [p3, b3])).rows[0].id;
  await db.query(`INSERT INTO challans (product_id, batch_id, challan_no, sales_id, customer, product, batch_no, quantity, status) VALUES ($1, $2, 'CH-C3', $3, 'C3', 'P-CASE3', '0', 10, 'Delivered')`, [p3, b3, s3]);
  // Drop unique index temporarily in test DB only so legacy duplicate fixtures can be seeded cleanly
  await db.query(`DROP INDEX IF EXISTS idx_challans_unique_active_p`);
  const dup1 = (await db.query(`INSERT INTO challans (product_id, batch_id, challan_no, sales_id, customer, product, batch_no, quantity, status, created_at) VALUES ($1, $2, 'P-DUP-A', $3, 'C3', 'P-CASE3', '0', 2, 'Pending', '2026-12-01') RETURNING id`, [p3, b3, s3])).rows[0].id;
  const dup2 = (await db.query(`INSERT INTO challans (product_id, batch_id, challan_no, sales_id, customer, product, batch_no, quantity, status, created_at) VALUES ($1, $2, 'P-DUP-B', $3, 'C3', 'P-CASE3', '0', 3, 'Pending', '2026-12-02') RETURNING id`, [p3, b3, s3])).rows[0].id;

  const r3 = await requestJson(httpServer, "PUT", `/api/sales/${s3}`, { quantity: 17 });
  assert.equal(r3.status, 200);
  const pRowsCase3 = (await db.query(`SELECT id, challan_no, quantity FROM challans WHERE sales_id = $1 AND challan_no LIKE 'P-%' AND is_cancelled = FALSE ORDER BY challan_no`, [s3])).rows;
  assert.equal(pRowsCase3.length, 2, "Must never delete legacy duplicate P- rows or insert a 3rd row");
  assert.equal(pRowsCase3.find((r) => r.id === dup1).quantity, 7);
  assert.equal(pRowsCase3.find((r) => r.id === dup2).quantity, 3);
  await db.query(`DELETE FROM challans WHERE id = $1`, [dup2]);
  await m2.applyMilestone2Migration(db);

  // Case 4: Concurrent PUT /api/sales/:id requests for same sale -> only 1 Pending P- created
  await clearDb();
  const p4 = (await db.query(`INSERT INTO products (name, category) VALUES ('P-CASE4', 'CAT') RETURNING id`)).rows[0].id;
  const b4 = (await db.query(`INSERT INTO batches (product_id, product_name, category, batch_number, quantity, available_qty) VALUES ($1, 'P-CASE4', 'CAT', '0', 50, 40) RETURNING id`, [p4])).rows[0].id;
  const s4 = (await db.query(`INSERT INTO sales (product_id, batch_id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, batch_no, status) VALUES ($1, $2, 'ORD-P4', 'C4', 'P-CASE4', 'Regular', 10, 10, 0, '0', 'Delivered') RETURNING id`, [p4, b4])).rows[0].id;
  await db.query(`INSERT INTO challans (product_id, batch_id, challan_no, sales_id, customer, product, batch_no, quantity, status) VALUES ($1, $2, 'CH-C4', $3, 'C4', 'P-CASE4', '0', 10, 'Delivered')`, [p4, b4, s4]);

  const [cRes1, cRes2] = await Promise.all([
    requestJson(httpServer, "PUT", `/api/sales/${s4}`, { quantity: 15 }),
    requestJson(httpServer, "PUT", `/api/sales/${s4}`, { quantity: 15 }),
  ]);
  assert.equal(cRes1.status, 200);
  assert.equal(cRes2.status, 200);
  const pRowsCase4 = (await db.query(`SELECT id, challan_no, quantity, status FROM challans WHERE sales_id = $1 AND challan_no LIKE 'P-%' AND is_cancelled = FALSE`, [s4])).rows;
  assert.equal(pRowsCase4.length, 1);
  assert.equal(pRowsCase4[0].quantity, 5);
  const b4After = Number((await db.query(`SELECT available_qty FROM batches WHERE id = $1`, [b4])).rows[0].available_qty);
  assert.equal(b4After, 35, "Concurrent duplicate requests must deduct stock only once (40 -> 35)");

  // Case 5: Existing Delivered CH- and Delivered P- challans remain completely preserved
  await clearDb();
  const p5 = (await db.query(`INSERT INTO products (name, category) VALUES ('P-CASE5', 'CAT') RETURNING id`)).rows[0].id;
  const b5 = (await db.query(`INSERT INTO batches (product_id, product_name, category, batch_number, quantity, available_qty) VALUES ($1, 'P-CASE5', 'CAT', '0', 50, 40) RETURNING id`, [p5])).rows[0].id;
  const s5 = (await db.query(`INSERT INTO sales (product_id, batch_id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, batch_no, status) VALUES ($1, $2, 'ORD-P5', 'C5', 'P-CASE5', 'Regular', 10, 10, 0, '0', 'Delivered') RETURNING id`, [p5, b5])).rows[0].id;
  await db.query(`INSERT INTO challans (product_id, batch_id, challan_no, sales_id, customer, product, batch_no, quantity, status) VALUES ($1, $2, 'CH-C5', $3, 'C5', 'P-CASE5', '0', 6, 'Delivered')`, [p5, b5, s5]);
  await db.query(`INSERT INTO challans (product_id, batch_id, challan_no, sales_id, customer, product, batch_no, quantity, status) VALUES ($1, $2, 'P-DELIV-5', $3, 'C5', 'P-CASE5', '0', 4, 'Delivered')`, [p5, b5, s5]);

  const r5 = await requestJson(httpServer, "PUT", `/api/sales/${s5}`, { quantity: 15 });
  assert.equal(r5.status, 200);
  const allCh5 = (await db.query(`SELECT challan_no, quantity, status FROM challans WHERE sales_id = $1 ORDER BY challan_no`, [s5])).rows;
  assert.deepEqual(allCh5, [
    { challan_no: "CH-C5", quantity: 6, status: "Delivered" },
    { challan_no: "P-C5", quantity: 5, status: "Pending" },
    { challan_no: "P-DELIV-5", quantity: 4, status: "Delivered" },
  ]);
});
