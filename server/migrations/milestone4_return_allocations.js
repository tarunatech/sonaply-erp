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

async function verifyMilestone4Migration(client = db) {
  const schemaRes = await client.query(`SELECT current_schema() AS schema_name`);
  const schemaName = schemaRes.rows[0]?.schema_name || "public";

  const tableRes = await client.query(
    `SELECT to_regclass(format('%I.%I', $1::text, 'sales_return_allocations')) IS NOT NULL AS exists`,
    [schemaName],
  );
  const expectedIndexes = [
    { name: "idx_sales_return_allocations_return_id", cols: ["sales_return_id"] },
    { name: "idx_sales_return_allocations_challan_id", cols: ["challan_id"] },
    { name: "idx_sales_return_allocations_sales_id", cols: ["sales_id"] },
  ];
  if (!tableRes.rows[0]?.exists) {
    return {
      ok: false,
      tableExists: false,
      allColumnsPresent: false,
      missingColumns: ["sales_return_allocations table missing"],
      allIndexesPresent: false,
      missingIndexes: expectedIndexes.map((r) => r.name),
      hasRequiredConstraints: false,
      failures: ["Missing table sales_return_allocations"],
    };
  }

  const failures = [];
  const expectedColSpecs = {
    id: { type: "uuid", nullable: "NO" },
    sales_return_id: { type: "uuid", nullable: "NO" },
    sales_id: { type: "uuid", nullable: "NO" },
    challan_id: { type: "uuid", nullable: "NO" },
    challan_no: { type: "text", nullable: "NO" },
    product_id: { type: "uuid", nullable: "YES" },
    batch_id: { type: "uuid", nullable: "YES" },
    allocated_qty: { type: "integer", nullable: "NO" },
    idempotency_key: { type: "text", nullable: "YES" },
    notes: { type: "text", nullable: "YES" },
    allocated_by: { type: "text", nullable: "YES" },
    created_at: { type: "timestamp with time zone", nullable: "NO" },
  };
  const colsRes = await client.query(
    `SELECT column_name, data_type, is_nullable
     FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = 'sales_return_allocations'`,
    [schemaName],
  );
  const colMap = new Map(colsRes.rows.map((r) => [r.column_name, r]));
  const missingColumns = Object.keys(expectedColSpecs).filter((c) => !colMap.has(c));
  if (missingColumns.length > 0) {
    failures.push(`Missing sales_return_allocations column(s): ${missingColumns.join(", ")}`);
  }
  for (const [colName, spec] of Object.entries(expectedColSpecs)) {
    const actual = colMap.get(colName);
    if (!actual) continue;
    if (actual.data_type !== spec.type) {
      failures.push(`sales_return_allocations.${colName} has type "${actual.data_type}" (expected "${spec.type}")`);
    }
    if (actual.is_nullable !== spec.nullable) {
      failures.push(`sales_return_allocations.${colName} nullability is "${actual.is_nullable}" (expected "${spec.nullable}")`);
    }
  }

  const missingIndexes = [];
  for (const spec of expectedIndexes) {
    const idx = await inspectCatalogIndex(client, schemaName, spec.name);
    if (!idx) {
      missingIndexes.push(spec.name);
      failures.push(`Missing Milestone 4 index: ${spec.name}`);
      continue;
    }
    const keysOk =
      Array.isArray(idx.key_exprs) &&
      idx.key_exprs.length === spec.cols.length &&
      spec.cols.every((c, i) => normalizeSqlExpr(idx.key_exprs[i]) === c);
    if (
      idx.relkind !== "i" ||
      idx.table_name !== "sales_return_allocations" ||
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
    `SELECT con.contype,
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
     WHERE nsp.nspname = $1 AND cls.relname = 'sales_return_allocations'`,
    [schemaName],
  );
  const cons = conRes.rows;

  const hasReturnFk = cons.some(
    (c) =>
      c.contype === "f" &&
      c.cols?.[0] === "sales_return_id" &&
      c.target_schema === schemaName &&
      c.target_table === "sales_returns" &&
      c.target_cols?.[0] === "id" &&
      c.delete_action === "c",
  );
  const hasSalesFk = cons.some(
    (c) =>
      c.contype === "f" &&
      c.cols?.[0] === "sales_id" &&
      c.target_schema === schemaName &&
      c.target_table === "sales" &&
      c.target_cols?.[0] === "id",
  );
  const hasChallanFk = cons.some(
    (c) =>
      c.contype === "f" &&
      c.cols?.[0] === "challan_id" &&
      c.target_schema === schemaName &&
      c.target_table === "challans" &&
      c.target_cols?.[0] === "id",
  );
  const hasProductFk = cons.some(
    (c) =>
      c.contype === "f" &&
      c.cols?.[0] === "product_id" &&
      c.target_schema === schemaName &&
      c.target_table === "products" &&
      c.target_cols?.[0] === "id",
  );
  const hasBatchFk = cons.some(
    (c) =>
      c.contype === "f" &&
      c.cols?.[0] === "batch_id" &&
      c.target_schema === schemaName &&
      c.target_table === "batches" &&
      c.target_cols?.[0] === "id",
  );
  const hasIdemUnique = cons.some(
    (c) =>
      c.contype === "u" &&
      Array.isArray(c.cols) &&
      c.cols.length === 1 &&
      c.cols[0] === "idempotency_key",
  );
  const hasQtyCheck = cons.some((c) => {
    if (c.contype !== "c" || !c.cols?.includes("allocated_qty")) return false;
    return /allocated_qty\s*>\s*0/.test(normalizeSqlExpr(c.def));
  });
  const hasRequiredConstraints =
    hasReturnFk && hasSalesFk && hasChallanFk && hasProductFk && hasBatchFk && hasIdemUnique && hasQtyCheck;

  if (!hasReturnFk) {
    failures.push("Missing FK constraint sales_return_allocations.sales_return_id -> sales_returns(id) ON DELETE CASCADE");
  }
  if (!hasSalesFk || !hasChallanFk || !hasProductFk || !hasBatchFk) {
    failures.push("Missing required FK constraint(s) on sales_return_allocations (sales_id/challan_id/product_id/batch_id)");
  }
  if (!hasIdemUnique) {
    failures.push("Missing UNIQUE constraint on sales_return_allocations.idempotency_key");
  }
  if (!hasQtyCheck) {
    failures.push("Missing CHECK (allocated_qty > 0) constraint on sales_return_allocations");
  }

  return {
    ok: failures.length === 0,
    tableExists: true,
    allColumnsPresent: missingColumns.length === 0,
    missingColumns,
    allIndexesPresent:
      missingIndexes.length === 0 &&
      !failures.some((f) => f.includes("index") || f.includes("idx_sales_return_allocations_")),
    missingIndexes,
    hasRequiredConstraints,
    failures,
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
        const verification = await verifyMilestone4Migration();
        console.log("=== MILESTONE 4 VERIFICATION ===");
        console.log(JSON.stringify(verification, null, 2));
        if (!verification.ok) process.exitCode = 1;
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
