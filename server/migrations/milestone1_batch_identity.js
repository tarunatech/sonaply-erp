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
  const schemaRes = await client.query(`SELECT current_schema() AS schema_name`);
  const schemaName = schemaRes.rows[0]?.schema_name || "public";

  const report = {
    schemaName,
    existingProductsCount: 0,
    existingBatchesCount: 0,
    batchesProductIdExists: false,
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

  const batchesProdColRes = await client.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = 'batches' AND column_name = 'product_id'`,
    [schemaName],
  );
  report.batchesProductIdExists = batchesProdColRes.rows.length > 0;

  if (report.batchesProductIdExists) {
    const nullProdCnt = await client.query('SELECT COUNT(*)::int AS cnt FROM batches WHERE product_id IS NULL');
    report.batchesWithNullProductId = nullProdCnt.rows[0].cnt;
  } else {
    report.batchesWithNullProductId = report.existingBatchesCount;
  }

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

  const batchNullFilter = report.batchesProductIdExists ? 'WHERE b.product_id IS NULL' : '';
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
    ${batchNullFilter}
  `);
  report.batchesToMapProductId = mappableBatchesRes.rows[0].cnt;

  const unmatchedNullFilter = report.batchesProductIdExists ? 'b.product_id IS NULL AND ' : '';
  const unmappedEmptyName = await client.query(`
    SELECT id, product_name, batch_number
    FROM batches b
    WHERE ${unmatchedNullFilter}(b.product_name IS NULL OR TRIM(b.product_name) = '')
  `);
  report.batchesUnmatchedProduct = unmappedEmptyName.rows;

  // Check each transaction table
  for (const cfg of TX_TABLES) {
    const colCheck = await client.query(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name IN ('batch_id', 'product_id')`,
      [schemaName, cfg.table]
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
    const schemaRes = await client.query(`SELECT current_schema() AS schema_name`);
    const schemaName = schemaRes.rows[0]?.schema_name || "public";

    const summary = {
      schemaUpdated: true,
      batchesProductIdAdded: false,
      productsInserted: 0,
      batchesProductIdBackfilled: 0,
      txProductIdBackfilled: {},
      txBatchIdBackfilled: {},
    };

    // 0. Ensure batches.product_id exists with FK to products(id) before creating its index
    const batchesProdCol = await client.query(
      `SELECT data_type FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'batches' AND column_name = 'product_id'`,
      [schemaName],
    );
    if (batchesProdCol.rows.length === 0) {
      await client.query(
        `ALTER TABLE batches ADD COLUMN IF NOT EXISTS product_id UUID REFERENCES products(id)`,
      );
      summary.batchesProductIdAdded = true;
    } else if (batchesProdCol.rows[0].data_type !== 'uuid') {
      throw new Error(
        `Milestone 1 conflict: batches.product_id has type "${batchesProdCol.rows[0].data_type}" (expected "uuid")`,
      );
    } else {
      // Column pre-existed; verify or add FK constraint batches(product_id) -> products(id)
      const bFkRes = await client.query(
        `SELECT fcls.relname::text AS target_table,
                ARRAY(
                  SELECT fa.attname::text
                  FROM unnest(con.confkey::int2[]) WITH ORDINALITY AS fk(attnum, ord)
                  JOIN pg_attribute fa ON fa.attrelid = fcls.oid AND fa.attnum = fk.attnum
                  ORDER BY fk.ord
                ) AS target_columns
         FROM pg_constraint con
         JOIN pg_class cls ON cls.oid = con.conrelid
         JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
         JOIN pg_attribute att ON att.attrelid = cls.oid AND att.attnum = ANY(con.conkey)
         LEFT JOIN pg_class fcls ON fcls.oid = con.confrelid
         WHERE nsp.nspname = $1 AND cls.relname = 'batches' AND con.contype = 'f' AND att.attname = 'product_id'`,
        [schemaName],
      );
      if (bFkRes.rows.length === 0) {
        await client.query(
          `ALTER TABLE batches ADD CONSTRAINT batches_product_id_fkey FOREIGN KEY (product_id) REFERENCES products(id)`,
        );
      }
    }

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

async function inspectCatalogIndex(client, schemaName, indexName) {
  const res = await client.query(
    `SELECT
       icls.relname::text AS index_name,
       icls.relkind::text AS relkind,
       tcls.relname::text AS table_name,
       idx.indisunique AS is_unique,
       idx.indisvalid AS is_valid,
       ARRAY(
         SELECT pg_get_indexdef(idx.indexrelid, k.ord::int4, true)
         FROM unnest(idx.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
         ORDER BY k.ord
       ) AS key_exprs,
       pg_get_expr(idx.indpred, idx.indrelid) AS predicate
     FROM pg_class icls
     JOIN pg_namespace insp ON insp.oid = icls.relnamespace
     LEFT JOIN pg_index idx ON idx.indexrelid = icls.oid
     LEFT JOIN pg_class tcls ON tcls.oid = idx.indrelid
     WHERE insp.nspname = $1 AND icls.relname = $2`,
    [schemaName, indexName],
  );
  return res.rows[0] || null;
}

function normalizeSqlExpr(expr) {
  return String(expr || "")
    .toLowerCase()
    .replace(/::text/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function getTableForeignKeys(client, schemaName, tableName) {
  const res = await client.query(
    `SELECT con.conname,
            con.contype,
            array_length(con.conkey, 1) AS key_len,
            ARRAY(
              SELECT a.attname::text
              FROM unnest(con.conkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
              JOIN pg_attribute a ON a.attrelid = cls.oid AND a.attnum = k.attnum
              ORDER BY k.ord
            ) AS cols,
            fnsp.nspname::text AS target_schema,
            fcls.relname::text AS target_table,
            ARRAY(
              SELECT fa.attname::text
              FROM unnest(con.confkey::int2[]) WITH ORDINALITY AS fk(attnum, ord)
              JOIN pg_attribute fa ON fa.attrelid = fcls.oid AND fa.attnum = fk.attnum
              ORDER BY fk.ord
            ) AS target_cols
     FROM pg_constraint con
     JOIN pg_class cls ON cls.oid = con.conrelid
     JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
     LEFT JOIN pg_class fcls ON fcls.oid = con.confrelid
     LEFT JOIN pg_namespace fnsp ON fnsp.oid = fcls.relnamespace
     WHERE nsp.nspname = $1 AND cls.relname = $2 AND con.contype = 'f'`,
    [schemaName, tableName],
  );
  return res.rows;
}

function hasSingleColumnFk(fkRows, colName, schemaName, targetTable, targetCol = "id") {
  return fkRows.some(
    (fk) =>
      fk.key_len === 1 &&
      fk.cols?.[0] === colName &&
      fk.target_schema === schemaName &&
      fk.target_table === targetTable &&
      fk.target_cols?.length === 1 &&
      fk.target_cols[0] === targetCol,
  );
}

async function verifyMigration(client = db) {
  const checks = {
    ok: false,
    batchesTotal: 0,
    batchesWithValidProductId: 0,
    batchesWithNullProductId: 0,
    orphanBatchProductIds: 0,
    batchesProductIdColumnExists: false,
    batchesProductIdFkValid: false,
    batchRenameHistoryExists: false,
    batchRenameHistoryValid: false,
    missingColumns: [],
    missingIndexes: [],
    failures: [],
    tables: {},
  };

  const schemaRes = await client.query(`SELECT current_schema() AS schema_name`);
  const schemaName = schemaRes.rows[0]?.schema_name || "public";

  const bColRes = await client.query(
    `SELECT data_type FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = 'batches' AND column_name = 'product_id'`,
    [schemaName],
  );
  checks.batchesProductIdColumnExists = bColRes.rows.length > 0;
  if (!checks.batchesProductIdColumnExists) {
    checks.missingColumns.push("batches.product_id");
    checks.failures.push("Missing column batches.product_id");
  } else {
    if (bColRes.rows[0].data_type !== "uuid") {
      checks.failures.push(
        `batches.product_id has type "${bColRes.rows[0].data_type}" (expected "uuid")`,
      );
    }
    const bFks = await getTableForeignKeys(client, schemaName, "batches");
    checks.batchesProductIdFkValid = hasSingleColumnFk(
      bFks,
      "product_id",
      schemaName,
      "products",
    );
    if (!checks.batchesProductIdFkValid) {
      checks.failures.push("Missing FK constraint batches.product_id -> products(id)");
    }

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
    if (checks.orphanBatchProductIds > 0) {
      checks.failures.push(`Found ${checks.orphanBatchProductIds} orphan batches.product_id reference(s)`);
    }
  }

  const brh = await client.query(
    `SELECT to_regclass(format('%I.%I', $1::text, 'batch_rename_history')) IS NOT NULL AS exists`,
    [schemaName],
  );
  checks.batchRenameHistoryExists = Boolean(brh.rows[0]?.exists);
  if (!checks.batchRenameHistoryExists) {
    checks.failures.push("Missing table batch_rename_history");
  } else {
    const brhColSpecs = {
      id: { type: "uuid", nullable: "NO" },
      batch_id: { type: "uuid", nullable: "NO" },
      old_batch_number: { type: "text", nullable: "NO" },
      new_batch_number: { type: "text", nullable: "NO" },
      changed_by: { type: "text", nullable: "YES" },
      changed_at: { type: "timestamp with time zone", nullable: "NO" },
    };
    const brhColsRes = await client.query(
      `SELECT column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'batch_rename_history'`,
      [schemaName],
    );
    const brhColMap = new Map(brhColsRes.rows.map((r) => [r.column_name, r]));
    let brhOk = true;
    for (const [col, spec] of Object.entries(brhColSpecs)) {
      const actual = brhColMap.get(col);
      if (!actual) {
        checks.missingColumns.push(`batch_rename_history.${col}`);
        checks.failures.push(`Missing column batch_rename_history.${col}`);
        brhOk = false;
      } else {
        if (actual.data_type !== spec.type) {
          checks.failures.push(
            `batch_rename_history.${col} has type "${actual.data_type}" (expected "${spec.type}")`,
          );
          brhOk = false;
        }
        if (actual.is_nullable !== spec.nullable) {
          checks.failures.push(
            `batch_rename_history.${col} nullability is "${actual.is_nullable}" (expected "${spec.nullable}")`,
          );
          brhOk = false;
        }
      }
    }
    const brhFks = await getTableForeignKeys(client, schemaName, "batch_rename_history");
    if (!hasSingleColumnFk(brhFks, "batch_id", schemaName, "batches")) {
      checks.failures.push("Missing FK constraint batch_rename_history.batch_id -> batches(id)");
      brhOk = false;
    }
    checks.batchRenameHistoryValid = brhOk;
  }

  // Verify every Milestone 1 index cleanly using pg_class + pg_index (validity, table, columns/expression)
  const expectedIndexSpecs = [
    { name: "idx_batches_product_id", table: "batches", keys: ["product_id"] },
    {
      name: "idx_batches_prod_id_norm_batch",
      table: "batches",
      checkKeys: (exprs) =>
        Array.isArray(exprs) &&
        exprs.length === 2 &&
        normalizeSqlExpr(exprs[0]) === "product_id" &&
        normalizeSqlExpr(exprs[1]).includes("batch_number"),
    },
    { name: "idx_batch_rename_history_batch_id", table: "batch_rename_history", keys: ["batch_id"] },
    { name: "idx_batch_rename_history_changed_at", table: "batch_rename_history", keys: ["changed_at"] },
    ...TX_TABLES.flatMap((cfg) => [
      { name: `idx_${cfg.table}_batch_id`, table: cfg.table, keys: ["batch_id"] },
      { name: `idx_${cfg.table}_product_id`, table: cfg.table, keys: ["product_id"] },
    ]),
  ];

  for (const spec of expectedIndexSpecs) {
    const idx = await inspectCatalogIndex(client, schemaName, spec.name);
    if (!idx) {
      checks.missingIndexes.push(spec.name);
      checks.failures.push(`Missing Milestone 1 index: ${spec.name}`);
      continue;
    }
    const keysOk = spec.checkKeys
      ? spec.checkKeys(idx.key_exprs)
      : Array.isArray(idx.key_exprs) &&
        idx.key_exprs.length === spec.keys.length &&
        spec.keys.every((k, i) => normalizeSqlExpr(idx.key_exprs[i]) === k);

    if (
      idx.relkind !== "i" ||
      idx.table_name !== spec.table ||
      !idx.is_valid ||
      idx.is_unique ||
      !keysOk ||
      idx.predicate
    ) {
      checks.failures.push(
        `Invalid or mismatched Milestone 1 index ${spec.name} (table=${idx.table_name}, valid=${idx.is_valid}, unique=${idx.is_unique}, keys=${JSON.stringify(idx.key_exprs)})`,
      );
    }
  }

  for (const cfg of TX_TABLES) {
    const colRes = await client.query(
      `SELECT column_name, data_type
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2 AND column_name IN ('batch_id', 'product_id')`,
      [schemaName, cfg.table],
    );
    const colMap = new Map(colRes.rows.map((r) => [r.column_name, r]));
    const hasBatchId = colMap.has("batch_id");
    const hasProductId = colMap.has("product_id");
    if (!hasBatchId) {
      checks.missingColumns.push(`${cfg.table}.batch_id`);
      checks.failures.push(`Missing column ${cfg.table}.batch_id`);
    } else if (colMap.get("batch_id").data_type !== "uuid") {
      checks.failures.push(`${cfg.table}.batch_id has type "${colMap.get("batch_id").data_type}" (expected "uuid")`);
    }
    if (!hasProductId) {
      checks.missingColumns.push(`${cfg.table}.product_id`);
      checks.failures.push(`Missing column ${cfg.table}.product_id`);
    } else if (colMap.get("product_id").data_type !== "uuid") {
      checks.failures.push(`${cfg.table}.product_id has type "${colMap.get("product_id").data_type}" (expected "uuid")`);
    }

    if (hasBatchId && hasProductId) {
      const txFks = await getTableForeignKeys(client, schemaName, cfg.table);
      if (!hasSingleColumnFk(txFks, "batch_id", schemaName, "batches")) {
        checks.failures.push(`Missing FK constraint ${cfg.table}.batch_id -> batches(id)`);
      }
      if (!hasSingleColumnFk(txFks, "product_id", schemaName, "products")) {
        checks.failures.push(`Missing FK constraint ${cfg.table}.product_id -> products(id)`);
      }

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
      if (tRes.rows[0].orphan_batch_ids > 0) {
        checks.failures.push(`Found ${tRes.rows[0].orphan_batch_ids} orphan ${cfg.table}.batch_id reference(s)`);
      }
      if (tRes.rows[0].orphan_product_ids > 0) {
        checks.failures.push(`Found ${tRes.rows[0].orphan_product_ids} orphan ${cfg.table}.product_id reference(s)`);
      }
    } else {
      checks.tables[cfg.table] = {
        total: 0,
        with_batch_id: 0,
        without_batch_id: 0,
        with_product_id: 0,
        orphan_batch_ids: 0,
        orphan_product_ids: 0,
      };
    }
  }

  checks.ok = checks.failures.length === 0;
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
        if (!verification.ok) {
          process.exitCode = 1;
        }
      } else if (args.has('--apply')) {
        const summary = await applyMilestone1Migration();
        console.log('=== MILESTONE 1 MIGRATION APPLIED ===');
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log('Usage: node server/migrations/milestone1_batch_identity.js [--preview | --apply | --verify]');
      }
    } catch (err) {
      console.error('Migration script failed:', err);
      process.exitCode = 1;
    } finally {
      if (db.pool && typeof db.pool.end === 'function') {
        await db.pool.end();
      }
    }
  })();
}

module.exports = {
  generatePreview,
  applyMilestone1Migration,
  verifyMigration,
};
