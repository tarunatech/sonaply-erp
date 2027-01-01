const { before, after, test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { Client } = require("pg");
const dotenv = require("dotenv");

dotenv.config({ path: path.join(__dirname, "..", ".env") });

const TEST_DB_NAME = "sonaply_erp_test";
const targetHost = String(process.env.DB_HOST || "localhost").trim().toLowerCase();
if (targetHost !== "localhost" && targetHost !== "127.0.0.1") {
  throw new Error(
    `Refusing to run Step 17 migration tests against non-local host: ${targetHost}`,
  );
}
if (
  process.env.DB_NAME &&
  process.env.DB_NAME !== TEST_DB_NAME &&
  (process.env.DB_NAME.toLowerCase().includes("prod") ||
    process.env.DB_NAME.toLowerCase() === "sonaply")
) {
  // Override rather than touch persistent DBs
}
process.env.DB_NAME = TEST_DB_NAME;

let db;
let generatePreview;
let applyStep17Migration;
let verifyStep17Migration;
let applyMilestone1Migration;
let applyMilestone2Migration;
let applyMilestone3Migration;
let applyMilestone4Migration;
let applyMilestone5Migration;

const execFileAsync = promisify(execFile);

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

async function withIsolatedSchema(schemaName, fn) {
  const client = new Client(pgTestConfig);
  await client.connect();
  try {
    const dbIdentity = await client.query(`SELECT current_database() AS db_name`);
    assert.equal(dbIdentity.rows[0].db_name, TEST_DB_NAME);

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

async function createBaseTables(client, { includeSales = true, includeProducts = true } = {}) {
  if (includeProducts) {
    await client.query(`
      CREATE TABLE products (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        name TEXT NOT NULL,
        category TEXT NOT NULL
      )
    `);
  }
  await client.query(`
    CREATE TABLE batches (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      product_name TEXT NOT NULL,
      category TEXT NOT NULL,
      batch_number TEXT NOT NULL
    )
  `);
  if (includeSales) {
    await client.query(`
      CREATE TABLE sales (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        customer TEXT NOT NULL,
        product TEXT NOT NULL,
        category TEXT NOT NULL,
        ordered_qty INTEGER NOT NULL
      )
    `);
  }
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
  const dbRes = await db.query(`SELECT current_database() AS db_name`);
  assert.equal(dbRes.rows[0].db_name, TEST_DB_NAME);

  // Create pre-Milestone-1 legacy base schema in public so we can also test full dependency chain
  await db.query(`
    CREATE TABLE products (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      size TEXT,
      barcode TEXT,
      status TEXT DEFAULT 'Active'
    );
    CREATE TABLE batches (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      product_id UUID REFERENCES products(id),
      product_code TEXT,
      product_name TEXT NOT NULL,
      category TEXT NOT NULL,
      batch_number TEXT NOT NULL,
      supplier TEXT,
      quantity INTEGER DEFAULT 0,
      rate NUMERIC DEFAULT 0,
      date DATE DEFAULT CURRENT_DATE,
      available_qty INTEGER DEFAULT 0,
      damage_qty INTEGER DEFAULT 0,
      display_qty INTEGER DEFAULT 0,
      hold_qty INTEGER DEFAULT 0,
      stock_maintain INTEGER DEFAULT 0,
      is_nil BOOLEAN DEFAULT FALSE,
      is_cancelled BOOLEAN DEFAULT FALSE,
      is_dead_stock BOOLEAN DEFAULT FALSE,
      description TEXT,
      status TEXT DEFAULT 'Active'
    );
    CREATE TABLE purchases (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      supplier_name TEXT NOT NULL,
      supplier_phone TEXT,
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
      client_phone TEXT,
      product TEXT NOT NULL,
      category TEXT NOT NULL,
      ordered_qty INTEGER NOT NULL,
      delivered_qty INTEGER DEFAULT 0,
      pending_qty INTEGER DEFAULT 0,
      rate NUMERIC,
      "GST" NUMERIC DEFAULT 0,
      total_price NUMERIC,
      order_date DATE DEFAULT CURRENT_DATE,
      value_category TEXT,
      batch_no TEXT,
      stock_category TEXT DEFAULT 'Available',
      remarks TEXT,
      status TEXT DEFAULT 'Pending',
      damage_qty INTEGER DEFAULT 0,
      delivered_at TIMESTAMP,
      estimated_delivery_date DATE,
      is_order BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE challans (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      challan_no TEXT NOT NULL,
      sales_id UUID REFERENCES sales(id),
      customer TEXT NOT NULL,
      client_phone TEXT,
      product TEXT NOT NULL,
      batch_no TEXT,
      quantity INTEGER NOT NULL,
      created_at DATE DEFAULT CURRENT_DATE,
      notes TEXT,
      is_printed BOOLEAN DEFAULT FALSE,
      stock_category TEXT DEFAULT 'Available',
      is_cancelled BOOLEAN DEFAULT FALSE,
      cancelled_at TIMESTAMP,
      is_built BOOLEAN DEFAULT FALSE,
      bill_no TEXT,
      restored_qty INTEGER,
      is_challan_generated BOOLEAN DEFAULT FALSE,
      is_order BOOLEAN DEFAULT FALSE,
      status TEXT DEFAULT 'Delivered',
      delivered_at TIMESTAMP,
      delivery_date DATE,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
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
      client_phone TEXT,
      product_name TEXT NOT NULL,
      category TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      held_qty INTEGER,
      batch_no TEXT,
      hold_date DATE DEFAULT CURRENT_DATE,
      status TEXT DEFAULT 'Active'
    );
  `);

  ({
    generatePreview,
    applyStep17Migration,
    verifyStep17Migration,
  } = require("../migrations/step17_batch_rename_notifications"));
  ({ applyMilestone1Migration } = require("../migrations/milestone1_batch_identity"));
  ({ applyMilestone2Migration } = require("../migrations/milestone2_stock_movements"));
  ({ applyMilestone3Migration } = require("../migrations/milestone3_sales_returns_linking"));
  ({ applyMilestone4Migration } = require("../migrations/milestone4_return_allocations"));
  ({ applyMilestone5Migration } = require("../migrations/milestone5_sales_returns_cancellation"));
});

after(async () => {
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

test("Step 17: empty Milestone 1 batch_rename_history previews read-only, applies atomically, and verifies exact DDL", async () => {
  await withIsolatedSchema("s17_empty_test", async (client) => {
    await createBaseTables(client);
    await client.query(`
      CREATE TABLE batch_rename_history (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        batch_id UUID NOT NULL REFERENCES batches(id),
        old_batch_number TEXT NOT NULL,
        new_batch_number TEXT NOT NULL,
        changed_by TEXT,
        changed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);

    const previewBefore = await generatePreview(client);
    assert.equal(previewBefore.prerequisitesPresent, true);
    assert.equal(previewBefore.existingRowCount, 0);
    assert.deepEqual(previewBefore.missingColumns, [
      "product_id",
      "is_consumed",
      "consumed_at",
      "consumed_sale_id",
    ]);
    assert.equal(previewBefore.readyToApply, true);
    assert.equal(previewBefore.needsChanges, true);

    // Ensure preview was strictly read-only
    const verifyBefore = await verifyStep17Migration(client);
    assert.equal(verifyBefore.ok, false);

    await client.query("BEGIN");
    const applied = await applyStep17Migration(client);
    await client.query("COMMIT");

    assert.equal(applied.schemaUpdated, true);
    assert.equal(applied.existingRowCountPreserved, 0);
    assert.equal(applied.verified.ok, true);
    assert.equal(applied.verified.productIdFkValid, true);
    assert.equal(applied.verified.consumedSaleIdFkValid, true);
    assert.equal(applied.verified.pendingIndexValid, true);
    assert.match(applied.verified.pendingIndexPredicate, /is_consumed\s*=\s*false/i);
  });
});

test("Step 17: preserves existing batch_rename_history rows across apply and repeated idempotent apply", async () => {
  await withIsolatedSchema("s17_existing_rows_test", async (client) => {
    await createBaseTables(client);
    await client.query(`
      CREATE TABLE batch_rename_history (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        batch_id UUID NOT NULL REFERENCES batches(id),
        old_batch_number TEXT NOT NULL,
        new_batch_number TEXT NOT NULL,
        changed_by TEXT,
        changed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);

    const batchRes = await client.query(
      `INSERT INTO batches (product_name, category, batch_number) VALUES ('ACR 101', 'ACRIKA', 'S-31') RETURNING id`,
    );
    const batchId = batchRes.rows[0].id;
    const histRes = await client.query(
      `INSERT INTO batch_rename_history (batch_id, old_batch_number, new_batch_number, changed_by)
       VALUES ($1, 'S-3', 'S-31', 'admin_user')
       RETURNING id, batch_id, old_batch_number, new_batch_number, changed_by, changed_at`,
      [batchId],
    );
    const orig = histRes.rows[0];

    await client.query("BEGIN");
    const firstApply = await applyStep17Migration(client);
    await client.query("COMMIT");
    assert.equal(firstApply.existingRowCountPreserved, 1);

    // Repeat apply
    await client.query("BEGIN");
    const secondApply = await applyStep17Migration(client);
    await client.query("COMMIT");
    assert.equal(secondApply.existingRowCountPreserved, 1);
    assert.equal(secondApply.verified.ok, true);

    const afterRows = await client.query(`SELECT * FROM batch_rename_history`);
    assert.equal(afterRows.rows.length, 1);
    const row = afterRows.rows[0];
    assert.equal(row.id, orig.id);
    assert.equal(row.batch_id, orig.batch_id);
    assert.equal(row.old_batch_number, "S-3");
    assert.equal(row.new_batch_number, "S-31");
    assert.equal(row.changed_by, "admin_user");
    assert.equal(new Date(row.changed_at).toISOString(), new Date(orig.changed_at).toISOString());
    assert.equal(row.product_id, null);
    assert.equal(row.is_consumed, false);
    assert.equal(row.consumed_at, null);
    assert.equal(row.consumed_sale_id, null);
  });
});

test("Step 17: repairs partially migrated schema (nullable is_consumed with NULL rows, missing FKs, missing columns/index) while preserving true/false rows", async () => {
  await withIsolatedSchema("s17_partial_test", async (client) => {
    await createBaseTables(client);
    const pRes = await client.query(
      `INSERT INTO products (name, category) VALUES ('E 405', 'ELITE') RETURNING id`,
    );
    const prodId = pRes.rows[0].id;
    const bRes = await client.query(
      `INSERT INTO batches (product_name, category, batch_number) VALUES ('E 405', 'ELITE', 'B-2') RETURNING id`,
    );
    const batchId = bRes.rows[0].id;

    // Simulate partially migrated table: product_id has NO FK, is_consumed is nullable without default,
    // consumed_at & consumed_sale_id & partial index are missing.
    await client.query(`
      CREATE TABLE batch_rename_history (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        batch_id UUID NOT NULL REFERENCES batches(id),
        product_id UUID,
        old_batch_number TEXT NOT NULL,
        new_batch_number TEXT NOT NULL,
        changed_by TEXT,
        changed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        is_consumed BOOLEAN
      )
    `);
    await client.query(
      `INSERT INTO batch_rename_history (batch_id, product_id, old_batch_number, new_batch_number, changed_by, is_consumed)
       VALUES
         ($1, $2, 'B-0', 'B-1', 'op1', NULL),
         ($1, $2, 'B-1', 'B-2', 'op2', TRUE)`,
      [batchId, prodId],
    );

    const preview = await generatePreview(client);
    assert.equal(preview.prerequisitesPresent, true);
    assert.equal(preview.nullIsConsumedCount, 1);
    assert.deepEqual(preview.missingColumns, ["consumed_at", "consumed_sale_id"]);
    assert.equal(preview.isConsumedDefaultOk, false);
    assert.equal(preview.isConsumedNotNullOk, false);
    assert.equal(preview.productIdFkPresent, false);
    assert.equal(preview.consumedSaleIdFkPresent, false);
    assert.equal(preview.pendingIndexValid, false);
    assert.equal(preview.readyToApply, true);

    await client.query("BEGIN");
    const applied = await applyStep17Migration(client);
    await client.query("COMMIT");

    assert.equal(applied.nullIsConsumedBackfilled, 1);
    assert.equal(applied.verified.ok, true);
    assert.equal(applied.verified.productIdFkValid, true);
    assert.equal(applied.verified.consumedSaleIdFkValid, true);
    assert.equal(applied.verified.pendingIndexValid, true);

    const rowsRes = await client.query(
      `SELECT old_batch_number, product_id, is_consumed FROM batch_rename_history ORDER BY old_batch_number ASC`,
    );
    assert.deepEqual(rowsRes.rows, [
      { old_batch_number: "B-0", product_id: prodId, is_consumed: false },
      { old_batch_number: "B-1", product_id: prodId, is_consumed: true },
    ]);
  });
});

test("Step 17: already fully migrated table passes preview (needsChanges=false), verify, and repeat apply cleanly", async () => {
  await withIsolatedSchema("s17_already_migrated", async (client) => {
    await createBaseTables(client);
    await client.query(`
      CREATE TABLE batch_rename_history (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        batch_id UUID NOT NULL REFERENCES batches(id),
        product_id UUID REFERENCES products(id),
        old_batch_number TEXT NOT NULL,
        new_batch_number TEXT NOT NULL,
        changed_by TEXT,
        changed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        is_consumed BOOLEAN NOT NULL DEFAULT FALSE,
        consumed_at TIMESTAMPTZ,
        consumed_sale_id UUID REFERENCES sales(id)
      )
    `);
    await client.query(
      `CREATE INDEX idx_batch_rename_history_pending ON batch_rename_history(product_id) WHERE is_consumed = FALSE`,
    );

    const preview = await generatePreview(client);
    assert.equal(preview.needsChanges, false);
    assert.equal(preview.readyToApply, true);

    const verification = await verifyStep17Migration(client);
    assert.equal(verification.ok, true);

    await client.query("BEGIN");
    const applied = await applyStep17Migration(client);
    await client.query("COMMIT");
    assert.equal(applied.verified.ok, true);
  });
});

test("Step 17: missing target or parent tables fail clearly instead of silently succeeding", async () => {
  // Missing batch_rename_history
  await withIsolatedSchema("s17_missing_brh", async (client) => {
    await createBaseTables(client);
    const preview = await generatePreview(client);
    assert.equal(preview.prerequisitesPresent, false);
    assert.ok(preview.missingPrerequisites.includes("batch_rename_history"));
    assert.equal(preview.readyToApply, false);

    const verify = await verifyStep17Migration(client);
    assert.equal(verify.ok, false);

    await assert.rejects(async () => {
      await applyStep17Migration(client);
    }, /missing prerequisite table/i);
  });

  // Missing parent table `sales`
  await withIsolatedSchema("s17_missing_sales", async (client) => {
    await createBaseTables(client, { includeSales: false });
    await client.query(`
      CREATE TABLE batch_rename_history (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        batch_id UUID NOT NULL REFERENCES batches(id),
        old_batch_number TEXT NOT NULL,
        new_batch_number TEXT NOT NULL
      )
    `);
    const preview = await generatePreview(client);
    assert.equal(preview.prerequisitesPresent, false);
    assert.deepEqual(preview.missingPrerequisites, ["sales"]);

    const verify = await verifyStep17Migration(client);
    assert.equal(verify.ok, false);

    await assert.rejects(async () => {
      await applyStep17Migration(client);
    }, /missing prerequisite table.*sales/i);
  });
});

test("Step 17: conflicting existing FK target or conflicting partial index fails cleanly without false success", async () => {
  // Conflicting partial index predicate (WHERE is_consumed = TRUE)
  await withIsolatedSchema("s17_bad_index", async (client) => {
    await createBaseTables(client);
    await client.query(`
      CREATE TABLE batch_rename_history (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        batch_id UUID NOT NULL REFERENCES batches(id),
        product_id UUID REFERENCES products(id),
        old_batch_number TEXT NOT NULL,
        new_batch_number TEXT NOT NULL,
        changed_by TEXT,
        changed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        is_consumed BOOLEAN NOT NULL DEFAULT FALSE,
        consumed_at TIMESTAMPTZ,
        consumed_sale_id UUID REFERENCES sales(id)
      )
    `);
    await client.query(
      `CREATE INDEX idx_batch_rename_history_pending ON batch_rename_history(product_id) WHERE is_consumed = TRUE`,
    );

    const preview = await generatePreview(client);
    assert.equal(preview.readyToApply, false);
    assert.ok(preview.conflicts.some((c) => c.includes("idx_batch_rename_history_pending")));

    const verify = await verifyStep17Migration(client);
    assert.equal(verify.ok, false);
    assert.equal(verify.pendingIndexValid, false);

    await assert.rejects(async () => {
      await applyStep17Migration(client);
    }, /index conflict/i);
  });

  // Conflicting FK target (product_id pointing to batches instead of products)
  await withIsolatedSchema("s17_bad_fk", async (client) => {
    await createBaseTables(client);
    await client.query(`
      CREATE TABLE batch_rename_history (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        batch_id UUID NOT NULL REFERENCES batches(id),
        product_id UUID REFERENCES batches(id),
        old_batch_number TEXT NOT NULL,
        new_batch_number TEXT NOT NULL,
        changed_by TEXT,
        changed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
        is_consumed BOOLEAN NOT NULL DEFAULT FALSE,
        consumed_at TIMESTAMPTZ,
        consumed_sale_id UUID REFERENCES sales(id)
      )
    `);
    await client.query(
      `CREATE INDEX idx_batch_rename_history_pending ON batch_rename_history(product_id) WHERE is_consumed = FALSE`,
    );

    const preview = await generatePreview(client);
    assert.equal(preview.readyToApply, false);
    assert.ok(preview.conflicts.some((c) => c.includes("unexpected FK definition")));

    const verify = await verifyStep17Migration(client);
    assert.equal(verify.ok, false);
    assert.equal(verify.productIdFkValid, false);

    await assert.rejects(async () => {
      await applyStep17Migration(client);
    }, /foreign key conflict/i);
  });
});

test("Step 17 CLI (--preview/--apply/--verify) + full M1 -> Step17 -> M2 -> M3 -> M4 -> M5 sequence + startup zero-qty preservation", async () => {
  const scriptPath = path.join(
    __dirname,
    "..",
    "migrations",
    "step17_batch_rename_notifications.js",
  );
  const env = { ...process.env, DB_NAME: TEST_DB_NAME };

  // 1. Before Milestone 1, CLI --preview must fail cleanly (not silent success)
  await assert.rejects(
    async () => {
      await execFileAsync(process.execPath, [scriptPath, "--preview"], { env });
    },
    (err) => err.code === 1 && /"prerequisitesPresent": false/.test(err.stdout || ""),
  );

  // 2. Apply full migration dependency sequence on legacy schema in sonaply_erp_test
  await applyMilestone1Migration();

  const prevOut = await execFileAsync(process.execPath, [scriptPath, "--preview"], { env });
  assert.match(prevOut.stdout, /"prerequisitesPresent": true/);
  assert.match(prevOut.stdout, /"needsChanges": true/);
  assert.match(prevOut.stdout, /"conflicts": \[\]/);

  const applyOut = await execFileAsync(process.execPath, [scriptPath, "--apply"], { env });
  assert.match(applyOut.stdout, /"batchRenameNotificationsReady": true/);

  const verifyOut = await execFileAsync(process.execPath, [scriptPath, "--verify"], { env });
  assert.match(verifyOut.stdout, /"ok": true/);

  await applyMilestone2Migration();
  await applyMilestone3Migration();
  await applyMilestone4Migration();
  await applyMilestone5Migration();

  // Confirm server/migrate.js executes Milestone 1 -> Step 17 -> Milestone 2 -> Milestone 3 -> Milestone 4 -> Milestone 5
  const migrateSrc = fs.readFileSync(path.join(__dirname, "..", "migrate.js"), "utf8");
  const idxM1 = migrateSrc.indexOf("applyMilestone1Migration()");
  const idxS17 = migrateSrc.indexOf("applyStep17Migration()");
  const idxM2 = migrateSrc.indexOf("applyMilestone2Migration()");
  const idxM3 = migrateSrc.indexOf("applyMilestone3Migration()");
  const idxM4 = migrateSrc.indexOf("applyMilestone4Migration()");
  const idxM5 = migrateSrc.indexOf("applyMilestone5Migration()");
  assert.ok(
    idxM1 > 0 && idxM1 < idxS17 && idxS17 < idxM2 && idxM2 < idxM3 && idxM3 < idxM4 && idxM4 < idxM5,
    "server/migrate.js must run Milestone 1 -> Step 17 -> Milestone 2 -> Milestone 3 -> Milestone 4 -> Milestone 5 in strict order",
  );

  // 3. Seed a zero-quantity cancelled challan and require("../index") -> must NOT be deleted on startup!
  const zeroChIdRes = await db.query(
    `INSERT INTO challans (challan_no, customer, product, batch_no, quantity, status, is_cancelled, restored_qty)
     VALUES ('CH-ZERO-KEEP', 'hist_client', 'ACR 101', '0', 0, 'Cancelled', TRUE, 0)
     RETURNING id`,
  );
  const zeroChId = zeroChIdRes.rows[0].id;

  const serverSrc = fs.readFileSync(path.join(__dirname, "..", "index.js"), "utf8");
  assert.equal(
    serverSrc.includes("cleanupZeroQtyChallans("),
    false,
    "cleanupZeroQtyChallans() invocation must not exist at server startup",
  );

  require("../index");
  await new Promise((resolve) => setTimeout(resolve, 400));
  const checkZero = await db.query(`SELECT id, quantity, is_cancelled FROM challans WHERE id = $1`, [zeroChId]);
  assert.equal(checkZero.rows.length, 1);
  assert.equal(checkZero.rows[0].quantity, 0);
  assert.equal(checkZero.rows[0].is_cancelled, true);
});
