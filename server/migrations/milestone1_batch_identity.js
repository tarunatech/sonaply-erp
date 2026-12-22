const db = require('../db');

/**
 * Milestone 1: Permanent Batch Identity & Safe Database Migration
 *
 * Supports:
 *   --preview   Read-only dry run reporting counts and every unresolved record
 *   --apply     Applies schema changes + transactional backfill (idempotent)
 *   --verify    Verifies post-migration data integrity and FK validity
 */

const TX_TABLES = [
  { table: 'purchases', productCol: 'product_name', batchCol: 'batch_number', dateCol: 'date', qtyCol: 'quantity', partyCol: 'supplier_name' },
  { table: 'sales', productCol: 'product', batchCol: 'batch_no', dateCol: 'order_date', qtyCol: 'ordered_qty', partyCol: 'customer' },
  { table: 'sales_returns', productCol: 'product_name', batchCol: 'batch_no', dateCol: 'receive_date', qtyCol: 'quantity', partyCol: 'client_name' },
  { table: 'challans', productCol: 'product', batchCol: 'batch_no', dateCol: 'created_at', qtyCol: 'quantity', partyCol: 'customer' },
  { table: 'holds', productCol: 'product_name', batchCol: 'batch_no', dateCol: 'hold_date', qtyCol: 'quantity', partyCol: 'client_name' },
];

