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
    WHERE table_schema = current_schema() AND table_name = 'sales_returns'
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
            AND conrelid = format('%I.sales_returns', current_schema())::regclass
        ) THEN
          ALTER TABLE sales_returns ADD CONSTRAINT sales_returns_idempotency_key_key UNIQUE (idempotency_key);
        END IF;
      END $$;
    `);

    const returnTypeCol = await client.query(`
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'sales_returns' AND column_name = 'return_type'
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
            AND conrelid = format('%I.sales_returns', current_schema())::regclass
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

async function verifyMilestone3Migration(client = db) {
  const schemaRes = await client.query(`SELECT current_schema() AS schema_name`);
  const schemaName = schemaRes.rows[0]?.schema_name || "public";

  const tblRes = await client.query(
    `SELECT to_regclass(format('%I.%I', $1::text, 'sales_returns')) IS NOT NULL AS exists`,
    [schemaName],
  );
  const tableExists = Boolean(tblRes.rows[0]?.exists);
  const expectedColSpecs = {
    sales_id: { type: "uuid", nullable: "YES" },
    challan_id: { type: "uuid", nullable: "YES" },
    challan_no: { type: "text", nullable: "YES" },
    return_type: { type: "text", nullable: "NO", defaultVal: "'independent'" },
    idempotency_key: { type: "text", nullable: "YES" },
  };
  const expectedCols = Object.keys(expectedColSpecs);
  const requiredIndexes = [
    { name: "idx_sales_returns_sales_id", cols: ["sales_id"] },
    { name: "idx_sales_returns_challan_id", cols: ["challan_id"] },
    { name: "idx_sales_returns_return_type", cols: ["return_type"] },
  ];

  if (!tableExists) {
    return {
      ok: false,
      tableExists: false,
      allColumnsPresent: false,
      missingColumns: expectedCols,
      allIndexesPresent: false,
      missingIndexes: requiredIndexes.map((r) => r.name),
      hasReturnTypeConstraint: false,
      hasIdempotencyUniqueConstraint: false,
      isReturnTypeNotNull: false,
      failures: ["Missing table sales_returns"],
    };
  }

  const failures = [];
  const colsRes = await client.query(
    `SELECT column_name, data_type, is_nullable, column_default
     FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = 'sales_returns'
       AND column_name = ANY($2::text[])`,
    [schemaName, expectedCols],
  );
  const colMap = new Map(colsRes.rows.map((r) => [r.column_name, r]));
  const missingColumns = expectedCols.filter((c) => !colMap.has(c));
  if (missingColumns.length > 0) {
    failures.push(`Missing sales_returns column(s): ${missingColumns.join(", ")}`);
  }

  for (const [colName, spec] of Object.entries(expectedColSpecs)) {
    const actual = colMap.get(colName);
    if (!actual) continue;
    if (actual.data_type !== spec.type) {
      failures.push(`sales_returns.${colName} has type "${actual.data_type}" (expected "${spec.type}")`);
    }
    if (actual.is_nullable !== spec.nullable) {
      failures.push(`sales_returns.${colName} nullability is "${actual.is_nullable}" (expected "${spec.nullable}")`);
    }
    if (spec.defaultVal) {
      const defNorm = normalizeSqlExpr(actual.column_default);
      if (defNorm !== spec.defaultVal) {
        failures.push(`sales_returns.${colName} default is "${actual.column_default}" (expected ${spec.defaultVal})`);
      }
    }
  }
  const returnTypeRow = colMap.get("return_type");
  const isReturnTypeNotNull = Boolean(returnTypeRow && returnTypeRow.is_nullable === "NO");

  const missingIndexes = [];
  for (const spec of requiredIndexes) {
    const idx = await inspectCatalogIndex(client, schemaName, spec.name);
    if (!idx) {
      missingIndexes.push(spec.name);
      failures.push(`Missing Milestone 3 index: ${spec.name}`);
      continue;
    }
    const keysOk =
      Array.isArray(idx.key_exprs) &&
      idx.key_exprs.length === spec.cols.length &&
      spec.cols.every((c, i) => normalizeSqlExpr(idx.key_exprs[i]) === c);
    if (
      idx.relkind !== "i" ||
      idx.table_name !== "sales_returns" ||
      !idx.is_valid ||
      idx.is_unique ||
      !keysOk ||
      idx.predicate
    ) {
      failures.push(
        `Invalid or mismatched index ${spec.name} (table=${idx.table_name}, valid=${idx.is_valid}, unique=${idx.is_unique}, keys=${JSON.stringify(idx.key_exprs)})`,
      );
    }
  }

  const conRes = await client.query(
    `SELECT con.conname,
            con.contype,
            con.confdeltype::text AS delete_action,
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
     WHERE nsp.nspname = $1 AND cls.relname = 'sales_returns'`,
    [schemaName],
  );
  const cons = conRes.rows;

  const hasReturnTypeConstraint = cons.some((c) => {
    if (c.contype !== "c" || !c.cols?.includes("return_type")) return false;
    const d = normalizeSqlExpr(c.def);
    return (
      d.includes("'sales_linked'") &&
      d.includes("'independent'") &&
      d.includes("'legacy_unallocated'")
    );
  });
  if (!hasReturnTypeConstraint) {
    failures.push("Missing CHECK constraint on sales_returns.return_type ('sales_linked', 'independent', 'legacy_unallocated')");
  }

  const hasIdempotencyUniqueConstraint = cons.some(
    (c) =>
      c.contype === "u" &&
      Array.isArray(c.cols) &&
      c.cols.length === 1 &&
      c.cols[0] === "idempotency_key",
  );
  if (!hasIdempotencyUniqueConstraint) {
    failures.push("Missing UNIQUE constraint on sales_returns.idempotency_key");
  }

  const hasSalesFk = cons.some(
    (c) =>
      c.contype === "f" &&
      c.cols?.[0] === "sales_id" &&
      c.target_schema === schemaName &&
      c.target_table === "sales" &&
      c.target_cols?.[0] === "id" &&
      c.delete_action === "n",
  );
  if (!hasSalesFk) {
    failures.push("Missing FK constraint sales_returns.sales_id -> sales(id) ON DELETE SET NULL");
  }

  const hasChallanFk = cons.some(
    (c) =>
      c.contype === "f" &&
      c.cols?.[0] === "challan_id" &&
      c.target_schema === schemaName &&
      c.target_table === "challans" &&
      c.target_cols?.[0] === "id" &&
      c.delete_action === "n",
  );
  if (!hasChallanFk) {
    failures.push("Missing FK constraint sales_returns.challan_id -> challans(id) ON DELETE SET NULL");
  }

  return {
    ok: failures.length === 0,
    tableExists: true,
    allColumnsPresent: missingColumns.length === 0,
    missingColumns,
    allIndexesPresent:
      missingIndexes.length === 0 &&
      !failures.some((f) => f.includes("index") || f.includes("idx_sales_returns_")),
    missingIndexes,
    hasReturnTypeConstraint,
    hasIdempotencyUniqueConstraint,
    isReturnTypeNotNull,
    hasSalesFk,
    hasChallanFk,
    failures,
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
        const verification = await verifyMilestone3Migration();
        console.log("=== MILESTONE 3 VERIFICATION ===");
        console.log(JSON.stringify(verification, null, 2));
        if (!verification.ok) process.exitCode = 1;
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
