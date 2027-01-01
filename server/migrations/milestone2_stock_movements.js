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

async function verifyMigration(client = db) {
  const schemaRes = await client.query(`SELECT current_schema() AS schema_name`);
  const schemaName = schemaRes.rows[0]?.schema_name || "public";

  const failures = [];
  const warnings = [];

  const cancelledCol = await client.query(
    `SELECT column_name, data_type, is_nullable, column_default
     FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = 'sales' AND column_name = 'cancelled_qty'`,
    [schemaName],
  );
  const cancelledColMeta = cancelledCol.rows[0] || null;
  const salesCancelledQtyExists = Boolean(cancelledColMeta);
  const cancelledDefNorm = String(cancelledColMeta?.column_default || "").replace(/::integer/g, "").trim();
  const salesCancelledQtyValid = Boolean(
    cancelledColMeta &&
      cancelledColMeta.data_type === "integer" &&
      cancelledColMeta.is_nullable === "NO" &&
      cancelledDefNorm === "0",
  );
  if (!salesCancelledQtyExists) {
    failures.push("Missing column sales.cancelled_qty");
  } else if (!salesCancelledQtyValid) {
    failures.push(
      `sales.cancelled_qty must be INTEGER NOT NULL DEFAULT 0 (found type=${cancelledColMeta.data_type}, nullable=${cancelledColMeta.is_nullable}, default=${cancelledColMeta.column_default})`,
    );
  }

  const movementsTable = await client.query(
    `SELECT to_regclass(format('%I.%I', $1::text, 'stock_movements')) IS NOT NULL AS exists`,
    [schemaName],
  );
  const stockMovementsTableExists = Boolean(movementsTable.rows[0]?.exists);

  const expectedCols = {
    id: { type: "uuid", nullable: "NO" },
    movement_type: { type: "text", nullable: "NO" },
    source_type: { type: "text", nullable: "NO" },
    source_id: { type: "text", nullable: "YES" },
    idempotency_key: { type: "text", nullable: "YES" },
    product_id: { type: "uuid", nullable: "YES" },
    batch_id: { type: "uuid", nullable: "NO" },
    stock_category: { type: "text", nullable: "NO" },
    quantity: { type: "integer", nullable: "NO" },
    balance_before: { type: "integer", nullable: "NO" },
    balance_after: { type: "integer", nullable: "NO" },
    effective_date: { type: "date", nullable: "NO" },
    notes: { type: "text", nullable: "YES" },
    actor_id: { type: "text", nullable: "YES" },
    actor_name: { type: "text", nullable: "YES" },
    created_at: { type: "timestamp with time zone", nullable: "NO" },
  };
  let missingStockMovementsColumns = Object.keys(expectedCols);
  let hasIdempotencyUniqueConstraint = false;

  if (!stockMovementsTableExists) {
    failures.push("Missing table stock_movements");
  } else {
    const smColsRes = await client.query(
      `SELECT column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = 'stock_movements'`,
      [schemaName],
    );
    const colMap = new Map(smColsRes.rows.map((r) => [r.column_name, r]));
    missingStockMovementsColumns = Object.keys(expectedCols).filter((c) => !colMap.has(c));
    if (missingStockMovementsColumns.length > 0) {
      failures.push(`Missing stock_movements column(s): ${missingStockMovementsColumns.join(", ")}`);
    }
    for (const [colName, spec] of Object.entries(expectedCols)) {
      const actual = colMap.get(colName);
      if (!actual) continue;
      if (actual.data_type !== spec.type) {
        failures.push(`stock_movements.${colName} has type "${actual.data_type}" (expected "${spec.type}")`);
      }
      if (actual.is_nullable !== spec.nullable) {
        failures.push(`stock_movements.${colName} nullability is "${actual.is_nullable}" (expected "${spec.nullable}")`);
      }
    }

    const smConRes = await client.query(
      `SELECT con.conname,
              con.contype,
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
              ) AS target_cols,
              pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con
       JOIN pg_class cls ON cls.oid = con.conrelid
       JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
       LEFT JOIN pg_class fcls ON fcls.oid = con.confrelid
       LEFT JOIN pg_namespace fnsp ON fnsp.oid = fcls.relnamespace
       WHERE nsp.nspname = $1 AND cls.relname = 'stock_movements'`,
      [schemaName],
    );
    const cons = smConRes.rows;

    hasIdempotencyUniqueConstraint = cons.some(
      (c) =>
        c.contype === "u" &&
        Array.isArray(c.cols) &&
        c.cols.length === 1 &&
        c.cols[0] === "idempotency_key",
    );
    if (!hasIdempotencyUniqueConstraint) {
      failures.push("Missing UNIQUE constraint on stock_movements.idempotency_key");
    }

    const hasBatchFk = cons.some(
      (c) =>
        c.contype === "f" &&
        c.cols?.[0] === "batch_id" &&
        c.target_schema === schemaName &&
        c.target_table === "batches" &&
        c.target_cols?.[0] === "id",
    );
    if (!hasBatchFk) {
      failures.push("Missing FK constraint stock_movements.batch_id -> batches(id)");
    }

    const hasProductFk = cons.some(
      (c) =>
        c.contype === "f" &&
        c.cols?.[0] === "product_id" &&
        c.target_schema === schemaName &&
        c.target_table === "products" &&
        c.target_cols?.[0] === "id",
    );
    if (!hasProductFk) {
      failures.push("Missing FK constraint stock_movements.product_id -> products(id)");
    }

    const hasMovementTypeCheck = cons.some((c) => {
      if (c.contype !== "c" || !c.cols?.includes("movement_type")) return false;
      const d = normalizeSqlExpr(c.def);
      return d.includes("'in'") && d.includes("'out'");
    });
    if (!hasMovementTypeCheck) {
      failures.push("Missing CHECK constraint on stock_movements.movement_type ('IN', 'OUT')");
    }

    const hasCategoryCheck = cons.some((c) => {
      if (c.contype !== "c" || !c.cols?.includes("stock_category")) return false;
      const d = normalizeSqlExpr(c.def);
      return (
        d.includes("'available'") &&
        d.includes("'display'") &&
        d.includes("'damage'") &&
        d.includes("'hold'")
      );
    });
    if (!hasCategoryCheck) {
      failures.push("Missing CHECK constraint on stock_movements.stock_category");
    }

    const hasQtyCheck = cons.some((c) => {
      if (c.contype !== "c" || !c.cols?.includes("quantity")) return false;
      return /quantity\s*>\s*0/.test(normalizeSqlExpr(c.def));
    });
    if (!hasQtyCheck) {
      failures.push("Missing CHECK (quantity > 0) constraint on stock_movements");
    }
  }

  // Verify stock_movements indexes with pg_index validity + exact columns
  const expectedSmIndexes = [
    { name: "idx_stock_movements_batch_date", cols: ["batch_id", "effective_date", "created_at"] },
    { name: "idx_stock_movements_product_date", cols: ["product_id", "effective_date"] },
    { name: "idx_stock_movements_source", cols: ["source_type", "source_id"] },
  ];
  const missingStockMovementIndexes = [];
  for (const spec of expectedSmIndexes) {
    const idx = await inspectCatalogIndex(client, schemaName, spec.name);
    if (!idx) {
      missingStockMovementIndexes.push(spec.name);
      failures.push(`Missing stock_movements index: ${spec.name}`);
      continue;
    }
    const keysMatch =
      Array.isArray(idx.key_exprs) &&
      idx.key_exprs.length === spec.cols.length &&
      spec.cols.every((c, i) => normalizeSqlExpr(idx.key_exprs[i]) === c);
    if (
      idx.relkind !== "i" ||
      idx.table_name !== "stock_movements" ||
      !idx.is_valid ||
      idx.is_unique ||
      !keysMatch ||
      idx.predicate
    ) {
      failures.push(
        `Invalid or mismatched index ${spec.name} (table=${idx.table_name}, valid=${idx.is_valid}, unique=${idx.is_unique}, keys=${JSON.stringify(idx.key_exprs)}, predicate=${idx.predicate || "NONE"})`,
      );
    }
  }

  // Count duplicate active Pending P- challans
  const dupActiveP = await client.query(`
    SELECT sales_id, COUNT(*)::int AS cnt
    FROM challans
    WHERE challan_no LIKE 'P-%' AND status = 'Pending' AND is_cancelled = FALSE AND sales_id IS NOT NULL
    GROUP BY sales_id
    HAVING COUNT(*) > 1
    ORDER BY cnt DESC, sales_id ASC
    LIMIT 25
  `);
  const dupActivePCountRes = await client.query(`
    SELECT COUNT(*)::int AS cnt
    FROM (
      SELECT sales_id
      FROM challans
      WHERE challan_no LIKE 'P-%' AND status = 'Pending' AND is_cancelled = FALSE AND sales_id IS NOT NULL
      GROUP BY sales_id
      HAVING COUNT(*) > 1
    ) sub
  `);
  const duplicateActivePendingPCount = dupActivePCountRes.rows[0]?.cnt || 0;
  const duplicateActivePendingPSalesIds = dupActiveP.rows.map((r) => r.sales_id);

  // Verify idx_challans_unique_active_p strictly (table, indisvalid, indisunique, [sales_id], predicate)
  const uniquePIdx = await inspectCatalogIndex(client, schemaName, "idx_challans_unique_active_p");
  let uniqueActivePIndexExists = false;
  let uniqueActivePStatus = "PRESENT";

  if (!uniquePIdx) {
    if (duplicateActivePendingPCount > 0) {
      uniqueActivePStatus = "DEFERRED_DUPLICATES_PRESENT";
      warnings.push(
        `idx_challans_unique_active_p is absent because ${duplicateActivePendingPCount} sale(s) have duplicate active Pending P- challans (sales_id sample: ${duplicateActivePendingPSalesIds.join(", ")})`,
      );
    } else {
      uniqueActivePStatus = "MISSING";
      failures.push(
        "Missing index idx_challans_unique_active_p (0 duplicate active Pending P- challans exist, so index is required)",
      );
    }
  } else {
    const keysOk =
      Array.isArray(uniquePIdx.key_exprs) &&
      uniquePIdx.key_exprs.length === 1 &&
      normalizeSqlExpr(uniquePIdx.key_exprs[0]) === "sales_id";
    const predNorm = normalizeSqlExpr(uniquePIdx.predicate);
    const predOk =
      (predNorm.includes("challan_no ~~ 'p-%'") || predNorm.includes("challan_no like 'p-%'")) &&
      predNorm.includes("status = 'pending'") &&
      (predNorm.includes("is_cancelled = false") || predNorm.includes("not is_cancelled"));

    if (
      uniquePIdx.relkind !== "i" ||
      uniquePIdx.table_name !== "challans" ||
      !uniquePIdx.is_valid ||
      !uniquePIdx.is_unique ||
      !keysOk ||
      !predOk
    ) {
      uniqueActivePStatus = "INVALID_DEFINITION";
      failures.push(
        `Index idx_challans_unique_active_p has invalid or mismatched definition (table=${uniquePIdx.table_name}, valid=${uniquePIdx.is_valid}, unique=${uniquePIdx.is_unique}, keys=${JSON.stringify(uniquePIdx.key_exprs)}, predicate=${uniquePIdx.predicate || "NONE"})`,
      );
    } else {
      uniqueActivePIndexExists = true;
    }
  }

  return {
    ok: failures.length === 0,
    salesCancelledQtyExists,
    salesCancelledQtyValid,
    stockMovementsTableExists,
    missingStockMovementsColumns,
    hasIdempotencyUniqueConstraint,
    stockMovementsIndexesExist:
      missingStockMovementIndexes.length === 0 &&
      !failures.some((f) => f.includes("stock_movements index") || f.includes("idx_stock_movements_")),
    missingStockMovementIndexes,
    uniqueActivePIndexExists,
    uniqueActivePStatus,
    duplicateActivePendingPCount,
    duplicateActivePendingPSalesIds,
    warnings,
    failures,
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
        const verification = await verifyMigration();
        console.log("=== MILESTONE 2 VERIFICATION ===");
        console.log(JSON.stringify(verification, null, 2));
        if (!verification.ok) exitCode = 1;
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
