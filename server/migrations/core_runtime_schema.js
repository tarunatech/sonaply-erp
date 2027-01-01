const db = require("../db");

/**
 * Core Runtime Schema Pre-Cutover Migration & Read-Only Startup Verifier
 *
 * Covers legacy pre-Milestone columns (previously applied via `ALTER TABLE` on boot
 * inside `server/index.js` and legacy `server/migrate.js` Steps 2/6/8):
 *   - challans: is_cancelled, cancelled_at, is_built, bill_no, restored_qty,
 *               is_challan_generated, updated_at, is_order, delivered_at,
 *               delivery_date, stock_category
 *   - sales: delivered_at, damage_qty, is_order, stock_category,
 *            estimated_delivery_date, plus sales_status_check
 *   - holds: held_qty
 *   - batches: display_qty, hold_qty, stock_maintain, is_dead_stock
 *
 * Supports:
 *   --preview   Read-only check reporting any missing legacy columns/constraints
 *   --apply     Transactional, additive DDL-only application (never rewrites historical rows)
 *   --verify    Read-only strict verification used by CLI & server startup
 */

const CORE_COLUMN_SPECS = [
  { table: "challans", column: "is_cancelled", type: "boolean", ddl: "BOOLEAN DEFAULT FALSE" },
  { table: "challans", column: "cancelled_at", type: "timestamp without time zone", ddl: "TIMESTAMP" },
  { table: "challans", column: "is_built", type: "boolean", ddl: "BOOLEAN DEFAULT FALSE" },
  { table: "challans", column: "bill_no", type: "text", ddl: "TEXT" },
  { table: "challans", column: "restored_qty", type: "integer", ddl: "INTEGER" },
  { table: "challans", column: "is_challan_generated", type: "boolean", ddl: "BOOLEAN DEFAULT FALSE" },
  { table: "challans", column: "updated_at", type: "timestamp without time zone", ddl: "TIMESTAMP DEFAULT CURRENT_TIMESTAMP" },
  { table: "challans", column: "is_order", type: "boolean", ddl: "BOOLEAN DEFAULT FALSE" },
  { table: "challans", column: "delivered_at", type: "timestamp without time zone", ddl: "TIMESTAMP" },
  { table: "challans", column: "delivery_date", type: "date", ddl: "DATE" },
  { table: "challans", column: "stock_category", type: "text", ddl: "TEXT DEFAULT 'Available'" },
  { table: "sales", column: "delivered_at", type: "timestamp without time zone", ddl: "TIMESTAMP" },
  { table: "sales", column: "damage_qty", type: "integer", ddl: "INTEGER DEFAULT 0" },
  { table: "sales", column: "is_order", type: "boolean", ddl: "BOOLEAN DEFAULT FALSE" },
  { table: "sales", column: "stock_category", type: "text", ddl: "TEXT DEFAULT 'Available'" },
  { table: "sales", column: "estimated_delivery_date", type: "date", ddl: "DATE" },
  { table: "holds", column: "held_qty", type: "integer", ddl: "INTEGER" },
  { table: "batches", column: "display_qty", type: "integer", ddl: "INTEGER DEFAULT 0" },
  { table: "batches", column: "hold_qty", type: "integer", ddl: "INTEGER DEFAULT 0" },
  { table: "batches", column: "stock_maintain", type: "integer", ddl: "INTEGER DEFAULT 0" },
  { table: "batches", column: "is_dead_stock", type: "boolean", ddl: "BOOLEAN DEFAULT FALSE" },
];

