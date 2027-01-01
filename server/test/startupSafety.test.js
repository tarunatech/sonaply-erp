const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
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
    `Refusing to run startup safety tests against non-local host: ${targetHost}`,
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

function makePassingVerifiers(events = []) {
  return {
    milestone1: async () => {
      events.push("verify:milestone1");
      return { ok: true, batchRenameHistoryExists: true, orphanBatchProductIds: 0, failures: [] };
    },
    step17: async () => {
      events.push("verify:step17");
      return { ok: true, failures: [] };
    },
    milestone2: async () => {
      events.push("verify:milestone2");
      return {
        ok: true,
        salesCancelledQtyExists: true,
        stockMovementsTableExists: true,
        stockMovementsIndexesExist: true,
        uniqueActivePIndexExists: true,
        duplicateActivePendingPCount: 0,
        warnings: [],
        failures: [],
      };
    },
    milestone3: async () => {
      events.push("verify:milestone3");
      return { ok: true, allColumnsPresent: true, allIndexesPresent: true, failures: [] };
    },
    milestone4: async () => {
      events.push("verify:milestone4");
      return { ok: true, tableExists: true, allColumnsPresent: true, allIndexesPresent: true, failures: [] };
    },
    milestone5: async () => {
      events.push("verify:milestone5");
      return { ok: true, allColumnsPresent: true, hasStatusConstraint: true, hasActiveIndex: true, failures: [] };
    },
  };
}

/**
 * Loads server/index.js in an isolated require.cache context with a stubbed db.js
 * so module-load side effects and singleton initialization can be verified cleanly.
 */
function loadServerWithMockDb(querySpy) {
  const indexPath = require.resolve(path.join(serverDir, "index.js"));
  const dbPath = require.resolve(path.join(serverDir, "db.js"));
  const auditPath = require.resolve(path.join(serverDir, "auditLogger.js"));
  const coreRuntimePath = require.resolve(path.join(serverDir, "migrations", "core_runtime_schema.js"));
  const m1Path = require.resolve(path.join(serverDir, "migrations", "milestone1_batch_identity.js"));
  const s17Path = require.resolve(path.join(serverDir, "migrations", "step17_batch_rename_notifications.js"));
  const m2Path = require.resolve(path.join(serverDir, "migrations", "milestone2_stock_movements.js"));
  const m3Path = require.resolve(path.join(serverDir, "migrations", "milestone3_sales_returns_linking.js"));
  const m4Path = require.resolve(path.join(serverDir, "migrations", "milestone4_return_allocations.js"));
  const m5Path = require.resolve(path.join(serverDir, "migrations", "milestone5_sales_returns_cancellation.js"));
  const stockPath = require.resolve(path.join(serverDir, "stockService.js"));
  const importPath = require.resolve(path.join(serverDir, "openingStockImportService.js"));
  const ledgerPath = require.resolve(path.join(serverDir, "ledgerService.js"));

  const trackedPaths = [
    indexPath, dbPath, auditPath, coreRuntimePath, m1Path, s17Path, m2Path, m3Path, m4Path, m5Path,
    stockPath, importPath, ledgerPath,
  ];
  const saved = new Map();
  for (const p of trackedPaths) {
    saved.set(p, require.cache[p]);
    delete require.cache[p];
  }

  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: {
      query: querySpy,
      withTransaction: async (arg1, arg2) => {
        const fn = typeof arg1 === "function" ? arg1 : arg2;
        return await fn({ query: querySpy });
      },
      pool: { end: async () => {} },
    },
  };

  try {
    return require(indexPath);
  } finally {
    // Restore original module cache entries for subsequent tests
    for (const p of trackedPaths) {
      if (saved.get(p)) {
        require.cache[p] = saved.get(p);
      } else {
        delete require.cache[p];
      }
    }
  }
}

test("Startup safety: requiring server/index.js has zero DB side effects and never calls app.listen()", async () => {
  let dbQueryCount = 0;
  const mod = loadServerWithMockDb(async () => {
    dbQueryCount += 1;
    return { rows: [] };
  });

  assert.equal(dbQueryCount, 0, "Requiring server/index.js must execute zero database queries");
  assert.equal(typeof mod.app, "function");
  assert.equal(typeof mod.initializeServer, "function");
  assert.equal(typeof mod.startServer, "function");
  assert.equal(typeof mod.verifyRequiredSchema, "function");
});

