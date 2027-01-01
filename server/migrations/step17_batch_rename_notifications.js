const db = require("../db");

/**
 * Step 17: Batch Rename Notification Columns & Pending Index
 *
 * Standalone, transactional, idempotent migration for:
 *   - batch_rename_history.product_id UUID REFERENCES products(id)
 *   - batch_rename_history.is_consumed BOOLEAN NOT NULL DEFAULT FALSE
 *   - batch_rename_history.consumed_at TIMESTAMPTZ
 *   - batch_rename_history.consumed_sale_id UUID REFERENCES sales(id)
 *   - idx_batch_rename_history_pending ON batch_rename_history(product_id) WHERE is_consumed = FALSE
 *
 * Preserves all existing batch_rename_history rows (only fills NULL is_consumed -> FALSE
 * on partially migrated schemas so NOT NULL can be enforced safely).
 *
 * Supports:
 *   --preview   Read-only readiness, partial-schema, and conflict check
 *   --apply     Transactional idempotent schema repair / application
 *   --verify    Strict verification of columns, types, defaults, FKs, and partial index
 */

const INDEX_NAME = "idx_batch_rename_history_pending";
const PRODUCT_FK_NAME = "batch_rename_history_product_id_fkey";
const SALE_FK_NAME = "batch_rename_history_consumed_sale_id_fkey";

function normalizeBooleanDefault(defVal) {
  if (defVal === null || defVal === undefined) return "";
  return String(defVal)
    .toLowerCase()
    .replace(/::boolean/g, "")
    .replace(/[()]/g, "")
    .trim();
}