async function verifyCoreRuntimeSchema(client = db) {
  const schemaRes = await client.query(`SELECT current_schema() AS schema_name`);
  const schemaName = schemaRes.rows[0]?.schema_name || "public";

  const failures = [];
  const missingColumns = [];
  const typeMismatches = [];

  const targetTables = Array.from(new Set(CORE_COLUMN_SPECS.map((s) => s.table)));
  const tblRes = await client.query(
    `SELECT t.tbl, to_regclass(format('%I.%I', $1::text, t.tbl)) IS NOT NULL AS exists
     FROM unnest($2::text[]) AS t(tbl)`,
    [schemaName, targetTables],
  );
  const existingTables = new Set(tblRes.rows.filter((r) => r.exists).map((r) => r.tbl));
  const missingTables = targetTables.filter((t) => !existingTables.has(t));
  for (const t of missingTables) {
    failures.push(`Missing core table "${t}"`);
  }

  const colRes = await client.query(
    `SELECT table_name, column_name, data_type
     FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = ANY($2::text[])`,
    [schemaName, targetTables],
  );
  const actualCols = new Map(
    colRes.rows.map((r) => [`${r.table_name}.${r.column_name}`, r.data_type]),
  );

  for (const spec of CORE_COLUMN_SPECS) {
    const key = `${spec.table}.${spec.column}`;
    if (!existingTables.has(spec.table)) {
      missingColumns.push(key);
      continue;
    }
    const actualType = actualCols.get(key);
    if (!actualType) {
      missingColumns.push(key);
      failures.push(`Missing core column ${key}`);
    } else if (actualType !== spec.type) {
      typeMismatches.push(`${key} (found "${actualType}", expected "${spec.type}")`);
      failures.push(`Core column ${key} has type "${actualType}" (expected "${spec.type}")`);
    }
  }

  let salesStatusConstraintValid = false;
  if (existingTables.has("sales")) {
    const conRes = await client.query(
      `SELECT pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con
       JOIN pg_class cls ON cls.oid = con.conrelid
       JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
       WHERE nsp.nspname = $1
         AND cls.relname = 'sales'
         AND con.conname = 'sales_status_check'
         AND con.contype = 'c'`,
      [schemaName],
    );
    const def = String(conRes.rows[0]?.def || "").toLowerCase();
    salesStatusConstraintValid =
      def.includes("'pending'") &&
      def.includes("'confirmed'") &&
      def.includes("'partial'") &&
      def.includes("'delivered'") &&
      def.includes("'cancelled'");
    if (!salesStatusConstraintValid) {
      failures.push(
        "Missing or outdated sales.sales_status_check constraint (must allow Pending, Confirmed, Partial, Delivered, Cancelled)",
      );
    }
  }

  return {
    ok: failures.length === 0,
    schemaName,
    missingTables,
    missingColumns,
    typeMismatches,
    salesStatusConstraintValid,
    checkedColumnsCount: CORE_COLUMN_SPECS.length,
    failures,
  };
}

async function generatePreview(client = db) {
  const verified = await verifyCoreRuntimeSchema(client);
  return {
    ...verified,
    needsChanges: !verified.ok,
    readyToApply: verified.missingTables.length === 0 && verified.typeMismatches.length === 0,
    willModifyExistingRows: false,
  };
}

async function applyCoreRuntimeSchema(externalClient = null) {
  return await db.withTransaction(externalClient, async (client) => {
    const pre = await verifyCoreRuntimeSchema(client);
    if (pre.missingTables.length > 0) {
      throw new Error(
        `Cannot apply core runtime schema: missing base table(s): ${pre.missingTables.join(", ")}`,
      );
    }
    if (pre.typeMismatches.length > 0) {
      throw new Error(
        `Cannot apply core runtime schema: column type conflict(s): ${pre.typeMismatches.join("; ")}`,
      );
    }

    for (const spec of CORE_COLUMN_SPECS) {
      await client.query(
        `ALTER TABLE "${spec.table}" ADD COLUMN IF NOT EXISTS "${spec.column}" ${spec.ddl}`,
      );
    }

    if (!pre.salesStatusConstraintValid) {
      await client.query(`ALTER TABLE sales DROP CONSTRAINT IF EXISTS sales_status_check`);
      await client.query(
        `ALTER TABLE sales ADD CONSTRAINT sales_status_check CHECK (status IN ('Pending', 'Confirmed', 'Partial', 'Delivered', 'Cancelled'))`,
      );
    }

    const post = await verifyCoreRuntimeSchema(client);
    if (!post.ok) {
      throw new Error(`Post-apply core runtime schema verification failed: ${post.failures.join("; ")}`);
    }

    return {
      schemaUpdated: true,
      appliedMissingColumnsCount: pre.missingColumns.length,
      verified: post,
    };
  });
}

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  (async () => {
    try {
      if (args.has("--preview")) {
        const preview = await generatePreview();
        console.log("=== CORE RUNTIME SCHEMA PREVIEW ===");
        console.log(JSON.stringify(preview, null, 2));
        if (!preview.readyToApply) process.exitCode = 1;
      } else if (args.has("--verify")) {
        const verification = await verifyCoreRuntimeSchema();
        console.log("=== CORE RUNTIME SCHEMA VERIFICATION ===");
        console.log(JSON.stringify(verification, null, 2));
        if (!verification.ok) process.exitCode = 1;
      } else if (args.has("--apply")) {
        console.log("=== CORE RUNTIME SCHEMA APPLY ===");
        console.log(JSON.stringify(await applyCoreRuntimeSchema(), null, 2));
      } else {
        console.log(
          "Usage: node server/migrations/core_runtime_schema.js [--preview | --apply | --verify]",
        );
      }
    } catch (err) {
      console.error("Core runtime schema script failed:", err.message || err);
      process.exitCode = 1;
    } finally {
      if (db.pool && typeof db.pool.end === "function") {
        await db.pool.end();
      }
    }
  })();
}

module.exports = {
  CORE_COLUMN_SPECS,
  generatePreview,
  applyCoreRuntimeSchema,
  verifyCoreRuntimeSchema,
};