test("Startup safety: startServer executes connectivity, init DDL, and M1..M5/Step17 checks in exact order strictly BEFORE app.listen()", async () => {
  const mod = loadServerWithMockDb(async () => ({ rows: [] }));
  const events = [];
  let listenCalls = 0;

  const mockDb = {
    query: async (sql) => {
      events.push(`db:${String(sql).trim()}`);
      if (String(sql).includes("SELECT NOW()")) {
        return { rows: [{ now: "2026-12-31T00:00:00Z" }] };
      }
      return { rows: [] };
    },
  };

  const listenStub = mock.method(mod.app, "listen", (port, cb) => {
    events.push(`app.listen:${port}`);
    listenCalls += 1;
    const fakeServer = new EventEmitter();
    fakeServer.listening = true;
    fakeServer.close = (done) => {
      fakeServer.listening = false;
      if (done) done();
    };
    setImmediate(() => {
      if (cb) cb();
    });
    return fakeServer;
  });

  try {
    const server = await mod.startServer(54321, {
      force: true,
      db: mockDb,
      deps: {
        ensureAuditLogsTable: async () => {
          events.push("ensureAuditLogsTable");
        },
        ensureChallanNotesTable: async () => {
          events.push("ensureChallanNotesTable");
        },
        verifyCoreRuntimeColumns: async () => {
          events.push("verifyCoreRuntimeColumns");
        },
        verifyRequiredSchema: async (client) => {
          return await mod.verifyRequiredSchema(client, makePassingVerifiers(events));
        },
      },
    });

    assert.equal(listenCalls, 1);
    assert.deepEqual(events, [
      "db:SELECT NOW()",
      "ensureAuditLogsTable",
      "ensureChallanNotesTable",
      "verifyCoreRuntimeColumns",
      "verify:milestone1",
      "verify:step17",
      "verify:milestone2",
      "verify:milestone3",
      "verify:milestone4",
      "verify:milestone5",
      "app.listen:54321",
    ]);
    await new Promise((resolve) => server.close(resolve));
  } finally {
    listenStub.mock.restore();
  }
});