function normalizePredicate(pred) {
  if (!pred) return "";
  let s = String(pred).replace(/\s+/g, " ").trim().toLowerCase();
  while (s.startsWith("(") && s.endsWith(")")) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

async function inspectStep17State(client = db) {
  const schemaRes = await client.query(`SELECT current_schema() AS schema_name`);
  const schemaName = schemaRes.rows[0]?.schema_name || "public";

  const regRes = await client.query(
    `SELECT
       to_regclass(format('%I.%I', $1::text, 'batch_rename_history')) IS NOT NULL AS brh_exists,
       to_regclass(format('%I.%I', $1::text, 'products')) IS NOT NULL AS products_exists,
       to_regclass(format('%I.%I', $1::text, 'sales')) IS NOT NULL AS sales_exists,
       to_regclass(format('%I.%I', $1::text, 'batches')) IS NOT NULL AS batches_exists`,
    [schemaName],
  );
  const reg = regRes.rows[0] || {};
  const prerequisites = {
    schemaName,
    batchRenameHistoryExists: Boolean(reg.brh_exists),
    productsExists: Boolean(reg.products_exists),
    salesExists: Boolean(reg.sales_exists),
    batchesExists: Boolean(reg.batches_exists),
  };

  const missingPrerequisites = [];
  if (!prerequisites.productsExists) missingPrerequisites.push("products");
  if (!prerequisites.salesExists) missingPrerequisites.push("sales");
  if (!prerequisites.batchRenameHistoryExists) {
    missingPrerequisites.push("batch_rename_history");
  }

  let existingRowCount = 0;
  let nullIsConsumedCount = 0;
  const columns = {};

  if (prerequisites.batchRenameHistoryExists) {
    const cntRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM batch_rename_history`,
    );
    existingRowCount = cntRes.rows[0]?.cnt || 0;

    const colRes = await client.query(
      `SELECT column_name, data_type, udt_name, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = $1
         AND table_name = 'batch_rename_history'
         AND column_name IN ('product_id', 'is_consumed', 'consumed_at', 'consumed_sale_id')`,
      [schemaName],
    );
    for (const row of colRes.rows) {
      columns[row.column_name] = row;
    }

    if (columns.is_consumed) {
      const nullRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM batch_rename_history WHERE is_consumed IS NULL`,
      );
      nullIsConsumedCount = nullRes.rows[0]?.cnt || 0;
    }
  }

  const expectedTypes = {
    product_id: "uuid",
    is_consumed: "boolean",
    consumed_at: "timestamp with time zone",
    consumed_sale_id: "uuid",
  };

  const missingColumns = [];
  const columnConflicts = [];
  for (const [colName, expectedType] of Object.entries(expectedTypes)) {
    const info = columns[colName];
    if (!info) {
      missingColumns.push(colName);
    } else if (info.data_type !== expectedType) {
      columnConflicts.push(
        `Column batch_rename_history.${colName} has incompatible type "${info.data_type}" (expected "${expectedType}")`,
      );
    }
  }

  const isConsumedMeta = columns.is_consumed || null;
  const isConsumedDefaultOk = isConsumedMeta
    ? normalizeBooleanDefault(isConsumedMeta.column_default) === "false"
    : false;
  const isConsumedNotNullOk = isConsumedMeta
    ? isConsumedMeta.is_nullable === "NO"
    : false;

  // Inspect FK constraints on batch_rename_history
  let allConstraints = [];
  if (prerequisites.batchRenameHistoryExists) {
    const conRes = await client.query(
      `SELECT
         con.conname AS constraint_name,
         con.contype AS constraint_type,
         array_length(con.conkey, 1) AS key_len,
         ARRAY(
           SELECT a.attname::text
           FROM unnest(con.conkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
           JOIN pg_attribute a ON a.attrelid = cls.oid AND a.attnum = k.attnum
           ORDER BY k.ord
         ) AS source_columns,
         fnsp.nspname::text AS target_schema,
         fcls.relname::text AS target_table,
         ARRAY(
           SELECT fa.attname::text
           FROM unnest(con.confkey::int2[]) WITH ORDINALITY AS fk(attnum, ord)
           JOIN pg_attribute fa ON fa.attrelid = fcls.oid AND fa.attnum = fk.attnum
           ORDER BY fk.ord
         ) AS target_columns,
         pg_get_constraintdef(con.oid) AS definition
       FROM pg_constraint con
       JOIN pg_class cls ON cls.oid = con.conrelid
       JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
       LEFT JOIN pg_class fcls ON fcls.oid = con.confrelid
       LEFT JOIN pg_namespace fnsp ON fnsp.oid = fcls.relnamespace
       WHERE nsp.nspname = $1
         AND cls.relname = 'batch_rename_history'
       ORDER BY con.conname`,
      [schemaName],
    );
    allConstraints = conRes.rows;
  }

  const fkConstraints = allConstraints.filter((c) => c.constraint_type === "f");
  const fkConflicts = [];

  const evalFk = (colName, expectedTable, expectedConstraintName) => {
    const matchesCol = fkConstraints.filter(
      (c) => Array.isArray(c.source_columns) && c.source_columns.includes(colName),
    );
    let hasValidFk = false;
    for (const fk of matchesCol) {
      const validSingleTarget =
        fk.key_len === 1 &&
        fk.source_columns[0] === colName &&
        fk.target_schema === schemaName &&
        fk.target_table === expectedTable &&
        Array.isArray(fk.target_columns) &&
        fk.target_columns.length === 1 &&
        fk.target_columns[0] === "id";
      if (validSingleTarget) {
        hasValidFk = true;
      } else {
        fkConflicts.push(
          `Constraint "${fk.constraint_name}" on batch_rename_history.${colName} has unexpected FK definition: ${fk.definition}`,
        );
      }
    }

    const nameCollision = allConstraints.find(
      (c) =>
        c.constraint_name === expectedConstraintName &&
        !(
          c.constraint_type === "f" &&
          c.key_len === 1 &&
          c.source_columns?.[0] === colName &&
          c.target_schema === schemaName &&
          c.target_table === expectedTable &&
          c.target_columns?.[0] === "id"
        ),
    );
    if (nameCollision) {
      fkConflicts.push(
        `Constraint name "${expectedConstraintName}" already exists with conflicting definition: ${nameCollision.definition}`,
      );
    }

    return hasValidFk;
  };

  const productIdFkPresent = evalFk("product_id", "products", PRODUCT_FK_NAME);
  const consumedSaleIdFkPresent = evalFk(
    "consumed_sale_id",
    "sales",
    SALE_FK_NAME,
  );

  // Inspect index / relation name collisions in current_schema()
  const idxRes = await client.query(
    `SELECT
       icls.relname::text AS index_name,
       icls.relkind::text AS relkind,
       tcls.relname::text AS table_name,
       idx.indisunique AS is_unique,
       idx.indisvalid AS is_valid,
       ARRAY(
         SELECT a.attname::text
         FROM unnest(idx.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
         LEFT JOIN pg_attribute a ON a.attrelid = tcls.oid AND a.attnum = k.attnum
         ORDER BY k.ord
       ) AS indexed_columns,
       pg_get_expr(idx.indpred, idx.indrelid) AS predicate,
       pg_get_indexdef(idx.indexrelid) AS index_def
     FROM pg_class icls
     JOIN pg_namespace insp ON insp.oid = icls.relnamespace
     LEFT JOIN pg_index idx ON idx.indexrelid = icls.oid
     LEFT JOIN pg_class tcls ON tcls.oid = idx.indrelid
     WHERE insp.nspname = $1
       AND icls.relname = $2`,
    [schemaName, INDEX_NAME],
  );
  const idxRow = idxRes.rows[0] || null;
  let indexExists = false;
  let indexValid = false;
  let indexConflict = null;

  if (idxRow) {
    indexExists = true;
    const colsOk =
      Array.isArray(idxRow.indexed_columns) &&
      idxRow.indexed_columns.length === 1 &&
      idxRow.indexed_columns[0] === "product_id";
    const predNorm = normalizePredicate(idxRow.predicate);
    const predOk = predNorm === "is_consumed = false";
    const tableOk =
      idxRow.relkind === "i" && idxRow.table_name === "batch_rename_history";

    if (
      tableOk &&
      !idxRow.is_unique &&
      idxRow.is_valid &&
      colsOk &&
      predOk
    ) {
      indexValid = true;
    } else {
      indexConflict = `Existing relation/index "${INDEX_NAME}" conflicts with expected definition ON batch_rename_history(product_id) WHERE is_consumed = FALSE (found table=${idxRow.table_name}, unique=${idxRow.is_unique}, valid=${idxRow.is_valid}, columns=${JSON.stringify(idxRow.indexed_columns)}, predicate=${idxRow.predicate || "NONE"})`;
    }
  }

  return {
    schemaName,
    prerequisites,
    missingPrerequisites,
    existingRowCount,
    nullIsConsumedCount,
    columns,
    missingColumns,
    columnConflicts,
    isConsumedDefaultOk,
    isConsumedNotNullOk,
    foreignKeys: {
      productIdFkPresent,
      consumedSaleIdFkPresent,
      conflicts: fkConflicts,
    },
    index: {
      name: INDEX_NAME,
      exists: indexExists,
      valid: indexValid,
      predicate: idxRow ? idxRow.predicate : null,
      definition: idxRow ? idxRow.index_def : null,
      conflict: indexConflict,
    },
  };
}

