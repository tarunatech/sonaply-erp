const db = require("../db");

/**
 * Milestone 5: Non-Destructive Sales Return Cancellation Metadata
 *
 * Strictly additive / idempotent:
 * - Adds canonical cancellation `status` ('Active' | 'Cancelled', default 'Active')
 *   plus `cancelled_at`, `cancelled_by`, `cancel_notes` on `sales_returns`.
 * - Adds a partial index for active sales returns (`WHERE status = 'Active'`).
 * - Leaves all existing sales_returns rows as 'Active' and never rewrites stock_movements.
 *
 * Supports:
 *   --preview   Read-only readiness check
 *   --apply     Applies schema changes inside a transaction
 *   --verify    Verifies columns, constraints, and indexes
 */

async function generatePreview(client = db) {
  const colsRes = await client.query(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = 'sales_returns'
  `);
  const existingCols = new Set(colsRes.rows.map((r) => r.column_name));
  const totalRes = await client.query(
    `SELECT COUNT(*)::int AS cnt FROM sales_returns`,
  );

  return {
    hasStatusColumn: existingCols.has("status"),
    hasCancelledAtColumn: existingCols.has("cancelled_at"),
    hasCancelledByColumn: existingCols.has("cancelled_by"),
    hasCancelNotesColumn: existingCols.has("cancel_notes"),
    existingReturnsCount: totalRes.rows[0]?.cnt || 0,
    willPreserveAllExistingRowsAsActive: true,
    willModifyStockMovements: false,
  };
}

async function applyMilestone5Migration(externalClient = null) {
  return await db.withTransaction(externalClient, async (client) => {
    await client.query(
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'Active'`,
    );
    await client.query(
      `UPDATE sales_returns SET status = 'Active' WHERE status IS NULL`,
    );
    await client.query(
      `ALTER TABLE sales_returns ALTER COLUMN status SET DEFAULT 'Active'`,
    );
    await client.query(
      `ALTER TABLE sales_returns ALTER COLUMN status SET NOT NULL`,
    );
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'sales_returns_status_check'
            AND conrelid = format('%I.sales_returns', current_schema())::regclass
        ) THEN
          ALTER TABLE sales_returns
            ADD CONSTRAINT sales_returns_status_check
            CHECK (status IN ('Active', 'Cancelled'));
        END IF;
      END $$;
    `);

    await client.query(
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ`,
    );
    await client.query(
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS cancelled_by TEXT`,
    );
    await client.query(
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS cancel_notes TEXT`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_sales_returns_active ON sales_returns(return_type, challan_id, batch_id) WHERE status = 'Active'`,
    );

    return {
      schemaUpdated: true,
      salesReturnsCancellationReady: true,
    };
  });
}

async function verifyMilestone5Migration(client = db) {
  const schemaRes = await client.query(`SELECT current_schema() AS schema_name`);
  const schemaName = schemaRes.rows[0]?.schema_name || "public";

  const tblRes = await client.query(
    `SELECT to_regclass(format('%I.%I', $1::text, 'sales_returns')) IS NOT NULL AS exists`,
    [schemaName],
  );
  const expectedCols = ["status", "cancelled_at", "cancelled_by", "cancel_notes"];
  if (!tblRes.rows[0]?.exists) {
    return {
      ok: false,
      tableExists: false,
      allColumnsPresent: false,
      missingColumns: expectedCols,
      hasStatusConstraint: false,
      hasActiveIndex: false,
      isStatusNotNull: false,
      failures: ["Missing table sales_returns"],
    };
  }

  const colsRes = await client.query(
    `SELECT column_name, is_nullable, column_default
     FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = 'sales_returns'
       AND column_name = ANY($2::text[])`,
    [schemaName, expectedCols],
  );
  const foundCols = colsRes.rows.map((r) => r.column_name);
  const missingColumns = expectedCols.filter((c) => !foundCols.includes(c));
  const statusCol = colsRes.rows.find((r) => r.column_name === "status");
  const isStatusNotNull = Boolean(statusCol && statusCol.is_nullable === "NO");

  const conRes = await client.query(
    `SELECT con.conname, pg_get_constraintdef(con.oid) AS def
     FROM pg_constraint con
     JOIN pg_class cls ON cls.oid = con.conrelid
     JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
     WHERE nsp.nspname = $1 AND cls.relname = 'sales_returns'
       AND con.conname = 'sales_returns_status_check'
       AND con.contype = 'c'`,
    [schemaName],
  );
  const conDef = String(conRes.rows[0]?.def || "").toLowerCase();
  const hasStatusConstraint =
    conRes.rows.length > 0 && conDef.includes("'active'") && conDef.includes("'cancelled'");

  const idxRes = await client.query(
    `SELECT
       ARRAY(
         SELECT pg_get_indexdef(idx.indexrelid, k.ord::int4, true)
         FROM unnest(idx.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
         ORDER BY k.ord
       ) AS key_exprs,
       pg_get_expr(idx.indpred, idx.indrelid) AS predicate,
       idx.indisunique AS is_unique
     FROM pg_class icls
     JOIN pg_namespace insp ON insp.oid = icls.relnamespace
     JOIN pg_index idx ON idx.indexrelid = icls.oid
     JOIN pg_class tcls ON tcls.oid = idx.indrelid
     WHERE insp.nspname = $1
       AND tcls.relname = 'sales_returns'
       AND icls.relname = 'idx_sales_returns_active'
       AND idx.indisvalid = TRUE`,
    [schemaName],
  );
  const idxRow = idxRes.rows[0];
  const idxPred = String(idxRow?.predicate || "").toLowerCase();
  const keysOk =
    Array.isArray(idxRow?.key_exprs) &&
    idxRow.key_exprs.length === 3 &&
    idxRow.key_exprs[0] === "return_type" &&
    idxRow.key_exprs[1] === "challan_id" &&
    idxRow.key_exprs[2] === "batch_id";
  const hasActiveIndex =
    Boolean(idxRow) &&
    !idxRow.is_unique &&
    keysOk &&
    idxPred.includes("status") &&
    idxPred.includes("active");

  const failures = [];
  if (missingColumns.length > 0) {
    failures.push(`Missing Milestone 5 column(s): ${missingColumns.join(", ")}`);
  }
  if (!isStatusNotNull) {
    failures.push("sales_returns.status must be NOT NULL");
  }
  if (!hasStatusConstraint) {
    failures.push("Missing constraint sales_returns_status_check");
  }
  if (!hasActiveIndex) {
    failures.push("Missing or invalid partial index idx_sales_returns_active");
  }

  return {
    ok: failures.length === 0,
    tableExists: true,
    allColumnsPresent: missingColumns.length === 0,
    missingColumns,
    isStatusNotNull,
    hasStatusConstraint,
    hasActiveIndex,
    failures,
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  (async () => {
    try {
      if (args.includes("--preview")) {
        console.log("=== MILESTONE 5 MIGRATION PREVIEW ===");
        console.log(JSON.stringify(await generatePreview(), null, 2));
      } else if (args.includes("--verify")) {
        const verification = await verifyMilestone5Migration();
        console.log("=== MILESTONE 5 VERIFICATION ===");
        console.log(JSON.stringify(verification, null, 2));
        if (!verification.ok) process.exitCode = 1;
      } else if (args.includes("--apply")) {
        console.log("=== MILESTONE 5 APPLY ===");
        console.log(JSON.stringify(await applyMilestone5Migration(), null, 2));
      } else {
        console.log(
          "Usage: node server/migrations/milestone5_sales_returns_cancellation.js [--preview|--apply|--verify]",
        );
      }
    } catch (err) {
      console.error("Milestone 5 migration error:", err);
      process.exitCode = 1;
    } finally {
      if (db.pool) await db.pool.end();
    }
  })();
}

module.exports = {
  generatePreview,
  applyMilestone5Migration,
  verifyMilestone5Migration,
};
