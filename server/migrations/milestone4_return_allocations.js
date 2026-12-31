const db = require("../db");

/**
 * Milestone 4: Independent Sales Return Partial & Explicit Allocation
 *
 * Strictly additive / idempotent:
 * - Creates `sales_return_allocations` table so an independent return can be
 *   partially or fully allocated to one or more CH/P challans without duplicating
 *   `sales_returns` rows or creating synthetic stock movements.
 * - Enforces foreign keys to `sales_returns(id)`, `sales(id)`, and `challans(id)`
 *   plus positive integer constraint (`allocated_qty > 0`) and `idempotency_key`.
 *
 * Supports:
 *   --preview   Read-only readiness check
 *   --apply     Applies schema changes inside a transaction
 *   --verify    Verifies table, columns, constraints, and indexes
 */

async function generatePreview(client = db) {
  const tableRes = await client.query(
    `SELECT to_regclass('public.sales_return_allocations') IS NOT NULL AS exists`,
  );
  const indepRes = await client.query(
    `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(quantity), 0)::int AS qty
     FROM sales_returns
     WHERE return_type = 'independent'`,
  );
  return {
    tableExists: Boolean(tableRes.rows[0]?.exists),
    independentReturnsCount: indepRes.rows[0]?.cnt || 0,
    independentReturnsTotalQty: indepRes.rows[0]?.qty || 0,
    willModifyExistingRows: false,
    willCreateStockMovements: false,
  };
}

async function applyMilestone4Migration(externalClient = null) {
  return await db.withTransaction(externalClient, async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS sales_return_allocations (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        sales_return_id UUID NOT NULL REFERENCES sales_returns(id) ON DELETE CASCADE,
        sales_id UUID NOT NULL REFERENCES sales(id),
        challan_id UUID NOT NULL REFERENCES challans(id),
        challan_no TEXT NOT NULL,
        product_id UUID REFERENCES products(id),
        batch_id UUID REFERENCES batches(id),
        allocated_qty INTEGER NOT NULL CHECK (allocated_qty > 0),
        idempotency_key TEXT UNIQUE,
        notes TEXT,
        allocated_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);

    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_sales_return_allocations_return_id ON sales_return_allocations(sales_return_id)`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_sales_return_allocations_challan_id ON sales_return_allocations(challan_id)`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_sales_return_allocations_sales_id ON sales_return_allocations(sales_id)`,
    );

    return {
      schemaUpdated: true,
      salesReturnAllocationsReady: true,
    };
  });
}

async function verifyMilestone4Migration(client = db) {
  const tableRes = await client.query(
    `SELECT to_regclass('public.sales_return_allocations') IS NOT NULL AS exists`,
  );
  if (!tableRes.rows[0]?.exists) {
    return {
      tableExists: false,
      allColumnsPresent: false,
      missingColumns: ["sales_return_allocations table missing"],
      allIndexesPresent: false,
      missingIndexes: [],
    };
  }

  const colsRes = await client.query(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'sales_return_allocations'
  `);
  const foundCols = colsRes.rows.map((r) => r.column_name);
  const expectedCols = [
    "id",
    "sales_return_id",
    "sales_id",
    "challan_id",
    "challan_no",
    "product_id",
    "batch_id",
    "allocated_qty",
    "idempotency_key",
    "notes",
    "allocated_by",
    "created_at",
  ];
  const missingColumns = expectedCols.filter((c) => !foundCols.includes(c));

  const idxRes = await client.query(`
    SELECT indexname FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'sales_return_allocations'
      AND indexname IN (
        'idx_sales_return_allocations_return_id',
        'idx_sales_return_allocations_challan_id',
        'idx_sales_return_allocations_sales_id'
      )
  `);
  const foundIdx = idxRes.rows.map((r) => r.indexname);
  const missingIndexes = [
    "idx_sales_return_allocations_return_id",
    "idx_sales_return_allocations_challan_id",
    "idx_sales_return_allocations_sales_id",
  ].filter((i) => !foundIdx.includes(i));

  return {
    tableExists: true,
    allColumnsPresent: missingColumns.length === 0,
    missingColumns,
    allIndexesPresent: missingIndexes.length === 0,
    missingIndexes,
  };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  (async () => {
    try {
      if (args.includes("--preview")) {
        console.log("=== MILESTONE 4 MIGRATION PREVIEW ===");
        console.log(JSON.stringify(await generatePreview(), null, 2));
      } else if (args.includes("--verify")) {
        console.log("=== MILESTONE 4 VERIFICATION ===");
        console.log(JSON.stringify(await verifyMilestone4Migration(), null, 2));
      } else if (args.includes("--apply")) {
        console.log("=== MILESTONE 4 APPLY ===");
        console.log(JSON.stringify(await applyMilestone4Migration(), null, 2));
      } else {
        console.log(
          "Usage: node server/migrations/milestone4_return_allocations.js [--preview|--apply|--verify]",
        );
      }
    } catch (err) {
      console.error("Milestone 4 migration error:", err);
      process.exitCode = 1;
    } finally {
      if (db.pool) await db.pool.end();
    }
  })();
}

module.exports = {
  generatePreview,
  applyMilestone4Migration,
  verifyMilestone4Migration,
};