test("Startup safety: initializeServer is repeatable and coalesces concurrent startup calls to one pass", async () => {
  const events = [];
  const mod = loadServerWithMockDb(async (sql) => {
    const trimmed = String(sql).trim();
    if (trimmed === "SELECT NOW()") {
      events.push("SELECT NOW()");
      await new Promise((r) => setTimeout(r, 25));
      return { rows: [{ now: "2026-12-31T00:00:00Z" }] };
    }
    if (trimmed.includes("current_schema()")) {
      return { rows: [{ schema_name: "public" }] };
    }
    if (trimmed.includes("pg_constraint")) {
      return { rows: [{ def: "CHECK (status IN ('Pending', 'Confirmed', 'Partial', 'Delivered', 'Cancelled'))" }] };
    }
    if (trimmed.includes("pg_indexes")) {
      return {
        rows: [
          { indexname: "idx_batches_product_id" },
          { indexname: "idx_batches_prod_id_norm_batch" },
          { indexname: "idx_batch_rename_history_batch_id" },
          { indexname: "idx_batch_rename_history_changed_at" },
          { indexname: "idx_purchases_batch_id" },
          { indexname: "idx_purchases_product_id" },
          { indexname: "idx_sales_batch_id" },
          { indexname: "idx_sales_product_id" },
          { indexname: "idx_sales_returns_batch_id" },
          { indexname: "idx_sales_returns_product_id" },
          { indexname: "idx_challans_batch_id" },
          { indexname: "idx_challans_product_id" },
          { indexname: "idx_holds_batch_id" },
          { indexname: "idx_holds_product_id" },
          { indexname: "idx_stock_movements_batch_date" },
          { indexname: "idx_stock_movements_product_date" },
          { indexname: "idx_stock_movements_source" },
          { indexname: "idx_sales_returns_sales_id" },
          { indexname: "idx_sales_returns_challan_id" },
          { indexname: "idx_sales_returns_return_type" },
          { indexname: "idx_sales_return_allocations_return_id" },
          { indexname: "idx_sales_return_allocations_challan_id" },
          { indexname: "idx_sales_return_allocations_sales_id" },
        ],
      };
    }
    if (trimmed.includes("CREATE TABLE IF NOT EXISTS challan_notes")) {
      events.push("ensureChallanNotesTable");
    }
    if (trimmed.includes("CREATE TABLE IF NOT EXISTS audit_logs")) {
      events.push("ensureAuditLogsTable");
    }
    return { rows: [] };
  });

  // Load real modules cleanly for verifyRequiredSchema only inside mock? Better: use real singleton with mocked verifiers by resetting cache?
  // Note: default no-options initializeServer() exercises the real singleton promise lock!
  // Let's stub verifyRequiredSchema cleanly on the underlying required verifier modules before requiring index.js cleanly, OR verify concurrency via spy:
  const indexPath = require.resolve(path.join(serverDir, "index.js"));
  const dbPath = require.resolve(path.join(serverDir, "db.js"));
  const auditPath = require.resolve(path.join(serverDir, "auditLogger.js"));
  const verPaths = [
    require.resolve(path.join(serverDir, "migrations", "core_runtime_schema.js")),
    require.resolve(path.join(serverDir, "migrations", "milestone1_batch_identity.js")),
    require.resolve(path.join(serverDir, "migrations", "step17_batch_rename_notifications.js")),
    require.resolve(path.join(serverDir, "migrations", "milestone2_stock_movements.js")),
    require.resolve(path.join(serverDir, "migrations", "milestone3_sales_returns_linking.js")),
    require.resolve(path.join(serverDir, "migrations", "milestone4_return_allocations.js")),
    require.resolve(path.join(serverDir, "migrations", "milestone5_sales_returns_cancellation.js")),
  ];
  const saved = new Map();
  for (const p of [indexPath, dbPath, auditPath, ...verPaths]) {
    saved.set(p, require.cache[p]);
    delete require.cache[p];
  }

  let selectNowCalls = 0;
  let auditCalls = 0;
  let m1Calls = 0;
  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: {
      query: async (sql) => {
        const s = String(sql).trim();
        if (s === "SELECT NOW()") {
          selectNowCalls += 1;
          await new Promise((r) => setTimeout(r, 25));
          return { rows: [{ now: "2026-12-31T00:00:00Z" }] };
        }
        if (s.includes("current_schema()")) return { rows: [{ schema_name: "public" }] };
        if (s.includes("pg_constraint")) {
          return { rows: [{ def: "CHECK (status IN ('Pending', 'Confirmed', 'Partial', 'Delivered', 'Cancelled'))" }] };
        }
        return { rows: [] };
      },
      withTransaction: async (a1, a2) => (typeof a1 === "function" ? a1 : a2)({ query: async () => ({ rows: [] }) }),
      pool: { end: async () => {} },
    },
  };
  require.cache[auditPath] = {
    id: auditPath,
    filename: auditPath,
    loaded: true,
    exports: {
      ensureAuditLogsTable: async () => {
        auditCalls += 1;
      },
      resolveActor: () => ({}),
      logAudit: async () => {},
    },
  };
  const passVerifiers = makePassingVerifiers(events);
  const expNames = [
    ["verifyCoreRuntimeSchema", async () => ({ ok: true, failures: [] })],
    ["verifyMigration", passVerifiers.milestone1],
    ["verifyStep17Migration", passVerifiers.step17],
    ["verifyMigration", passVerifiers.milestone2],
    ["verifyMilestone3Migration", passVerifiers.milestone3],
    ["verifyMilestone4Migration", passVerifiers.milestone4],
    ["verifyMilestone5Migration", passVerifiers.milestone5],
  ];
  verPaths.forEach((p, idx) => {
    const [fnName, fn] = expNames[idx];
    require.cache[p] = {
      id: p,
      filename: p,
      loaded: true,
      exports: {
        [fnName]: async (...args) => {
          if (idx === 1) m1Calls += 1;
          return await fn(...args);
        },
      },
    };
  });

  try {
    const freshMod = require(indexPath);
    const [r1, r2] = await Promise.all([
      freshMod.initializeServer(),
      freshMod.initializeServer(),
    ]);
    const r3 = await freshMod.initializeServer();

    assert.equal(r1.ok, true);
    assert.strictEqual(r1, r2);
    assert.strictEqual(r2, r3);
    assert.equal(selectNowCalls, 1, "Concurrent initializeServer calls must execute SELECT NOW() once");
    assert.equal(auditCalls, 1, "ensureAuditLogsTable must execute once across repeated initializeServer calls");
    assert.equal(m1Calls, 1, "Migration verification must execute once across repeated initializeServer calls");
  } finally {
    for (const p of [indexPath, dbPath, auditPath, ...verPaths]) {
      if (saved.get(p)) require.cache[p] = saved.get(p);
      else delete require.cache[p];
    }
  }
  assert.ok(mod);
});