async function generatePreview(client = db) {
  const s = await inspectStep17State(client);
  const conflicts = [
    ...s.columnConflicts,
    ...s.foreignKeys.conflicts,
    ...(s.index.conflict ? [s.index.conflict] : []),
  ];
  const needsChanges =
    s.missingColumns.length > 0 ||
    !s.isConsumedDefaultOk ||
    !s.isConsumedNotNullOk ||
    s.nullIsConsumedCount > 0 ||
    !s.foreignKeys.productIdFkPresent ||
    !s.foreignKeys.consumedSaleIdFkPresent ||
    !s.index.valid;

  return {
    schemaName: s.schemaName,
    prerequisitesPresent: s.missingPrerequisites.length === 0,
    missingPrerequisites: s.missingPrerequisites,
    existingRowCount: s.existingRowCount,
    nullIsConsumedCount: s.nullIsConsumedCount,
    missingColumns: s.missingColumns,
    isConsumedDefaultOk: s.isConsumedDefaultOk,
    isConsumedNotNullOk: s.isConsumedNotNullOk,
    productIdFkPresent: s.foreignKeys.productIdFkPresent,
    consumedSaleIdFkPresent: s.foreignKeys.consumedSaleIdFkPresent,
    pendingIndexPresent: s.index.exists,
    pendingIndexValid: s.index.valid,
    pendingIndexPredicate: s.index.predicate,
    conflicts,
    needsChanges,
    readyToApply: s.missingPrerequisites.length === 0 && conflicts.length === 0,
    willDeleteOrRewriteExistingHistory: false,
  };
}

