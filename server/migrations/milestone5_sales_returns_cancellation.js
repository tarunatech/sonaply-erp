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
    WHERE table_schema = 'public' AND table_name = 'sales_returns'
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
  const colsRes = await client.query(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'sales_returns'
      AND column_name IN ('status', 'cancelled_at', 'cancelled_by', 'cancel_notes')
  `);
  const foundCols = colsRes.rows.map((r) => r.column_name);
  const expectedCols = ["status", "cancelled_at", "cancelled_by", "cancel_notes"];
  const missingColumns = expectedCols.filter((c) => !foundCols.includes(c));

  const conRes = await client.query(`
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'sales_returns'::regclass
      AND conname = 'sales_returns_status_check'
  `);
  const hasStatusConstraint = conRes.rows.length > 0;

  const idxRes = await client.query(`
    SELECT indexname
    FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'sales_returns'
      AND indexname = 'idx_sales_returns_active'
  `);
  const hasActiveIndex = idxRes.rows.length > 0;

  return {
    allColumnsPresent: missingColumns.length === 0,
    missingColumns,
    hasStatusConstraint,
    hasActiveIndex,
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
        console.log("=== MILESTONE 5 VERIFICATION ===");
        console.log(JSON.stringify(await verifyMilestone5Migration(), null, 2));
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