test("Startup safety: rejects startServer and NEVER calls app.listen() when initialization or any required migration fails", async () => {
  const mod = loadServerWithMockDb(async () => ({ rows: [] }));
  let listenCalls = 0;
  const listenStub = mock.method(mod.app, "listen", () => {
    listenCalls += 1;
    return new EventEmitter();
  });

  const healthyDb = {
    query: async (sql) => {
      if (String(sql).includes("SELECT NOW()")) {
        return { rows: [{ now: "2026-12-31T00:00:00Z" }] };
      }
      return { rows: [] };
    },
  };

  try {
    // 1. Failing DB connectivity
    await assert.rejects(
      () =>
        mod.startServer(54322, {
          force: true,
          db: {
            query: async () => {
              throw new Error("ECONNREFUSED DB unreachable");
            },
          },
        }),
      /ECONNREFUSED DB unreachable/,
    );

    // 2. Failing required initialization step (must NOT be swallowed)
    await assert.rejects(
      () =>
        mod.startServer(54323, {
          force: true,
          db: healthyDb,
          deps: {
            ensureAuditLogsTable: async () => {
              throw new Error("audit_logs DDL permission denied");
            },
          },
        }),
      /audit_logs DDL permission denied/,
    );

    await assert.rejects(
      () =>
        mod.startServer(54324, {
          force: true,
          db: healthyDb,
          deps: {
            ensureAuditLogsTable: async () => {},
            ensureChallanNotesTable: async () => {},
            verifyCoreRuntimeColumns: async () => {
              throw new Error("core runtime column error");
            },
          },
        }),
      /core runtime column error/,
    );

    // 3. Individual failures across each of the 6 required migrations
    const cases = [
      ["milestone1", /Milestone 1/],
      ["step17", /Step 17/],
      ["milestone2", /Milestone 2/],
      ["milestone3", /Milestone 3/],
      ["milestone4", /Milestone 4/],
      ["milestone5", /Milestone 5/],
    ];

    for (const [key, pattern] of cases) {
      const verifiers = makePassingVerifiers();
      verifiers[key] = async () => ({
        ok: false,
        failures: [`Simulated ${key} missing`],
      });

      await assert.rejects(
        () =>
          mod.startServer(54325, {
            force: true,
            db: healthyDb,
            deps: {
              ensureAuditLogsTable: async () => {},
              ensureChallanNotesTable: async () => {},
              verifyCoreRuntimeColumns: async () => {},
            },
            verifiers,
          }),
        (err) => err.code === "MIGRATION_SCHEMA_INCOMPLETE" && pattern.test(err.message),
      );
    }

    assert.equal(
      listenCalls,
      0,
      "app.listen() must NEVER be called when DB connectivity, initialization, or migration verification fails",
    );
  } finally {
    listenStub.mock.restore();
  }
});