async function applyStep17Migration(externalClient = null) {
  return await db.withTransaction(externalClient, async (client) => {
    const initial = await inspectStep17State(client);

    if (initial.missingPrerequisites.length > 0) {
      throw new Error(
        `Step 17 migration cannot run in schema "${initial.schemaName}": missing prerequisite table(s): ${initial.missingPrerequisites.join(", ")}. Ensure Milestone 1 has been applied first.`,
      );
    }

    if (initial.columnConflicts.length > 0) {
      throw new Error(
        `Step 17 schema conflict detected: ${initial.columnConflicts.join("; ")}`,
      );
    }

    if (initial.foreignKeys.conflicts.length > 0) {
      throw new Error(
        `Step 17 foreign key conflict detected: ${initial.foreignKeys.conflicts.join("; ")}`,
      );
    }

    if (initial.index.conflict) {
      throw new Error(`Step 17 index conflict detected: ${initial.index.conflict}`);
    }

    // Lock existing table cleanly before altering columns/constraints/index
    await client.query(`LOCK TABLE batch_rename_history IN SHARE UPDATE EXCLUSIVE MODE`);

    // 1. Add missing columns (no existing rows deleted or rewritten)
    if (!initial.columns.product_id) {
      await client.query(
        `ALTER TABLE batch_rename_history ADD COLUMN IF NOT EXISTS product_id UUID REFERENCES products(id)`,
      );
    }

    if (!initial.columns.is_consumed) {
      await client.query(
        `ALTER TABLE batch_rename_history ADD COLUMN IF NOT EXISTS is_consumed BOOLEAN NOT NULL DEFAULT FALSE`,
      );
    } else {
      if (initial.nullIsConsumedCount > 0) {
        await client.query(
          `UPDATE batch_rename_history SET is_consumed = FALSE WHERE is_consumed IS NULL`,
        );
      }
      if (!initial.isConsumedDefaultOk) {
        await client.query(
          `ALTER TABLE batch_rename_history ALTER COLUMN is_consumed SET DEFAULT FALSE`,
        );
      }
      if (!initial.isConsumedNotNullOk) {
        await client.query(
          `ALTER TABLE batch_rename_history ALTER COLUMN is_consumed SET NOT NULL`,
        );
      }
    }

    if (!initial.columns.consumed_at) {
      await client.query(
        `ALTER TABLE batch_rename_history ADD COLUMN IF NOT EXISTS consumed_at TIMESTAMPTZ`,
      );
    }

    if (!initial.columns.consumed_sale_id) {
      await client.query(
        `ALTER TABLE batch_rename_history ADD COLUMN IF NOT EXISTS consumed_sale_id UUID REFERENCES sales(id)`,
      );
    }

    // 2. Ensure foreign keys exist if columns were created earlier without FK constraints
    const postColsState = await inspectStep17State(client);
    if (!postColsState.foreignKeys.productIdFkPresent) {
      await client.query(
        `ALTER TABLE batch_rename_history ADD CONSTRAINT ${PRODUCT_FK_NAME} FOREIGN KEY (product_id) REFERENCES products(id)`,
      );
    }
    if (!postColsState.foreignKeys.consumedSaleIdFkPresent) {
      await client.query(
        `ALTER TABLE batch_rename_history ADD CONSTRAINT ${SALE_FK_NAME} FOREIGN KEY (consumed_sale_id) REFERENCES sales(id)`,
      );
    }

    // 3. Ensure partial pending-notifications index exists with exact predicate
    if (!postColsState.index.exists) {
      await client.query(
        `CREATE INDEX IF NOT EXISTS ${INDEX_NAME} ON batch_rename_history(product_id) WHERE is_consumed = FALSE`,
      );
    }

    // 4. Verify inside the transaction before committing
    const verified = await verifyStep17Migration(client);
    if (!verified.ok) {
      throw new Error(
        `Step 17 post-apply verification failed: ${JSON.stringify(verified)}`,
      );
    }

    return {
      schemaUpdated: true,
      schemaName: initial.schemaName,
      existingRowCountPreserved: initial.existingRowCount,
      nullIsConsumedBackfilled: initial.nullIsConsumedCount,
      batchRenameNotificationsReady: true,
      verified,
    };
  });
}