async function generatePreview(client = db) {
  const report = {
    existingProductsCount: 0,
    existingBatchesCount: 0,
    batchesWithNullProductId: 0,
    newProductsToCreate: 0,
    batchesToMapProductId: 0,
    batchesAmbiguousProduct: [],
    batchesUnmatchedProduct: [],
    transactions: {},
    unresolvedRecords: {},
  };

  const prodCnt = await client.query('SELECT COUNT(*)::int AS cnt FROM products');
  report.existingProductsCount = prodCnt.rows[0].cnt;

  const batchCnt = await client.query('SELECT COUNT(*)::int AS cnt FROM batches');
  report.existingBatchesCount = batchCnt.rows[0].cnt;

  const nullProdCnt = await client.query('SELECT COUNT(*)::int AS cnt FROM batches WHERE product_id IS NULL');
  report.batchesWithNullProductId = nullProdCnt.rows[0].cnt;

  // Products that will be created from batches (normalized name not in products)
  const newProdsRes = await client.query(`
    SELECT LOWER(TRIM(b.product_name)) AS norm_name,
           MIN(TRIM(b.product_name)) AS sample_name,
           COUNT(*)::int AS batch_count
    FROM batches b
    WHERE b.product_name IS NOT NULL
      AND TRIM(b.product_name) != ''
      AND NOT EXISTS (
        SELECT 1 FROM products p WHERE LOWER(TRIM(p.name)) = LOWER(TRIM(b.product_name))
      )
    GROUP BY 1
  `);
  report.newProductsToCreate = newProdsRes.rows.length;

  // Batches that can be mapped unambiguously after product sync
  const ambigProdRes = await client.query(`
    SELECT LOWER(TRIM(name)) AS norm_name, COUNT(*)::int AS cnt, ARRAY_AGG(id) AS ids
    FROM products
    GROUP BY 1
    HAVING COUNT(*) > 1
  `);
  report.batchesAmbiguousProduct = ambigProdRes.rows;

  const mappableBatchesRes = await client.query(`
    WITH projected_products AS (
      SELECT LOWER(TRIM(name)) AS norm_name, COUNT(*)::int AS cnt
      FROM products
      GROUP BY 1
      UNION ALL
      SELECT LOWER(TRIM(b.product_name)) AS norm_name, 1 AS cnt
      FROM batches b
      WHERE b.product_name IS NOT NULL AND TRIM(b.product_name) != ''
        AND NOT EXISTS (SELECT 1 FROM products p WHERE LOWER(TRIM(p.name)) = LOWER(TRIM(b.product_name)))
      GROUP BY 1
    )
    SELECT COUNT(*)::int AS cnt
    FROM batches b
    JOIN projected_products pp ON pp.norm_name = LOWER(TRIM(b.product_name)) AND pp.cnt = 1
    WHERE b.product_id IS NULL
  `);
  report.batchesToMapProductId = mappableBatchesRes.rows[0].cnt;

  const unmappedEmptyName = await client.query(`
    SELECT id, product_name, batch_number
    FROM batches
    WHERE product_id IS NULL AND (product_name IS NULL OR TRIM(product_name) = '')
  `);
  report.batchesUnmatchedProduct = unmappedEmptyName.rows;

  // Check each transaction table
  for (const cfg of TX_TABLES) {
    const colCheck = await client.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name IN ('batch_id', 'product_id')`,
      [cfg.table]
    );
    const hasBatchId = colCheck.rows.some((r) => r.column_name === 'batch_id');
    const hasProductId = colCheck.rows.some((r) => r.column_name === 'product_id');

    const batchNullCond = hasBatchId ? 't.batch_id IS NULL' : 'TRUE';
    const prodNullCond = hasProductId ? 't.product_id IS NULL' : 'TRUE';

    const statsRes = await client.query(`
      WITH b_counts AS (
        SELECT LOWER(TRIM(product_name)) AS pname,
               LOWER(TRIM(COALESCE(NULLIF(batch_number, ''), '0'))) AS bnum,
               COUNT(*)::int AS match_cnt
        FROM batches
        GROUP BY 1, 2
      ),
      p_counts AS (
        SELECT LOWER(TRIM(name)) AS pname, COUNT(*)::int AS match_cnt
        FROM products
        GROUP BY 1
        UNION ALL
        SELECT LOWER(TRIM(b.product_name)) AS pname, 1 AS match_cnt
        FROM batches b
        WHERE b.product_name IS NOT NULL AND TRIM(b.product_name) != ''
          AND NOT EXISTS (SELECT 1 FROM products p WHERE LOWER(TRIM(p.name)) = LOWER(TRIM(b.product_name)))
        GROUP BY 1
      )
      SELECT
        COUNT(*)::int AS total_rows,
        COUNT(*) FILTER (WHERE ${batchNullCond} AND COALESCE(bc.match_cnt, 0) = 1)::int AS batch_id_will_backfill,
        COUNT(*) FILTER (WHERE ${batchNullCond} AND COALESCE(bc.match_cnt, 0) = 0)::int AS batch_id_unmatched,
        COUNT(*) FILTER (WHERE ${batchNullCond} AND COALESCE(bc.match_cnt, 0) > 1)::int AS batch_id_ambiguous,
        COUNT(*) FILTER (WHERE ${prodNullCond} AND COALESCE(pc.match_cnt, 0) = 1)::int AS product_id_will_backfill
      FROM "${cfg.table}" t
      LEFT JOIN b_counts bc
        ON bc.pname = LOWER(TRIM(t."${cfg.productCol}"))
       AND bc.bnum = LOWER(TRIM(COALESCE(NULLIF(t."${cfg.batchCol}", ''), '0')))
      LEFT JOIN p_counts pc
        ON pc.pname = LOWER(TRIM(t."${cfg.productCol}"))
    `);
    report.transactions[cfg.table] = statsRes.rows[0];

    const unresolvedRes = await client.query(`
      WITH b_counts AS (
        SELECT LOWER(TRIM(product_name)) AS pname,
               LOWER(TRIM(COALESCE(NULLIF(batch_number, ''), '0'))) AS bnum,
               COUNT(*)::int AS match_cnt
        FROM batches
        GROUP BY 1, 2
      )
      SELECT t.id,
             t."${cfg.productCol}" AS product_name,
             t."${cfg.batchCol}" AS batch_no,
             t."${cfg.qtyCol}" AS quantity,
             t."${cfg.dateCol}" AS tx_date,
             t."${cfg.partyCol}" AS party,
             COALESCE(bc.match_cnt, 0) AS batch_match_count
      FROM "${cfg.table}" t
      LEFT JOIN b_counts bc
        ON bc.pname = LOWER(TRIM(t."${cfg.productCol}"))
       AND bc.bnum = LOWER(TRIM(COALESCE(NULLIF(t."${cfg.batchCol}", ''), '0')))
      WHERE ${batchNullCond} AND COALESCE(bc.match_cnt, 0) != 1
      ORDER BY t."${cfg.dateCol}" DESC NULLS LAST, t.id
    `);
    report.unresolvedRecords[cfg.table] = unresolvedRes.rows;
  }

  return report;
}

async function applyMilestone1Migration(externalClient = null) {
  return await db.withTransaction(externalClient, async (client) => {
    const summary = {
      schemaUpdated: true,
      productsInserted: 0,
      batchesProductIdBackfilled: 0,
      txProductIdBackfilled: {},
      txBatchIdBackfilled: {},
    };

    // 1. Add nullable product_id and batch_id columns to transaction tables
    for (const cfg of TX_TABLES) {
      await client.query(
        `ALTER TABLE "${cfg.table}" ADD COLUMN IF NOT EXISTS product_id UUID REFERENCES products(id)`
      );
      await client.query(
        `ALTER TABLE "${cfg.table}" ADD COLUMN IF NOT EXISTS batch_id UUID REFERENCES batches(id)`
      );
    }

    // 2. Create batch_rename_history table
    await client.query(`
      CREATE TABLE IF NOT EXISTS batch_rename_history (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        batch_id UUID NOT NULL REFERENCES batches(id),
        old_batch_number TEXT NOT NULL,
        new_batch_number TEXT NOT NULL,
        changed_by TEXT,
        changed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // 3. Create indexes for permanent identity & lookups
    await client.query(`CREATE INDEX IF NOT EXISTS idx_batches_product_id ON batches(product_id)`);
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_batches_prod_id_norm_batch ON batches(product_id, LOWER(TRIM(COALESCE(NULLIF(batch_number, ''), '0'))))`
    );
    for (const cfg of TX_TABLES) {
      await client.query(
        `CREATE INDEX IF NOT EXISTS "idx_${cfg.table}_batch_id" ON "${cfg.table}"(batch_id)`
      );
      await client.query(
        `CREATE INDEX IF NOT EXISTS "idx_${cfg.table}_product_id" ON "${cfg.table}"(product_id)`
      );
    }
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_batch_rename_history_batch_id ON batch_rename_history(batch_id)`
    );
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_batch_rename_history_changed_at ON batch_rename_history(changed_at DESC)`
    );

    // 4. Product identity backfill (preserve existing product IDs, no duplicates)
    const insertProdsRes = await client.query(`
      INSERT INTO products (name, category, status)
      SELECT
        MIN(TRIM(b.product_name)) AS name,
        COALESCE(MAX(NULLIF(TRIM(b.category), '')), 'Standard') AS category,
        COALESCE(MAX(NULLIF(TRIM(b.status), '')), 'Active') AS status
      FROM batches b
      WHERE b.product_name IS NOT NULL
        AND TRIM(b.product_name) != ''
        AND NOT EXISTS (
          SELECT 1 FROM products p WHERE LOWER(TRIM(p.name)) = LOWER(TRIM(b.product_name))
        )
      GROUP BY LOWER(TRIM(b.product_name))
      RETURNING id
    `);
    summary.productsInserted = insertProdsRes.rowCount;

    // Map batches.product_id only when exactly 1 product matches normalized name
    const mapBatchesRes = await client.query(`
      WITH unique_products AS (
        SELECT LOWER(TRIM(name)) AS norm_name, (ARRAY_AGG(id))[1] AS product_id
        FROM products
        GROUP BY LOWER(TRIM(name))
        HAVING COUNT(*) = 1
      )
      UPDATE batches b
      SET product_id = up.product_id
      FROM unique_products up
      WHERE b.product_id IS NULL
        AND LOWER(TRIM(b.product_name)) = up.norm_name
    `);
    summary.batchesProductIdBackfilled = mapBatchesRes.rowCount;

    // 5. Backfill product_id and batch_id on transaction tables (strictly 1-to-1 match only)
    for (const cfg of TX_TABLES) {
      const prodRes = await client.query(`
        WITH unique_products AS (
          SELECT LOWER(TRIM(name)) AS norm_name, (ARRAY_AGG(id))[1] AS product_id
          FROM products
          GROUP BY LOWER(TRIM(name))
          HAVING COUNT(*) = 1
        )
        UPDATE "${cfg.table}" t
        SET product_id = up.product_id
        FROM unique_products up
        WHERE t.product_id IS NULL
          AND LOWER(TRIM(t."${cfg.productCol}")) = up.norm_name
      `);
      summary.txProductIdBackfilled[cfg.table] = prodRes.rowCount;

      const batchRes = await client.query(`
        WITH unique_batches AS (
          SELECT LOWER(TRIM(product_name)) AS pname,
                 LOWER(TRIM(COALESCE(NULLIF(batch_number, ''), '0'))) AS bnum,
                 (ARRAY_AGG(id))[1] AS batch_id,
                 (ARRAY_AGG(product_id))[1] AS batch_product_id
          FROM batches
          GROUP BY 1, 2
          HAVING COUNT(*) = 1
        )
        UPDATE "${cfg.table}" t
        SET batch_id = ub.batch_id,
            product_id = COALESCE(t.product_id, ub.batch_product_id)
        FROM unique_batches ub
        WHERE t.batch_id IS NULL
          AND LOWER(TRIM(t."${cfg.productCol}")) = ub.pname
          AND LOWER(TRIM(COALESCE(NULLIF(t."${cfg.batchCol}", ''), '0'))) = ub.bnum
      `);
      summary.txBatchIdBackfilled[cfg.table] = batchRes.rowCount;
    }

    return summary;
  });
}

async function verifyMigration(client = db) {
  const checks = {
    batchesTotal: 0,
    batchesWithValidProductId: 0,
    batchesWithNullProductId: 0,
    orphanBatchProductIds: 0,
    batchRenameHistoryExists: false,
    tables: {},
  };

  const bRes = await client.query(`
    SELECT
      COUNT(*)::int AS total,
      COUNT(*) FILTER (WHERE product_id IS NOT NULL)::int AS mapped,
      COUNT(*) FILTER (WHERE product_id IS NULL)::int AS unmapped
    FROM batches
  `);
  checks.batchesTotal = bRes.rows[0].total;
  checks.batchesWithValidProductId = bRes.rows[0].mapped;
  checks.batchesWithNullProductId = bRes.rows[0].unmapped;

  const orphanProd = await client.query(`
    SELECT COUNT(*)::int AS cnt
    FROM batches b
    LEFT JOIN products p ON p.id = b.product_id
    WHERE b.product_id IS NOT NULL AND p.id IS NULL
  `);
  checks.orphanBatchProductIds = orphanProd.rows[0].cnt;

  const brh = await client.query(`SELECT to_regclass('public.batch_rename_history') IS NOT NULL AS exists`);
  checks.batchRenameHistoryExists = brh.rows[0].exists;

  for (const cfg of TX_TABLES) {
    const tRes = await client.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE batch_id IS NOT NULL)::int AS with_batch_id,
        COUNT(*) FILTER (WHERE batch_id IS NULL)::int AS without_batch_id,
        COUNT(*) FILTER (WHERE product_id IS NOT NULL)::int AS with_product_id,
        COUNT(*) FILTER (WHERE batch_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM batches b WHERE b.id = t.batch_id))::int AS orphan_batch_ids,
        COUNT(*) FILTER (WHERE product_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM products p WHERE p.id = t.product_id))::int AS orphan_product_ids
      FROM "${cfg.table}" t
    `);
    checks.tables[cfg.table] = tRes.rows[0];
  }

  return checks;
}

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  (async () => {
    try {
      if (args.has('--preview')) {
        const preview = await generatePreview();
        console.log('=== MILESTONE 1 MIGRATION PREVIEW ===');
        console.log(JSON.stringify(preview, null, 2));
      } else if (args.has('--verify')) {
        const verification = await verifyMigration();
        console.log('=== MILESTONE 1 VERIFICATION ===');
        console.log(JSON.stringify(verification, null, 2));
      } else if (args.has('--apply')) {
        const summary = await applyMilestone1Migration();
        console.log('=== MILESTONE 1 MIGRATION APPLIED ===');
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log('Usage: node server/migrations/milestone1_batch_identity.js [--preview | --apply | --verify]');
      }
      process.exit(0);
    } catch (err) {
      console.error('Migration script failed:', err);
      process.exit(1);
    }
  })();
}

module.exports = {
  generatePreview,
  applyMilestone1Migration,
  verifyMigration,
};