test("Startup safety (PostgreSQL sonaply_erp_test): fails when migrations incomplete; boots cleanly once ready and preserves zero-qty & legacy rows without mutation", async () => {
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

  const db = require("../db");
  try {
    const idCheck = await db.query(`SELECT current_database() AS name`);
    assert.equal(idCheck.rows[0].name, TEST_DB_NAME);

    // Phase A1: Missing legacy core column must block startServer BEFORE listening (no ALTER TABLE at boot!)
    const schemaSql = fs.readFileSync(path.join(serverDir, "schema.sql"), "utf8");
    await db.query(schemaSql);
    await db.query(`ALTER TABLE challans DROP COLUMN IF EXISTS is_built`);

    const serverMod = require("../index");
    let listenCalls = 0;
    const origListen = serverMod.app.listen.bind(serverMod.app);
    const spyListen = mock.method(serverMod.app, "listen", (...args) => {
      listenCalls += 1;
      return origListen(...args);
    });

    try {
      await assert.rejects(
        () => serverMod.startServer(0, { force: true }),
        (err) =>
          err.code === "CORE_RUNTIME_SCHEMA_INCOMPLETE" &&
          /challans\.is_built/.test(err.message),
      );
      assert.equal(listenCalls, 0, "Missing core column must block app.listen() without auto-ALTER");

      // Apply core_runtime_schema explicitly -> now break Step 17, Milestone 2, Milestone 5
      await require("../migrations/core_runtime_schema").applyCoreRuntimeSchema();
      await db.query(`DROP INDEX IF EXISTS idx_batch_rename_history_pending`);
      await db.query(`ALTER TABLE sales_returns DROP COLUMN IF EXISTS cancel_notes`);
      await db.query(`DROP INDEX IF EXISTS idx_challans_unique_active_p`);

      await assert.rejects(
        () => serverMod.startServer(0, { force: true }),
        (err) =>
          err.code === "MIGRATION_SCHEMA_INCOMPLETE" &&
          /Step 17/.test(err.message) &&
          /Milestone 2/.test(err.message) &&
          /Milestone 5/.test(err.message),
      );
      assert.equal(listenCalls, 0, "Incomplete migrations must block app.listen()");

      // Phase B: Repair Step 17, Milestone 2 index (using duplicate P- case to test non-silent warning + zero mutation!), Milestone 5
      await require("../migrations/step17_batch_rename_notifications").applyStep17Migration();
      await require("../migrations/milestone5_sales_returns_cancellation").applyMilestone5Migration();

      // Seed historical edge records that MUST NOT be deleted or rewritten on startup:
      const prodId = (
        await db.query(
          `INSERT INTO products (name, category, status) VALUES ('HIST-PROD', 'ACRIKA', 'Active') RETURNING id`,
        )
      ).rows[0].id;
      const batchId = (
        await db.query(
          `INSERT INTO batches (product_id, product_name, category, batch_number, quantity, available_qty, display_qty, is_nil, status)
           VALUES ($1, 'HIST-PROD', 'ACRIKA', '', 10, 10, 0, TRUE, 'Active') RETURNING id`,
          [prodId],
        )
      ).rows[0].id;
      const purchaseId = (
        await db.query(
          `INSERT INTO purchases (product_id, batch_id, supplier_name, product_name, category, quantity, rate, total_amount, batch_number)
           VALUES ($1, $2, 'SUP-1', 'HIST-PROD', 'ACRIKA', 10, 100, 1000, '') RETURNING id`,
          [prodId, batchId],
        )
      ).rows[0].id;
      const saleId = (
        await db.query(
          `INSERT INTO sales (product_id, batch_id, order_no, customer, product, category, ordered_qty, delivered_qty, pending_qty, batch_no, status)
           VALUES ($1, $2, 'ORD-STARTUP-1', 'HIST-CLIENT', 'HIST-PROD', 'Regular', 20, 5, 15, '0', 'Partial') RETURNING id`,
          [prodId, batchId],
        )
      ).rows[0].id;

      // Zero-quantity cancelled challan, NULL delivery_date delivered challan, mixed CH- status, and duplicate Pending P- drafts
      const chZeroId = (
        await db.query(
          `INSERT INTO challans (product_id, batch_id, challan_no, sales_id, customer, product, batch_no, quantity, status, is_cancelled, restored_qty)
           VALUES ($1, $2, 'CH-ZERO-HIST', $3, 'HIST-CLIENT', 'HIST-PROD', '0', 0, 'Cancelled', TRUE, 0) RETURNING id`,
          [prodId, batchId, saleId],
        )
      ).rows[0].id;
      const chNullDelivId = (
        await db.query(
          `INSERT INTO challans (product_id, batch_id, challan_no, sales_id, customer, product, batch_no, quantity, status, is_cancelled, delivery_date)
           VALUES ($1, $2, 'CH-MIX-01', $3, 'HIST-CLIENT', 'HIST-PROD', '0', 5, 'Delivered', FALSE, NULL) RETURNING id`,
          [prodId, batchId, saleId],
        )
      ).rows[0].id;
      const chMixedPendingId = (
        await db.query(
          `INSERT INTO challans (product_id, batch_id, challan_no, sales_id, customer, product, batch_no, quantity, status, is_cancelled)
           VALUES ($1, $2, 'CH-MIX-01', $3, 'HIST-CLIENT', 'HIST-PROD', '0', 3, 'Pending', FALSE) RETURNING id`,
          [prodId, batchId, saleId],
        )
      ).rows[0].id;
      const chDupP1Id = (
        await db.query(
          `INSERT INTO challans (product_id, batch_id, challan_no, sales_id, customer, product, batch_no, quantity, status, is_cancelled)
           VALUES ($1, $2, 'P-HIST-1', $3, 'HIST-CLIENT', 'HIST-PROD', '0', 9, 'Pending', FALSE) RETURNING id`,
          [prodId, batchId, saleId],
        )
      ).rows[0].id;
      const chDupP2Id = (
        await db.query(
          `INSERT INTO challans (product_id, batch_id, challan_no, sales_id, customer, product, batch_no, quantity, status, is_cancelled)
           VALUES ($1, $2, 'P-HIST-2', $3, 'HIST-CLIENT', 'HIST-PROD', '0', 8, 'Pending', FALSE) RETURNING id`,
          [prodId, batchId, saleId],
        )
      ).rows[0].id;

      // Capture Milestone 2 verification directly -> must report duplicateActivePendingPCount = 1 and warning cleanly!
      const m2Ver = await require("../migrations/milestone2_stock_movements").verifyMigration(db);
      assert.equal(m2Ver.ok, true);
      assert.equal(m2Ver.uniqueActivePIndexExists, false);
      assert.equal(m2Ver.duplicateActivePendingPCount, 1);
      assert.ok(m2Ver.duplicateActivePendingPSalesIds.includes(saleId));
      assert.ok(m2Ver.warnings.length >= 1);

      // Boot HTTP server cleanly + verify repeated initialization preserves data
      const httpServer = await serverMod.startServer(0, { force: true });
      try {
        assert.equal(listenCalls, 1);
        const addr = httpServer.address();
        const res = await new Promise((resolve, reject) => {
          http.get(`http://127.0.0.1:${addr.port}/api/sales/recent-batch-updates`, (r) => {
            let body = "";
            r.on("data", (c) => (body += c));
            r.on("end", () => resolve({ status: r.statusCode, body }));
          }).on("error", reject);
        });
        assert.equal(res.status, 200);

        // Run initializeServer again -> must be idempotent and leave every historical row unchanged
        const init2 = await serverMod.initializeServer({ force: true });
        assert.equal(init2.ok, true);
        assert.ok(init2.warnings.some((w) => w.includes("idx_challans_unique_active_p")));

        const zeroRow = (await db.query(`SELECT id, quantity, is_cancelled FROM challans WHERE id = $1`, [chZeroId])).rows[0];
        assert.deepEqual(zeroRow, { id: chZeroId, quantity: 0, is_cancelled: true });

        const delivRow = (await db.query(`SELECT delivery_date, challan_no FROM challans WHERE id = $1`, [chNullDelivId])).rows[0];
        assert.equal(delivRow.delivery_date, null);
        assert.equal(delivRow.challan_no, "CH-MIX-01");

        const mixRow = (await db.query(`SELECT challan_no, status FROM challans WHERE id = $1`, [chMixedPendingId])).rows[0];
        assert.equal(mixRow.challan_no, "CH-MIX-01");
        assert.equal(mixRow.status, "Pending");

        const pRows = (await db.query(`SELECT id, challan_no, quantity FROM challans WHERE id = ANY($1::uuid[]) ORDER BY challan_no`, [[chDupP1Id, chDupP2Id]])).rows;
        assert.deepEqual(pRows, [
          { id: chDupP1Id, challan_no: "P-HIST-1", quantity: 9 },
          { id: chDupP2Id, challan_no: "P-HIST-2", quantity: 8 },
        ]);

        const batchRow = (await db.query(`SELECT batch_number, display_qty FROM batches WHERE id = $1`, [batchId])).rows[0];
        assert.equal(batchRow.batch_number, "");
        assert.equal(batchRow.display_qty, 0);

        const purchaseRow = (await db.query(`SELECT batch_number FROM purchases WHERE id = $1`, [purchaseId])).rows[0];
        assert.equal(purchaseRow.batch_number, "");
      } finally {
        await new Promise((resolve) => httpServer.close(resolve));
      }
    } finally {
      spyListen.mock.restore();
    }
  } finally {
    await db.pool.end();
    const adminCleanup = new Client(pgAdminConfig);
    await adminCleanup.connect();
    try {
      await adminCleanup.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [TEST_DB_NAME],
      );
      await adminCleanup.query(`DROP DATABASE IF EXISTS ${TEST_DB_NAME}`);
    } finally {
      await adminCleanup.end();
    }
  }
});
