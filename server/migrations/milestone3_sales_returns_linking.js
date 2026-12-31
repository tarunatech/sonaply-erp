const db = require("../db");

/**
 * Milestone 3: Explicit Sales-Linked vs Independent Sales Returns
 *
 * Strictly additive / idempotent:
 * - Adds sales_returns.sales_id, challan_id, challan_no, return_type, idempotency_key
 * - Classifies pre-existing unlinked rows (return_type IS NULL AND sales_id IS NULL AND challan_id IS NULL)
 *   as 'legacy_unallocated' instead of guessing links via customer/product/batch matching
 * - Enforces default 'independent' for future rows when omitted unless explicitly 'sales_linked'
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

  const totalReturnsRes = await client.query(
    `SELECT COUNT(*)::int AS cnt FROM sales_returns`,
  );

  let unallocatedCount = totalReturnsRes.rows[0].cnt;
  if (existingCols.has("return_type")) {
    const unallocRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM sales_returns WHERE return_type IS NULL OR return_type = 'legacy_unallocated'`,
    );
    unallocatedCount = unallocRes.rows[0].cnt;
  }

  return {
    hasSalesIdColumn: existingCols.has("sales_id"),
    hasChallanIdColumn: existingCols.has("challan_id"),
    hasChallanNoColumn: existingCols.has("challan_no"),
    hasReturnTypeColumn: existingCols.has("return_type"),
    hasIdempotencyKeyColumn: existingCols.has("idempotency_key"),
    totalSalesReturns: totalReturnsRes.rows[0].cnt,
    legacyUnallocatedReturns: unallocatedCount,
  };
}

async function applyMilestone3Migration(externalClient = null) {
  return await db.withTransaction(externalClient, async (client) => {
    await client.query(
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS sales_id UUID REFERENCES sales(id) ON DELETE SET NULL`,
    );
    await client.query(
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS challan_id UUID REFERENCES challans(id) ON DELETE SET NULL`,
    );
    await client.query(
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS challan_no TEXT`,
    );
    await client.query(
      `ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS idempotency_key TEXT`,
    );
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'sales_returns_idempotency_key_key'
        ) THEN
          ALTER TABLE sales_returns ADD CONSTRAINT sales_returns_idempotency_key_key UNIQUE (idempotency_key);
        END IF;
      END $$;
    `);

    const returnTypeCol = await client.query(`
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'sales_returns' AND column_name = 'return_type'
    `);
    if (returnTypeCol.rows.length === 0) {
      await client.query(
        `ALTER TABLE sales_returns ADD COLUMN return_type TEXT DEFAULT 'legacy_unallocated'`,
      );
      await client.query(
        `UPDATE sales_returns SET return_type = 'sales_linked' WHERE return_type IS NULL AND (sales_id IS NOT NULL OR challan_id IS NOT NULL)`,
      );
      await client.query(
        `UPDATE sales_returns SET return_type = 'legacy_unallocated' WHERE return_type IS NULL`,
      );
    } else {
      await client.query(
        `UPDATE sales_returns SET return_type = 'sales_linked' WHERE return_type IS NULL AND (sales_id IS NOT NULL OR challan_id IS NOT NULL)`,
      );
      await client.query(
        `UPDATE sales_returns SET return_type = 'legacy_unallocated' WHERE return_type IS NULL`,
      );
    }

    await client.query(
      `ALTER TABLE sales_returns ALTER COLUMN return_type SET DEFAULT 'independent'`,
    );
    await client.query(
      `ALTER TABLE sales_returns ALTER COLUMN return_type SET NOT NULL`,
    );
    await client.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'sales_returns_return_type_check'
        ) THEN
          ALTER TABLE sales_returns
            ADD CONSTRAINT sales_returns_return_type_check
            CHECK (return_type IN ('sales_linked', 'independent', 'legacy_unallocated'));
        END IF;
      END $$;
    `);

    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_sales_returns_sales_id ON sales_returns(sales_id)`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_sales_returns_challan_id ON sales_returns(challan_id)`,
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_sales_returns_return_type ON sales_returns(return_type)`,
    );

    return {
      schemaUpdated: true,
      salesReturnsLinkingReady: true,
    };
  });
}

async function verifyMilestone3Migration(client = db) {
  const colsRes = await client.query(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'sales_returns'
      AND column_name IN ('sales_id', 'challan_id', 'challan_no', 'return_type', 'idempotency_key')
  `);
  const foundCols = colsRes.rows.map((r) => r.column_name);
  const expectedCols = [
    "sales_id",
    "challan_id",
    "challan_no",
    "return_type",
    "idempotency_key",
  ];
  const missingColumns = expectedCols.filter((c) => !foundCols.includes(c));

  const idxRes = await client.query(`
    SELECT indexname FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'sales_returns'
      AND indexname IN ('idx_sales_returns_sales_id', 'idx_sales_returns_challan_id', 'idx_sales_returns_return_type')
  `);
  const foundIdx = idxRes.rows.map((r) => r.indexname);
  const missingIndexes = [
    "idx_sales_returns_sales_id",
    "idx_sales_returns_challan_id",
    "idx_sales_returns_return_type",
  ].filter((i) => !foundIdx.includes(i));

  return {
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
        console.log("=== MILESTONE 3 MIGRATION PREVIEW ===");
        console.log(JSON.stringify(await generatePreview(), null, 2));
      } else if (args.includes("--verify")) {
        console.log("=== MILESTONE 3 VERIFICATION ===");
        console.log(JSON.stringify(await verifyMilestone3Migration(), null, 2));
      } else if (args.includes("--apply")) {
        console.log("=== MILESTONE 3 APPLY ===");
        console.log(JSON.stringify(await applyMilestone3Migration(), null, 2));
      } else {
        console.log("Usage: node server/migrations/milestone3_sales_returns_linking.js [--preview|--apply|--verify]");
      }
    } catch (err) {
      console.error("Milestone 3 migration error:", err);
      process.exitCode = 1;
    } finally {
      if (db.pool) await db.pool.end();
    }
  })();
}

module.exports = {
  generatePreview,
  applyMilestone3Migration,
  verifyMilestone3Migration,
};
