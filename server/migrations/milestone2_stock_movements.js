const db = require("../db");

/**
 * Milestone 2: Stock Movement Ledger, Sales Cancelled Qty & Cancellation Safety Schema
 *
 * Strictly additive / idempotent:
 * - Adds sales.cancelled_qty DEFAULT 0 (never alters historical sales.ordered_qty)
 * - Creates stock_movements table + indexes (never fabricates historical movement rows)
 * - Creates partial unique index on active Pending P- challans only if no duplicates exist
 *
 * Supports:
 *   --preview   Read-only dry run reporting schema readiness and duplicate counts
 *   --apply     Applies schema changes transactionally (idempotent)
 *   --verify    Verifies post-migration schema & constraints
 */

async function generatePreview(client = db) {
  const cancelledCol = await client.query(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sales' AND column_name = 'cancelled_qty'`,
  );
  const movementsTable = await client.query(
    `SELECT to_regclass('public.stock_movements') IS NOT NULL AS exists`,
  );
  const dupActiveP = await client.query(`
    SELECT sales_id, COUNT(*)::int AS cnt
    FROM challans
    WHERE challan_no LIKE 'P-%' AND status = 'Pending' AND is_cancelled = FALSE AND sales_id IS NOT NULL
    GROUP BY sales_id
    HAVING COUNT(*) > 1
  `);
  const cancelledNullRestored = await client.query(`
    SELECT COUNT(*)::int AS cnt
    FROM challans
    WHERE is_cancelled = TRUE AND restored_qty IS NULL
  `);
  const cancelledZeroOrder = await client.query(`
    SELECT COUNT(*)::int AS cnt
    FROM sales
    WHERE status = 'Cancelled' AND ordered_qty = 0
  `);

  return {
    salesCancelledQtyExists: cancelledCol.rows.length > 0,
    stockMovementsTableExists: movementsTable.rows[0].exists,
    duplicateActivePendingPCount: dupActiveP.rows.length,
    historicalCancelledNullRestoredCount: cancelledNullRestored.rows[0].cnt,
    historicalCancelledZeroOrderedCount: cancelledZeroOrder.rows[0].cnt,
  };
}

async function applyMilestone2Migration(externalClient = null) {
  return await db.withTransaction(externalClient, async (client) => {
    await client.query(
      `ALTER TABLE sales ADD COLUMN IF NOT EXISTS cancelled_qty INTEGER NOT NULL DEFAULT 0`,
    );
    await client.query(
      `UPDATE sales SET cancelled_qty = 0 WHERE cancelled_qty IS NULL`,
    );

    await client.query(`
      CREATE TABLE IF NOT EXISTS stock_movements (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        movement_type TEXT NOT NULL CHECK (movement_type IN ('IN', 'OUT')),
        source_type TEXT NOT NULL,
        source_id TEXT,
        idempotency_key TEXT UNIQUE,
        product_id UUID REFERENCES products(id),
        batch_id UUID NOT NULL REFERENCES batches(id),
        stock_category TEXT NOT NULL DEFAULT 'Available' CHECK (stock_category IN ('Available', 'Display', 'Damage', 'Hold')),
        quantity INTEGER NOT NULL CHECK (quantity > 0),
        balance_before INTEGER NOT NULL,
        balance_after INTEGER NOT NULL,
        effective_date DATE NOT NULL DEFAULT CURRENT_DATE,
        notes TEXT,
        actor_id TEXT,
        actor_name TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_stock_movements_batch_date ON stock_movements(batch_id, effective_date, created_at)`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_stock_movements_product_date ON stock_movements(product_id, effective_date)`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_stock_movements_source ON stock_movements(source_type, source_id)`,
    );

    // Only create unique active Pending P- challan index if no duplicate rows remain
    const dupRes = await client.query(`
      SELECT 1 FROM challans
      WHERE challan_no LIKE 'P-%' AND status = 'Pending' AND is_cancelled = FALSE AND sales_id IS NOT NULL
      GROUP BY sales_id
      HAVING COUNT(*) > 1
      LIMIT 1
    `);
    let uniqueActivePCreated = false;
    if (dupRes.rows.length === 0) {
      await client.query(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_challans_unique_active_p ON challans(sales_id) WHERE challan_no LIKE 'P-%' AND status = 'Pending' AND is_cancelled = FALSE`,
      );
      uniqueActivePCreated = true;
    }

    return {
      schemaUpdated: true,
      salesCancelledQtyAdded: true,
      stockMovementsCreated: true,
      uniqueActivePCreated,
    };
  });
}

async function verifyMigration(client = db) {
  const cancelledCol = await client.query(
    `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sales' AND column_name = 'cancelled_qty'`,
  );
  const movementsTable = await client.query(
    `SELECT to_regclass('public.stock_movements') IS NOT NULL AS exists`,
  );
  const uniquePIdx = await client.query(
    `SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_challans_unique_active_p'`,
  );
  const stockMovementIndexes = await client.query(
    `SELECT indexname
     FROM pg_indexes
     WHERE schemaname = 'public'
       AND tablename = 'stock_movements'
       AND indexname = ANY($1::text[])`,
    [
      [
        "idx_stock_movements_batch_date",
        "idx_stock_movements_product_date",
        "idx_stock_movements_source",
      ],
    ],
  );
  const foundIndexes = new Set(stockMovementIndexes.rows.map((r) => r.indexname));
  const requiredIndexes = [
    "idx_stock_movements_batch_date",
    "idx_stock_movements_product_date",
    "idx_stock_movements_source",
  ];
  const missingStockMovementIndexes = requiredIndexes.filter(
    (name) => !foundIndexes.has(name),
  );
  const dupActiveP = await client.query(`
    SELECT COUNT(*)::int AS cnt
    FROM (
      SELECT sales_id
      FROM challans
      WHERE challan_no LIKE 'P-%' AND status = 'Pending' AND is_cancelled = FALSE AND sales_id IS NOT NULL
      GROUP BY sales_id
      HAVING COUNT(*) > 1
    ) sub
  `);

  return {
    salesCancelledQtyExists: cancelledCol.rows.length > 0,
    stockMovementsTableExists: movementsTable.rows[0].exists,
    stockMovementsIndexesExist: missingStockMovementIndexes.length === 0,
    missingStockMovementIndexes,
    uniqueActivePIndexExists: uniquePIdx.rows.length > 0,
    duplicateActivePendingPCount: dupActiveP.rows[0]?.cnt || 0,
  };
}

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  (async () => {
    let exitCode = 0;
    try {
      if (args.has("--preview")) {
        console.log("=== MILESTONE 2 MIGRATION PREVIEW ===");
        console.log(JSON.stringify(await generatePreview(), null, 2));
      } else if (args.has("--verify")) {
        console.log("=== MILESTONE 2 VERIFICATION ===");
        console.log(JSON.stringify(await verifyMigration(), null, 2));
      } else if (args.has("--apply")) {
        console.log("=== MILESTONE 2 MIGRATION APPLIED ===");
        console.log(JSON.stringify(await applyMilestone2Migration(), null, 2));
      } else {
        console.log(
          "Usage: node server/migrations/milestone2_stock_movements.js [--preview | --apply | --verify]",
        );
      }
    } catch (err) {
      console.error("Milestone 2 migration script failed:", err);
      exitCode = 1;
    } finally {
      if (db.pool && typeof db.pool.end === "function") {
        await db.pool.end();
      }
      process.exit(exitCode);
    }
  })();
}

module.exports = {
  generatePreview,
  applyMilestone2Migration,
  verifyMigration,
};