async function verifyStep17Migration(client = db) {
  const s = await inspectStep17State(client);
  const failures = [];

  if (s.missingPrerequisites.length > 0) {
    failures.push(`Missing tables: ${s.missingPrerequisites.join(", ")}`);
  }
  if (s.missingColumns.length > 0) {
    failures.push(`Missing columns: ${s.missingColumns.join(", ")}`);
  }
  if (s.columnConflicts.length > 0) {
    failures.push(...s.columnConflicts);
  }
  if (s.columns.is_consumed) {
    if (!s.isConsumedDefaultOk) {
      failures.push(
        `is_consumed default must be FALSE (found "${s.columns.is_consumed.column_default}")`,
      );
    }
    if (!s.isConsumedNotNullOk) {
      failures.push(`is_consumed must be NOT NULL`);
    }
    if (s.nullIsConsumedCount > 0) {
      failures.push(`Found ${s.nullIsConsumedCount} rows with NULL is_consumed`);
    }
  }
  if (s.foreignKeys.conflicts.length > 0) {
    failures.push(...s.foreignKeys.conflicts);
  }
  if (s.prerequisites.batchRenameHistoryExists) {
    if (!s.foreignKeys.productIdFkPresent) {
      failures.push(
        `Missing FK constraint batch_rename_history.product_id -> products(id)`,
      );
    }
    if (!s.foreignKeys.consumedSaleIdFkPresent) {
      failures.push(
        `Missing FK constraint batch_rename_history.consumed_sale_id -> sales(id)`,
      );
    }
    if (!s.index.exists) {
      failures.push(`Missing partial index ${INDEX_NAME}`);
    } else if (s.index.conflict) {
      failures.push(s.index.conflict);
    } else if (!s.index.valid) {
      failures.push(`Index ${INDEX_NAME} is invalid`);
    }
  }

  return {
    ok: failures.length === 0,
    schemaName: s.schemaName,
    tableExists: s.prerequisites.batchRenameHistoryExists,
    prerequisitesPresent: s.missingPrerequisites.length === 0,
    allColumnsPresent: s.missingColumns.length === 0,
    missingColumns: s.missingColumns,
    columnTypesMatch: s.columnConflicts.length === 0 && s.missingColumns.length === 0,
    isConsumedDefaultFalse: s.isConsumedDefaultOk,
    isConsumedNotNull: s.isConsumedNotNullOk,
    nullIsConsumedCount: s.nullIsConsumedCount,
    productIdFkValid: s.foreignKeys.productIdFkPresent,
    consumedSaleIdFkValid: s.foreignKeys.consumedSaleIdFkPresent,
    pendingIndexValid: s.index.valid,
    pendingIndexPredicate: s.index.predicate,
    failures,
  };
}

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  (async () => {
    try {
      if (args.has("--preview")) {
        const preview = await generatePreview();
        console.log("=== STEP 17 MIGRATION PREVIEW ===");
        console.log(JSON.stringify(preview, null, 2));
        if (!preview.prerequisitesPresent || preview.conflicts.length > 0) {
          process.exitCode = 1;
        }
      } else if (args.has("--verify")) {
        const verification = await verifyStep17Migration();
        console.log("=== STEP 17 VERIFICATION ===");
        console.log(JSON.stringify(verification, null, 2));
        if (!verification.ok) {
          process.exitCode = 1;
        }
      } else if (args.has("--apply")) {
        const summary = await applyStep17Migration();
        console.log("=== STEP 17 MIGRATION APPLIED ===");
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log(
          "Usage: node server/migrations/step17_batch_rename_notifications.js [--preview | --apply | --verify]",
        );
      }
    } catch (err) {
      console.error("Step 17 migration script failed:", err.message || err);
      process.exitCode = 1;
    } finally {
      if (db.pool && typeof db.pool.end === "function") {
        await db.pool.end();
      }
    }
  })();
}

module.exports = {
  generatePreview,
  applyStep17Migration,
  verifyStep17Migration,
};
