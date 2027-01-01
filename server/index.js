const express = require("express");
const cors = require("cors");
const compression = require("compression");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });
const db = require("./db");
const { ensureAuditLogsTable, resolveActor, logAudit } = require("./auditLogger");
const {
  getIstDateString,
  isBatchSpecified,
  normalizeStockCategory,
  recordStockMovement,
  resolveNegativeStock,
  deductStock,
  restoreStock,
} = require("./stockService");
const {
  previewOpeningStockImport,
  executeOpeningStockImport,
} = require("./openingStockImportService");

const app = express();
app.set("trust proxy", 1);
app.use(compression());
app.use(cors());
app.use(express.json({ limit: "10mb" }));

const PORT = process.env.PORT || 5000;

const milestone1Migration = require("./migrations/milestone1_batch_identity");
const coreRuntimeSchema = require("./migrations/core_runtime_schema");
const step17Migration = require("./migrations/step17_batch_rename_notifications");
const milestone2Migration = require("./migrations/milestone2_stock_movements");
const milestone3Migration = require("./migrations/milestone3_sales_returns_linking");
const milestone4Migration = require("./migrations/milestone4_return_allocations");
const milestone5Migration = require("./migrations/milestone5_sales_returns_cancellation");

async function ensureChallanNotesTable(client = db) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS challan_notes (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      note TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'Completed')),
      created_by TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

/**
 * Strictly read-only verification of legacy pre-Milestone runtime columns and
 * sales_status_check constraint (owned by `core_runtime_schema.js`).
 * Executes zero ALTER TABLE statements on application startup.
 */
async function verifyCoreRuntimeColumns(client = db) {
  const res = await coreRuntimeSchema.verifyCoreRuntimeSchema(client);
  if (!res?.ok) {
    const detail =
      Array.isArray(res?.failures) && res.failures.length > 0
        ? res.failures.join("; ")
        : "missing required pre-Milestone core columns or sales_status_check constraint";
    const err = new Error(
      `Core runtime schema verification failed (run core_runtime_schema.js --apply first): ${detail}`,
    );
    err.code = "CORE_RUNTIME_SCHEMA_INCOMPLETE";
    err.failures = res?.failures || [detail];
    throw err;
  }
  return res;
}

// Explicit maintenance helper only — never invoked automatically during startup.
async function reconcilePendingChallans() {
  try {
    // Only consider sales with uncancelled P- drafts or active CH- allocations;
    // never alter or delete historical is_cancelled = TRUE records or Confirmed P- challans.
    const candidateSalesRes = await db.query(`
      SELECT DISTINCT sales_id
      FROM challans
      WHERE sales_id IS NOT NULL
        AND is_cancelled = FALSE
        AND status != 'Cancelled'
        AND status != 'Delivered'
        AND challan_no LIKE 'P-%'
    `);

    for (const { sales_id: salesId } of candidateSalesRes.rows) {
      await db.withTransaction(async (client) => {
        const saleRes = await client.query(
          "SELECT * FROM sales WHERE id = $1 FOR UPDATE",
          [salesId],
        );
        if (saleRes.rows.length === 0) return;
        const sale = saleRes.rows[0];
        if (sale.status === "Cancelled") return;

        // Lock active (uncancelled) challans for this sale
        const chRowsRes = await client.query(
          `SELECT * FROM challans
           WHERE sales_id = $1 AND is_cancelled = FALSE AND status != 'Cancelled'
           ORDER BY created_at ASC, id ASC FOR UPDATE`,
          [salesId],
        );
        const activeRows = chRowsRes.rows;

        const draftPendingPRows = activeRows.filter(
          (c) =>
            String(c.challan_no || "").startsWith("P-") &&
            c.status === "Pending",
        );
        if (draftPendingPRows.length === 0) return;

        // Active non-delivered allocations (CH- rows plus Confirmed P- rows)
        const allocatedQty = activeRows
          .filter(
            (c) =>
              c.status !== "Delivered" &&
              (String(c.challan_no || "").startsWith("CH") ||
                (String(c.challan_no || "").startsWith("P-") &&
                  c.status === "Confirmed")),
          )
          .reduce((sum, c) => sum + Number(c.quantity || 0), 0);

        const origOrdered = Number(sale.ordered_qty || 0);
        const cancelledQty = Number(sale.cancelled_qty || 0);
        const deliveredQty = activeRows
          .filter((c) => c.status === "Delivered")
          .reduce((sum, c) => sum + Number(c.quantity || 0), 0);

        const salePending =
          sale.pending_qty !== undefined && sale.pending_qty !== null
            ? Math.max(
                0,
                Math.min(
                  Number(sale.pending_qty || 0),
                  Math.max(0, origOrdered - deliveredQty - cancelledQty),
                ),
              )
            : Math.max(0, origOrdered - deliveredQty - cancelledQty);

        const expectedShortage = Math.max(0, salePending - allocatedQty);

        if (expectedShortage === 0) {
          // Order is fully covered by active CH-/Confirmed/Delivered challans; remove only Pending P- drafts
          const draftIds = draftPendingPRows.map((d) => d.id);
          await client.query(
            `DELETE FROM challans
             WHERE id = ANY($1::uuid[])
               AND status = 'Pending'
               AND is_cancelled = FALSE
               AND challan_no LIKE 'P-%'`,
            [draftIds],
          );
          return;
        }

        // Keep earliest active Pending P- draft synchronized to expectedShortage; remove duplicate Pending drafts only
        const primaryDraft = draftPendingPRows[0];
        if (Number(primaryDraft.quantity || 0) !== expectedShortage) {
          await client.query(
            `UPDATE challans
             SET quantity = $1, updated_at = CURRENT_TIMESTAMP
             WHERE id = $2 AND status = 'Pending' AND is_cancelled = FALSE`,
            [expectedShortage, primaryDraft.id],
          );
        }
        if (draftPendingPRows.length > 1) {
          const extraDraftIds = draftPendingPRows.slice(1).map((d) => d.id);
          await client.query(
            `DELETE FROM challans
             WHERE id = ANY($1::uuid[])
               AND status = 'Pending'
               AND is_cancelled = FALSE
               AND challan_no LIKE 'P-%'`,
            [extraDraftIds],
          );
        }
      });
    }
  } catch (err) {
    console.error("Error in reconcilePendingChallans:", err.message);
  }
}

// Explicit maintenance helper only — never invoked automatically during startup.
async function fixMixedChallanStatuses() {
  try {
    const mixed = await db.query(`
      SELECT DISTINCT c1.challan_no 
      FROM challans c1 
      JOIN challans c2 ON c1.challan_no = c2.challan_no 
      WHERE c1.status = 'Delivered' AND c2.status != 'Delivered' AND c2.is_cancelled = FALSE
    `);
    for (const row of mixed.rows) {
      await db.withTransaction(async (client) => {
        const newChallanNo = await getNextChallanNumber("CH-", client);
        await client.query(
          `
          UPDATE challans
          SET challan_no = $1
          WHERE challan_no = $2 AND status != 'Delivered' AND is_cancelled = FALSE
        `,
          [newChallanNo, row.challan_no],
        );
      });
      console.log(
        `Separated active items from delivered challan ${row.challan_no}`,
      );
    }
  } catch (err) {
    console.error("Mixed challan fix error:", err.message);
  }
}

async function verifyRequiredSchema(client = db, verifiers = {}) {
  const v = {
    milestone1: verifiers.milestone1 || milestone1Migration.verifyMigration,
    step17: verifiers.step17 || step17Migration.verifyStep17Migration,
    milestone2: verifiers.milestone2 || milestone2Migration.verifyMigration,
    milestone3:
      verifiers.milestone3 || milestone3Migration.verifyMilestone3Migration,
    milestone4:
      verifiers.milestone4 || milestone4Migration.verifyMilestone4Migration,
    milestone5:
      verifiers.milestone5 || milestone5Migration.verifyMilestone5Migration,
  };

  const failures = [];
  const warnings = [];

  // 1. Milestone 1
  const m1 = await v.milestone1(client);
  const m1Ok =
    typeof m1?.ok === "boolean"
      ? m1.ok
      : Boolean(m1?.batchRenameHistoryExists) &&
        Number(m1?.orphanBatchProductIds || 0) === 0;
  if (!m1Ok) {
    const detail =
      Array.isArray(m1?.failures) && m1.failures.length > 0
        ? m1.failures.join("; ")
        : "batch_rename_history or batch/product identity schema missing";
    failures.push(`Milestone 1 (milestone1_batch_identity.js): ${detail}`);
  }

  // 2. Step 17
  const step17 = await v.step17(client);
  if (!step17?.ok) {
    const detail =
      Array.isArray(step17?.failures) && step17.failures.length > 0
        ? step17.failures.join("; ")
        : "batch_rename_history notification columns, FKs, or pending index missing";
    failures.push(`Step 17 (step17_batch_rename_notifications.js): ${detail}`);
  }

  // 3. Milestone 2 (never treat deferred uniqueActivePIndex cleanly without explicit warning)
  const m2 = await v.milestone2(client);
  const m2DupCount = Number(m2?.duplicateActivePendingPCount || 0);
  const m2RequiredOk =
    typeof m2?.ok === "boolean"
      ? m2.ok
      : Boolean(m2?.salesCancelledQtyExists) &&
        Boolean(m2?.stockMovementsTableExists) &&
        Boolean(m2?.stockMovementsIndexesExist) &&
        (Boolean(m2?.uniqueActivePIndexExists) || m2DupCount > 0);
  if (!m2RequiredOk) {
    const detail =
      Array.isArray(m2?.failures) && m2.failures.length > 0
        ? m2.failures.join("; ")
        : "stock_movements schema, indexes, or sales.cancelled_qty missing";
    failures.push(`Milestone 2 (milestone2_stock_movements.js): ${detail}`);
  }
  if (Array.isArray(m2?.warnings) && m2.warnings.length > 0) {
    warnings.push(...m2.warnings);
  } else if (m2 && m2.uniqueActivePIndexExists === false) {
    warnings.push(
      `Milestone 2 warning: idx_challans_unique_active_p is absent (duplicateActivePendingPCount=${m2DupCount})`,
    );
  }

  // 4. Milestone 3
  const m3 = await v.milestone3(client);
  const m3Ok =
    typeof m3?.ok === "boolean"
      ? m3.ok
      : Boolean(m3?.allColumnsPresent) && Boolean(m3?.allIndexesPresent);
  if (!m3Ok) {
    const detail =
      Array.isArray(m3?.failures) && m3.failures.length > 0
        ? m3.failures.join("; ")
        : `missing columns/indexes (${(m3?.missingColumns || []).concat(m3?.missingIndexes || []).join(", ")})`;
    failures.push(
      `Milestone 3 (milestone3_sales_returns_linking.js): ${detail}`,
    );
  }

  // 5. Milestone 4
  const m4 = await v.milestone4(client);
  const m4Ok =
    typeof m4?.ok === "boolean"
      ? m4.ok
      : Boolean(m4?.tableExists) &&
        Boolean(m4?.allColumnsPresent) &&
        Boolean(m4?.allIndexesPresent);
  if (!m4Ok) {
    const detail =
      Array.isArray(m4?.failures) && m4.failures.length > 0
        ? m4.failures.join("; ")
        : `sales_return_allocations schema/indexes missing`;
    failures.push(`Milestone 4 (milestone4_return_allocations.js): ${detail}`);
  }

  // 6. Milestone 5
  const m5 = await v.milestone5(client);
  const m5Ok =
    typeof m5?.ok === "boolean"
      ? m5.ok
      : Boolean(m5?.allColumnsPresent) &&
        Boolean(m5?.hasStatusConstraint) &&
        Boolean(m5?.hasActiveIndex);
  if (!m5Ok) {
    const detail =
      Array.isArray(m5?.failures) && m5.failures.length > 0
        ? m5.failures.join("; ")
        : "sales_returns cancellation columns, constraint, or active index missing";
    failures.push(
      `Milestone 5 (milestone5_sales_returns_cancellation.js): ${detail}`,
    );
  }

  if (failures.length > 0) {
    const err = new Error(
      `Database migration readiness check failed. Refusing to start HTTP server until required migrations are applied:\n - ${failures.join("\n - ")}`,
    );
    err.code = "MIGRATION_SCHEMA_INCOMPLETE";
    err.failures = failures;
    err.warnings = warnings;
    throw err;
  }

  return {
    ok: true,
    warnings,
    migrations: {
      milestone1: m1,
      step17,
      milestone2: m2,
      milestone3: m3,
      milestone4: m4,
      milestone5: m5,
    },
  };
}

let _initializedState = null;
let _initializePromise = null;
let _activeHttpServer = null;
let _startServerPromise = null;

async function _executeInitializeServer(options = {}) {
  const dbClient = options.db || db;
  const deps = options.deps || {};

  const connectivityRes = await dbClient.query("SELECT NOW()");
  const connectedAt = connectivityRes?.rows?.[0]?.now || null;

  if (deps.ensureAuditLogsTable) {
    await deps.ensureAuditLogsTable();
  } else {
    await ensureAuditLogsTable();
  }

  if (deps.ensureChallanNotesTable) {
    await deps.ensureChallanNotesTable(dbClient);
  } else {
    await ensureChallanNotesTable(dbClient);
  }

  if (deps.verifyCoreRuntimeColumns) {
    await deps.verifyCoreRuntimeColumns(dbClient);
  } else {
    await verifyCoreRuntimeColumns(dbClient);
  }

  const schemaReadiness = deps.verifyRequiredSchema
    ? await deps.verifyRequiredSchema(dbClient)
    : await verifyRequiredSchema(dbClient, options.verifiers);

  for (const warningMsg of schemaReadiness.warnings || []) {
    console.warn(`[STARTUP WARNING] ${warningMsg}`);
  }

  return {
    ok: true,
    connectedAt,
    warnings: schemaReadiness.warnings || [],
    schemaReadiness,
  };
}

/**
 * Repeatable, concurrency-safe application startup initialization.
 * Ensures DB connectivity, required runtime infrastructure tables/columns,
 * and Milestones 1-5 + Step 17 migration readiness before HTTP listening.
 */
async function initializeServer(options = {}) {
  const useIsolatedRun = Boolean(options.force || options.db || options.deps || options.verifiers);

  if (!useIsolatedRun && _initializedState) {
    return _initializedState;
  }
  if (!useIsolatedRun && _initializePromise) {
    return _initializePromise;
  }

  const runPromise = _executeInitializeServer(options);
  if (useIsolatedRun) {
    return await runPromise;
  }

  _initializePromise = runPromise;
  try {
    const result = await _initializePromise;
    _initializedState = result;
    return result;
  } finally {
    _initializePromise = null;
  }
}

// Helper for UUID generation if needed in JS, but DB handles it
const uid = () => require("crypto").randomUUID();
const deliveryTimestampSql = "CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata'";

// --- Auth Routes ---
app.post("/api/login", async (req, res) => {
  const email = req.body?.email ? String(req.body.email).trim() : "";
  const password = req.body?.password !== undefined && req.body?.password !== null ? String(req.body.password) : "";
  if (!email || !password) {
    return res.status(400).json({ error: "Email and password are required" });
  }
  try {
    const result = await db.query(
      "SELECT * FROM users WHERE LOWER(TRIM(email)) = LOWER($1)",
      [email],
    );
    const user = result.rows[0];
    if (user && user.password === password) {
      await logAudit(req, {
        module: "auth",
        action: "LOGIN",
        entityType: "user",
        entityId: user.id,
        entityName: user.email || user.name,
        summary: `User ${user.email || user.name} logged in`,
        actor: { id: user.id, email: user.email, username: user.name, role: user.role },
      });
      res.json({
        id: user.id,
        name: user.name,
        username: user.name,
        email: user.email,
        role: user.role,
      });
    } else {
      await logAudit(req, {
        module: "auth",
        action: "LOGIN_FAILED",
        entityType: "user",
        entityName: email || null,
        summary: `Failed login attempt for ${email || "unknown"}`,
        actor: { username: email || null },
      });
      res.status(401).json({ error: "Invalid credentials" });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Audit Logs ---
app.get("/api/audit-logs", async (req, res) => {
  try {
    const {
      module,
      action,
      userId,
      search,
      startDate,
      endDate,
      limit = 100,
      offset = 0,
    } = req.query;
    const conditions = [];
    const params = [];
    let idx = 1;

    if (module) {
      conditions.push(`module = $${idx++}`);
      params.push(module);
    }
    if (action) {
      conditions.push(`action = $${idx++}`);
      params.push(action);
    }
    if (userId) {
      conditions.push(`user_id = $${idx++}`);
      params.push(String(userId));
    }
    if (startDate) {
      conditions.push(`created_at >= $${idx++}::date`);
      params.push(startDate);
    }
    if (endDate) {
      conditions.push(`created_at < ($${idx++}::date + INTERVAL '1 day')`);
      params.push(endDate);
    }
    if (search && String(search).trim()) {
      conditions.push(
        `(COALESCE(username, '') ILIKE $${idx} OR COALESCE(entity_name, '') ILIKE $${idx} OR COALESCE(entity_id, '') ILIKE $${idx} OR COALESCE(summary, '') ILIKE $${idx})`,
      );
      params.push(`%${String(search).trim()}%`);
      idx++;
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const parsedLimit = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500);
    const parsedOffset = Math.max(parseInt(offset, 10) || 0, 0);

    params.push(parsedLimit, parsedOffset);
    const result = await db.query(
      `SELECT * FROM audit_logs ${whereClause} ORDER BY created_at DESC, id DESC LIMIT $${idx++} OFFSET $${idx++}`,
      params,
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Challan Notes ---
app.get("/api/challan-notes", async (req, res) => {
  try {
    const { status } = req.query;
    let query = "SELECT * FROM challan_notes";
    const params = [];
    if (status) {
      params.push(status);
      query += " WHERE status = $1";
    }
    query += " ORDER BY created_at DESC";
    const result = await db.query(query, params);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/challan-notes", async (req, res) => {
  const { note, createdBy, status = "Pending" } = req.body;
  if (!note || !note.trim()) {
    return res.status(400).json({ error: "Note content is required" });
  }
  try {
    const result = await db.query(
      `INSERT INTO challan_notes (note, status, created_by, created_at, updated_at)
       VALUES ($1, $2, $3, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
       RETURNING *`,
      [note.trim(), status, createdBy || null],
    );
    await logAudit(req, {
      module: "challan_notes",
      action: "CREATE",
      entityType: "challan_note",
      entityId: result.rows[0].id,
      entityName: note.trim().slice(0, 80),
      summary: `Created challan note`,
      newData: result.rows[0],
    });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.patch("/api/challan-notes/:id", async (req, res) => {
  const { id } = req.params;
  const { status, note } = req.body;
  try {
    const fields = [];
    const values = [];
    let idx = 1;
    if (status !== undefined) {
      fields.push(`status = $${idx++}`);
      values.push(status);
    }
    if (note !== undefined) {
      fields.push(`note = $${idx++}`);
      values.push(note.trim());
    }
    fields.push(`updated_at = CURRENT_TIMESTAMP`);
    values.push(id);

    const query = `UPDATE challan_notes SET ${fields.join(", ")} WHERE id = $${idx} RETURNING *`;
    const result = await db.query(query, values);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Note not found" });
    }
    await logAudit(req, {
      module: "challan_notes",
      action: "UPDATE",
      entityType: "challan_note",
      entityId: result.rows[0].id,
      entityName: result.rows[0].note ? String(result.rows[0].note).slice(0, 80) : null,
      summary: `Updated challan note (${result.rows[0].status})`,
      newData: result.rows[0],
    });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/challan-notes/:id", async (req, res) => {
  const { id } = req.params;
  try {
    const result = await db.query(
      "DELETE FROM challan_notes WHERE id = $1 RETURNING *",
      [id],
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Note not found" });
    }
    await logAudit(req, {
      module: "challan_notes",
      action: "DELETE",
      entityType: "challan_note",
      entityId: id,
      entityName: result.rows[0].note ? String(result.rows[0].note).slice(0, 80) : null,
      summary: `Deleted challan note`,
      oldData: result.rows[0],
    });
    res.json({ success: true, deleted: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Products ---
app.get("/api/products", async (req, res) => {
  try {
    const result = await db.query("SELECT * FROM products");
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/products", async (req, res) => {
  const { name, category, size, barcode } = req.body;
  const cleanName = name ? String(name).trim() : "";
  const cleanCategory = category ? String(category).trim() : "";
  if (!cleanName || !cleanCategory) {
    return res.status(400).json({ error: "Product name and category are required" });
  }
  try {
    const result = await db.query(
      "INSERT INTO products (name, category, size, barcode) VALUES ($1, $2, $3, $4) RETURNING *",
      [cleanName, cleanCategory, size, barcode],
    );
    await logAudit(req, {
      module: "products",
      action: "CREATE",
      entityType: "product",
      entityId: result.rows[0].id,
      entityName: result.rows[0].name,
      summary: `Created product ${result.rows[0].name}`,
      newData: result.rows[0],
    });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Batches ---
app.get("/api/batches/distinct-column-values", async (req, res) => {
  try {
    const { column, search } = req.query;
    const allowed = [
      "product_name",
      "category",
      "batch_number",
      "supplier",
      "description",
    ];
    if (!allowed.includes(column)) {
      return res.status(400).json({ error: "Invalid column" });
    }
    const values = [];
    let query = `SELECT ${column} as value, COUNT(*) as count FROM batches WHERE ${column} IS NOT NULL AND TRIM(${column}) != ''`;
    if (search && search.trim()) {
      values.push(`%${search.trim().toLowerCase()}%`);
      query += ` AND LOWER(${column}) LIKE $1`;
    }
    query += ` GROUP BY ${column} ORDER BY ${column} ASC LIMIT 100`;
    const result = await db.query(query, values);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/batches", async (req, res) => {
  try {
    const {
      page,
      limit = 50,
      search,
      category,
      product,
      batch,
      minSold,
      maxSold,
      soldType,
      minAvailable,
      maxAvailable,
      availableType,
      minStockMaintain,
      maxStockMaintain,
      stockMaintainType,
      minHold,
      maxHold,
      holdType,
      minDisplay,
      maxDisplay,
      displayType,
      minDamage,
      maxDamage,
      damageType,
      description,
      updatedDate,
      stockStatus,
      isCancelled,
      isDeadStock,
      isNil,
      soldStartDate,
      soldEndDate,
    } = req.query;

    const finalSoldStartDate = soldStartDate
      ? String(soldStartDate).trim()
      : null;
    const finalSoldEndDate = soldEndDate
      ? String(soldEndDate).trim()
      : finalSoldStartDate
        ? finalSoldStartDate
        : null;
    const isPeriodFilter = Boolean(finalSoldStartDate && finalSoldEndDate);
    const hasAllocTable = await hasReturnAllocationsTable(db);
    const hasCancelCols = await hasReturnCancellationColumns(db);
    const activeSrFilter = hasCancelCols ? `AND COALESCE(sr.status, 'Active') != 'Cancelled'` : ``;
    const activePlainSrFilter = hasCancelCols ? `AND COALESCE(status, 'Active') != 'Cancelled'` : ``;
    const indepReturnJoin = hasAllocTable
      ? `
      LEFT JOIN (
        SELECT
          sr.batch_id,
          COALESCE(SUM(GREATEST(0, sr.quantity - COALESCE(sra.allocated_qty, 0))), 0)::int AS independent_returned_qty
        FROM sales_returns sr
        LEFT JOIN (
          SELECT sales_return_id, COALESCE(SUM(allocated_qty), 0)::int AS allocated_qty
          FROM sales_return_allocations
          GROUP BY sales_return_id
        ) sra ON sra.sales_return_id = sr.id
        WHERE sr.return_type = 'independent' AND sr.batch_id IS NOT NULL ${activeSrFilter}
        GROUP BY sr.batch_id
      ) ir ON ir.batch_id = batches.id
    `
      : `
      LEFT JOIN (
        SELECT
          batch_id,
          COALESCE(SUM(quantity), 0)::int AS independent_returned_qty
        FROM sales_returns
        WHERE return_type = 'independent' AND batch_id IS NOT NULL ${activePlainSrFilter}
        GROUP BY batch_id
      ) ir ON ir.batch_id = batches.id
    `;

    if (!page) {
      const nonPageConditions = [];
      const nonPageValues = [];
      if (category && category !== "all") {
        nonPageValues.push(category);
        nonPageConditions.push(
          `LOWER(batches.category) = LOWER($${nonPageValues.length})`,
        );
      }
      if (
        stockStatus === "not_in_next_folder" ||
        isNil === "true" ||
        isNil === true
      ) {
        nonPageConditions.push(`batches.is_nil = TRUE`);
      } else if (
        stockStatus === "dead_stock" ||
        isCancelled === "true" ||
        isCancelled === true
      ) {
        nonPageConditions.push(`batches.is_cancelled = TRUE`);
      } else if (
        stockStatus === "nil" ||
        isDeadStock === "true" ||
        isDeadStock === true
      ) {
        nonPageConditions.push(`batches.is_dead_stock = TRUE`);
      } else if (stockStatus === "regular") {
        nonPageConditions.push(
          `COALESCE(batches.is_cancelled, FALSE) = FALSE AND COALESCE(batches.is_dead_stock, FALSE) = FALSE AND COALESCE(batches.is_nil, FALSE) = FALSE`,
        );
      } else if (stockStatus === "active") {
        nonPageConditions.push(
          `(batches.status IS NULL OR LOWER(batches.status) = 'active')`,
        );
      } else if (stockStatus === "inactive") {
        nonPageConditions.push(`LOWER(batches.status) = 'inactive'`);
      }
      if (isPeriodFilter) {
        nonPageValues.push(finalSoldStartDate, finalSoldEndDate);
        const sStartIdx = nonPageValues.length - 1;
        const sEndIdx = nonPageValues.length;
        const whereStr =
          nonPageConditions.length > 0
            ? `WHERE ${nonPageConditions.join(" AND ")}`
            : "";
        const result = await db.query(
          `SELECT batches.*, COALESCE(ps.period_sold_qty, 0) as period_sold_qty, ps.period_sales_count, ps.period_sales_details
           FROM batches
           INNER JOIN (
             SELECT 
               LOWER(TRIM(s.product)) as s_product,
               LOWER(TRIM(COALESCE(s.batch_no, '0'))) as s_batch,
               SUM(s.ordered_qty) as period_sold_qty,
               COUNT(s.id) as period_sales_count,
               JSON_AGG(
                 JSON_BUILD_OBJECT(
                   'orderNo', s.order_no,
                   'customer', s.customer,
                   'clientPhone', s.client_phone,
                   'orderedQty', s.ordered_qty,
                   'deliveredQty', s.delivered_qty,
                   'pendingQty', s.pending_qty,
                   'orderDate', s.order_date,
                   'estimatedDeliveryDate', s.estimated_delivery_date,
                   'status', s.status,
                   'rate', s.rate,
                   'totalPrice', s.total_price,
                   'remarks', s.remarks
                 ) ORDER BY s.order_date DESC
               ) as period_sales_details
             FROM sales s
             WHERE s.status != 'Cancelled'
               AND (
                 (s.order_date >= $${sStartIdx} AND s.order_date <= $${sEndIdx})
                 OR (s.estimated_delivery_date IS NOT NULL AND s.estimated_delivery_date >= $${sStartIdx} AND s.estimated_delivery_date <= $${sEndIdx})
               )
             GROUP BY LOWER(TRIM(s.product)), LOWER(TRIM(COALESCE(s.batch_no, '0')))
           ) ps ON LOWER(TRIM(batches.product_name)) = ps.s_product 
               AND LOWER(TRIM(COALESCE(batches.batch_number, '0'))) = ps.s_batch
           ${whereStr}
           ORDER BY ps.period_sold_qty DESC, LOWER(batches.product_name) ASC, batches.date DESC, batches.id DESC`,
          nonPageValues,
        );
        return res.json(result.rows);
      }
      const whereStr =
        nonPageConditions.length > 0
          ? `WHERE ${nonPageConditions.join(" AND ")}`
          : "";
      const result = await db.query(
        `SELECT batches.*, COALESCE(ir.independent_returned_qty, 0)::int as independent_returned_qty FROM batches ${indepReturnJoin} ${whereStr} ORDER BY batches.date DESC, batches.id DESC`,
        nonPageValues,
      );
      return res.json(result.rows);
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, parseInt(limit, 10) || 50);
    const offset = (pageNum - 1) * limitNum;

    const conditions = [];
    const values = [];

    let joinClause = indepReturnJoin;
    let selectFields =
      "batches.*, COALESCE(ir.independent_returned_qty, 0)::int as independent_returned_qty";
    if (isPeriodFilter) {
      values.push(finalSoldStartDate);
      const sStartIdx = values.length;
      values.push(finalSoldEndDate);
      const sEndIdx = values.length;

      joinClause = `
        INNER JOIN (
          SELECT 
            LOWER(TRIM(s.product)) as s_product,
            LOWER(TRIM(COALESCE(s.batch_no, '0'))) as s_batch,
            SUM(s.ordered_qty) as period_sold_qty,
            COUNT(s.id) as period_sales_count,
            JSON_AGG(
              JSON_BUILD_OBJECT(
                'orderNo', s.order_no,
                'customer', s.customer,
                'clientPhone', s.client_phone,
                'orderedQty', s.ordered_qty,
                'deliveredQty', s.delivered_qty,
                'pendingQty', s.pending_qty,
                'orderDate', s.order_date,
                'estimatedDeliveryDate', s.estimated_delivery_date,
                'status', s.status,
                'rate', s.rate,
                'totalPrice', s.total_price,
                'remarks', s.remarks
              ) ORDER BY s.order_date DESC
            ) as period_sales_details
          FROM sales s
          WHERE s.status != 'Cancelled'
            AND (
              (s.order_date >= $${sStartIdx} AND s.order_date <= $${sEndIdx})
              OR (s.estimated_delivery_date IS NOT NULL AND s.estimated_delivery_date >= $${sStartIdx} AND s.estimated_delivery_date <= $${sEndIdx})
            )
          GROUP BY LOWER(TRIM(s.product)), LOWER(TRIM(COALESCE(s.batch_no, '0')))
        ) ps ON LOWER(TRIM(batches.product_name)) = ps.s_product 
            AND LOWER(TRIM(COALESCE(batches.batch_number, '0'))) = ps.s_batch
        ${indepReturnJoin}
      `;
      selectFields =
        "batches.*, COALESCE(ir.independent_returned_qty, 0)::int as independent_returned_qty, COALESCE(ps.period_sold_qty, 0) as period_sold_qty, ps.period_sales_count, ps.period_sales_details";
    }

    // Global category filter
    if (category && category !== "all") {
      values.push(category);
      conditions.push(`LOWER(category) = LOWER($${values.length})`);
    }

    // Global search filter
    if (search && search.trim()) {
      const tokens = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
      tokens.forEach((token) => {
        values.push(`%${token}%`);
        const idx = values.length;
        conditions.push(
          `(LOWER(COALESCE(product_name, '')) LIKE $${idx} OR LOWER(COALESCE(product_code, '')) LIKE $${idx} OR LOWER(COALESCE(batch_number, '')) LIKE $${idx} OR LOWER(COALESCE(category, '')) LIKE $${idx} OR LOWER(COALESCE(supplier, '')) LIKE $${idx} OR LOWER(COALESCE(description, '')) LIKE $${idx})`,
        );
      });
    }

    // Column Filters
    // 1. Product Name filter
    if (product && product.trim()) {
      values.push(`%${product.trim().toLowerCase()}%`);
      conditions.push(
        `LOWER(COALESCE(product_name, '')) LIKE $${values.length}`,
      );
    }

    // 2. Batch Number filter
    if (batch && batch.trim()) {
      values.push(`%${batch.trim().toLowerCase()}%`);
      conditions.push(
        `LOWER(COALESCE(batch_number, '')) LIKE $${values.length}`,
      );
    }

    // 3. Sold quantity filter
    const soldFormula = isPeriodFilter
      ? "COALESCE(ps.period_sold_qty, 0)"
      : "GREATEST(0, batches.quantity + COALESCE(ir.independent_returned_qty, 0) - batches.available_qty - COALESCE(batches.display_qty, 0) - COALESCE(batches.damage_qty, 0) - COALESCE(batches.hold_qty, 0))";
    if (soldType === ">0") {
      conditions.push(`${soldFormula} > 0`);
    } else if (soldType === "=0") {
      conditions.push(`${soldFormula} = 0`);
    } else if (soldType === "<0") {
      conditions.push(`${soldFormula} < 0`);
    } else {
      if (minSold !== undefined && minSold !== "") {
        values.push(Number(minSold) || 0);
        conditions.push(`${soldFormula} >= $${values.length}`);
      }
      if (maxSold !== undefined && maxSold !== "") {
        values.push(Number(maxSold) || 0);
        conditions.push(`${soldFormula} <= $${values.length}`);
      }
    }

    // 4. Available quantity filter
    if (availableType === ">0") {
      conditions.push(`available_qty > 0`);
    } else if (availableType === "=0") {
      conditions.push(`available_qty = 0`);
    } else if (availableType === "<0") {
      conditions.push(`available_qty < 0`);
    } else {
      if (minAvailable !== undefined && minAvailable !== "") {
        values.push(Number(minAvailable) || 0);
        conditions.push(`available_qty >= $${values.length}`);
      }
      if (maxAvailable !== undefined && maxAvailable !== "") {
        values.push(Number(maxAvailable) || 0);
        conditions.push(`available_qty <= $${values.length}`);
      }
    }

    // 5. Stock Maintain filter
    if (stockMaintainType === ">0") {
      conditions.push(`COALESCE(stock_maintain, 0) > 0`);
    } else if (stockMaintainType === "=0") {
      conditions.push(`COALESCE(stock_maintain, 0) = 0`);
    } else if (stockMaintainType === "<0") {
      conditions.push(`COALESCE(stock_maintain, 0) < 0`);
    } else {
      if (minStockMaintain !== undefined && minStockMaintain !== "") {
        values.push(Number(minStockMaintain) || 0);
        conditions.push(`COALESCE(stock_maintain, 0) >= $${values.length}`);
      }
      if (maxStockMaintain !== undefined && maxStockMaintain !== "") {
        values.push(Number(maxStockMaintain) || 0);
        conditions.push(`COALESCE(stock_maintain, 0) <= $${values.length}`);
      }
    }

    // 6. Hold quantity filter
    if (holdType === ">0") {
      conditions.push(`COALESCE(hold_qty, 0) > 0`);
    } else if (holdType === "=0") {
      conditions.push(`COALESCE(hold_qty, 0) = 0`);
    } else if (holdType === "<0") {
      conditions.push(`COALESCE(hold_qty, 0) < 0`);
    } else {
      if (minHold !== undefined && minHold !== "") {
        values.push(Number(minHold) || 0);
        conditions.push(`COALESCE(hold_qty, 0) >= $${values.length}`);
      }
      if (maxHold !== undefined && maxHold !== "") {
        values.push(Number(maxHold) || 0);
        conditions.push(`COALESCE(hold_qty, 0) <= $${values.length}`);
      }
    }

    // 7. Display quantity filter
    if (displayType === ">0") {
      conditions.push(`COALESCE(display_qty, 0) > 0`);
    } else if (displayType === "=0") {
      conditions.push(`COALESCE(display_qty, 0) = 0`);
    } else if (displayType === "<0") {
      conditions.push(`COALESCE(display_qty, 0) < 0`);
    } else {
      if (minDisplay !== undefined && minDisplay !== "") {
        values.push(Number(minDisplay) || 0);
        conditions.push(`COALESCE(display_qty, 0) >= $${values.length}`);
      }
      if (maxDisplay !== undefined && maxDisplay !== "") {
        values.push(Number(maxDisplay) || 0);
        conditions.push(`COALESCE(display_qty, 0) <= $${values.length}`);
      }
    }

    // 8. Damage quantity filter
    if (damageType === ">0") {
      conditions.push(`COALESCE(damage_qty, 0) > 0`);
    } else if (damageType === "=0") {
      conditions.push(`COALESCE(damage_qty, 0) = 0`);
    } else if (damageType === "<0") {
      conditions.push(`COALESCE(damage_qty, 0) < 0`);
    } else {
      if (minDamage !== undefined && minDamage !== "") {
        values.push(Number(minDamage) || 0);
        conditions.push(`COALESCE(damage_qty, 0) >= $${values.length}`);
      }
      if (maxDamage !== undefined && maxDamage !== "") {
        values.push(Number(maxDamage) || 0);
        conditions.push(`COALESCE(damage_qty, 0) <= $${values.length}`);
      }
    }

    // 9. Description filter
    if (description && description.trim()) {
      values.push(`%${description.trim().toLowerCase()}%`);
      conditions.push(
        `LOWER(COALESCE(description, '')) LIKE $${values.length}`,
      );
    }

    // 10. Updated Date filter
    if (updatedDate && updatedDate.trim()) {
      values.push(`%${updatedDate.trim().toLowerCase()}%`);
      const idx = values.length;
      conditions.push(
        `(TO_CHAR(date, 'YYYY-MM-DD') LIKE $${idx} OR TO_CHAR(date, 'DD Mon YYYY') ILIKE $${idx} OR TO_CHAR(date, 'DD-MM-YYYY') LIKE $${idx})`,
      );
    }

    // 11. Status flags (Not in Next Folder, Dead Stock, Nil, Regular, Active, Inactive)
    // In database schema & UI:
    // - is_nil = Not in next folder (Blue)
    // - is_cancelled = Dead Stock (Red)
    // - is_dead_stock = Nil Stock (Slate/Gray)
    if (
      stockStatus === "not_in_next_folder" ||
      isNil === "true" ||
      isNil === true
    ) {
      conditions.push(`batches.is_nil = TRUE`);
    } else if (
      stockStatus === "dead_stock" ||
      isCancelled === "true" ||
      isCancelled === true
    ) {
      conditions.push(`batches.is_cancelled = TRUE`);
    } else if (
      stockStatus === "nil" ||
      isDeadStock === "true" ||
      isDeadStock === true
    ) {
      conditions.push(`batches.is_dead_stock = TRUE`);
    } else if (stockStatus === "regular") {
      conditions.push(
        `COALESCE(batches.is_cancelled, FALSE) = FALSE AND COALESCE(batches.is_dead_stock, FALSE) = FALSE AND COALESCE(batches.is_nil, FALSE) = FALSE`,
      );
    } else if (stockStatus === "active") {
      conditions.push(
        `(batches.status IS NULL OR LOWER(batches.status) = 'active')`,
      );
    } else if (stockStatus === "inactive") {
      conditions.push(`LOWER(batches.status) = 'inactive'`);
    }

    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    let stats = {
      totalSales: 0,
      availableStock: 0,
      totalHold: 0,
      totalDisplay: 0,
      totalDamage: 0,
    };

    if (isPeriodFilter) {
      const statsQuery = await db.query(
        `SELECT 
          COALESCE(SUM(ps.period_sold_qty), 0) as total_sales,
          COALESCE(SUM(batches.available_qty), 0) as available_stock,
          COALESCE(SUM(batches.hold_qty), 0) as total_hold,
          COALESCE(SUM(batches.display_qty), 0) as total_display,
          COALESCE(SUM(batches.damage_qty), 0) as total_damage
        FROM batches
        ${joinClause}
        ${whereClause}`,
        values,
      );
      const statsRow = statsQuery.rows[0] || {};
      stats = {
        totalSales: Number(statsRow.total_sales || 0),
        availableStock: Number(statsRow.available_stock || 0),
        totalHold: Number(statsRow.total_hold || 0),
        totalDisplay: Number(statsRow.total_display || 0),
        totalDamage: Number(statsRow.total_damage || 0),
      };
    } else {
      const overallStatsQuery = await db.query(
        `
        SELECT 
          COALESCE(SUM(GREATEST(0, batches.quantity + COALESCE(ir.independent_returned_qty, 0) - batches.available_qty - COALESCE(batches.display_qty, 0) - COALESCE(batches.damage_qty, 0) - COALESCE(batches.hold_qty, 0))), 0) as total_sales,
          COALESCE(SUM(batches.available_qty), 0) as available_stock,
          COALESCE(SUM(batches.hold_qty), 0) as total_hold,
          COALESCE(SUM(batches.display_qty), 0) as total_display,
          COALESCE(SUM(batches.damage_qty), 0) as total_damage
        FROM batches
        ${joinClause}
        ${whereClause}
      `,
        values,
      );
      const statsRow = overallStatsQuery.rows[0] || {};
      stats = {
        totalSales: Number(statsRow.total_sales || 0),
        availableStock: Number(statsRow.available_stock || 0),
        totalHold: Number(statsRow.total_hold || 0),
        totalDisplay: Number(statsRow.total_display || 0),
        totalDamage: Number(statsRow.total_damage || 0),
      };
    }

    const countResult = await db.query(
      `SELECT COUNT(*) as total FROM batches ${joinClause} ${whereClause}`,
      values,
    );
    const total = parseInt(countResult.rows[0].total, 10) || 0;
    const totalPages = Math.ceil(total / limitNum) || 1;

    let orderByClause = isPeriodFilter
      ? "ORDER BY ps.period_sold_qty DESC, LOWER(batches.product_name) ASC, LOWER(batches.batch_number) ASC, batches.date DESC, batches.id DESC"
      : "ORDER BY LOWER(batches.product_name) ASC, LOWER(batches.batch_number) ASC, batches.date DESC, batches.id DESC";
    const dataValues = [...values];

    const searchTarget =
      (search && search.trim()) || (product && product.trim());

    if (searchTarget) {
      const sLower = searchTarget.trim().toLowerCase();
      const sCompact = sLower.replace(/\s+/g, "");
      const sTokens = sLower.split(/\s+/).filter(Boolean);

      dataValues.push(sLower);
      const exactIdx = dataValues.length;

      dataValues.push(sCompact);
      const compactIdx = dataValues.length;

      dataValues.push(`${sLower}%`);
      const prefixIdx = dataValues.length;

      dataValues.push(`${sCompact}%`);
      const compactPrefixIdx = dataValues.length;

      dataValues.push(`%${sLower}%`);
      const containsIdx = dataValues.length;

      dataValues.push(`%${sCompact}%`);
      const compactContainsIdx = dataValues.length;

      // Token conditions for product_name
      const tokenConditions = sTokens.map((tok) => {
        dataValues.push(`%${tok}%`);
        return `LOWER(COALESCE(product_name, '')) LIKE $${dataValues.length}`;
      });
      const tokensInProdCondition =
        tokenConditions.length > 0 ? tokenConditions.join(" AND ") : "FALSE";

      orderByClause = `ORDER BY 
        CASE 
          WHEN LOWER(TRIM(COALESCE(product_name, ''))) = $${exactIdx} OR REPLACE(LOWER(COALESCE(product_name, '')), ' ', '') = $${compactIdx} THEN 1
          WHEN LOWER(COALESCE(product_name, '')) LIKE $${prefixIdx} OR REPLACE(LOWER(COALESCE(product_name, '')), ' ', '') LIKE $${compactPrefixIdx} THEN 2
          WHEN LOWER(COALESCE(product_name, '')) LIKE $${containsIdx} OR REPLACE(LOWER(COALESCE(product_name, '')), ' ', '') LIKE $${compactContainsIdx} THEN 3
          WHEN ${tokensInProdCondition} THEN 4
          WHEN LOWER(TRIM(COALESCE(batch_number, ''))) = $${exactIdx} OR LOWER(TRIM(COALESCE(product_code, ''))) = $${exactIdx} THEN 5
          WHEN LOWER(COALESCE(batch_number, '')) LIKE $${prefixIdx} OR LOWER(COALESCE(product_code, '')) LIKE $${prefixIdx} THEN 6
          ELSE 7
        END ASC, LOWER(product_name) ASC, LOWER(batch_number) ASC, date DESC, id DESC`;
    }

    dataValues.push(limitNum);
    const limitIdx = dataValues.length;

    dataValues.push(offset);
    const offsetIdx = dataValues.length;

    const dataResult = await db.query(
      `SELECT ${selectFields} FROM batches ${joinClause} ${whereClause} ${orderByClause} LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
      dataValues,
    );

    res.json({
      data: dataResult.rows,
      total,
      page: pageNum,
      limit: limitNum,
      totalPages,
      stats,
    });
  } catch (err) {
    console.error("GET /api/batches error:", err);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/opening-stock/preview", async (req, res) => {
  try {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const preview = await previewOpeningStockImport(db, rows);
    res.json(preview);
  } catch (err) {
    console.error("POST /api/opening-stock/preview error:", err);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.post("/api/opening-stock/import", async (req, res) => {
  try {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const actor = resolveActor(req);
    const result = await executeOpeningStockImport(db, rows, actor);

    await logAudit(req, {
      module: "stock",
      action: "IMPORT",
      entityType: "opening_stock_import",
      entityName: "Opening Stock Excel Import",
      summary: `Imported opening stock for ${result.totalProducts} product(s), ${result.totalBatches} batch(es) (Total Qty: ${result.totals.totalQty})`,
      newData: {
        totalProducts: result.totalProducts,
        totalBatches: result.totalBatches,
        totals: result.totals,
        totalsByCategory: result.totalsByCategory,
      },
    });

    res.json(result);
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("POST /api/opening-stock/import error:", err);
    }
    res.status(err.statusCode || 500).json({
      error: err.message,
      validationErrors: err.validationErrors || [],
      conflicts: err.conflicts || [],
    });
  }
});

app.post("/api/batches", async (req, res) => {
  const {
    product_id,
    product_code,
    product_name,
    category,
    batch_number,
    supplier,
    quantity,
    rate,
    date,
    available_qty,
    damage_qty,
    display_qty,
    stock_maintain,
    nil_qty,
    description,
    status,
  } = req.body;
  const displayQty =
    display_qty !== undefined
      ? display_qty
      : nil_qty !== undefined
        ? nil_qty
        : 0;
  const stockMaintain =
    stock_maintain !== undefined ? Number(stock_maintain) || 0 : 0;
  const batchStatus =
    status && String(status).trim() ? String(status).trim() : "Active";
  const normalizedBatchNumber =
    batch_number && String(batch_number).trim()
      ? String(batch_number).trim()
      : "0";
  const cleanProductName = product_name ? String(product_name).trim() : "";
  const cleanCategory = category ? String(category).trim() : "";
  if (!cleanProductName || !cleanCategory) {
    return res.status(400).json({ error: "Product name and category are required" });
  }
  try {
    const createdBatch = await db.withTransaction(async (client) => {
      let resolvedProductId =
        product_id && isValidUuid(product_id) ? product_id : null;
      if (!resolvedProductId && product_name && product_name.trim()) {
        resolvedProductId = await resolveProductId(
          product_name.trim(),
          category || "",
          batchStatus,
          client,
          true,
        );
      }

      const result = await client.query(
        `INSERT INTO batches 
        (product_id, product_code, product_name, category, batch_number, supplier, quantity, rate, date, available_qty, damage_qty, display_qty, stock_maintain, description, status) 
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *`,
        [
          resolvedProductId,
          product_code,
          product_name,
          category,
          normalizedBatchNumber,
          supplier,
          quantity,
          rate,
          date,
          available_qty,
          damage_qty,
          displayQty,
          stockMaintain,
          description,
          batchStatus,
        ],
      );
      const created = result.rows[0];
      const actor = resolveActor(req);
      const initBuckets = [
        { cat: "Available", qty: Number(created.available_qty || 0) },
        { cat: "Display", qty: Number(created.display_qty || 0) },
        { cat: "Damage", qty: Number(created.damage_qty || 0) },
      ];
      for (const bucket of initBuckets) {
        if (bucket.qty > 0) {
          await recordStockMovement(client, {
            movementType: "IN",
            sourceType: "batch_initial",
            sourceId: created.id,
            idempotencyKey: `batch_initial:${created.id}:${bucket.cat}`,
            productId: created.product_id || null,
            batchId: created.id,
            stockCategory: bucket.cat,
            quantity: bucket.qty,
            balanceBefore: 0,
            balanceAfter: bucket.qty,
            effectiveDate: created.date || null,
            notes: `Initial batch ${created.batch_number || "0"}`,
            actor,
          });
        }
      }
      return created;
    });

    await logAudit(req, {
      module: "stock",
      action: "CREATE",
      entityType: "batch",
      entityId: createdBatch.id,
      entityName: `${createdBatch.product_name || ""} (Batch: ${createdBatch.batch_number || "0"})`.trim(),
      summary: `Created stock batch for ${createdBatch.product_name} (Batch: ${createdBatch.batch_number || "0"}, Qty: ${createdBatch.available_qty})`,
      newData: createdBatch,
    });

    res.json(createdBatch);
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("PUT /api/orders/group error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.put("/api/batches/:id", async (req, res) => {
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(404).json({ error: "Batch not found" });
  }
  const fields = { ...req.body };
  if (fields.nil_qty !== undefined) {
    fields.display_qty = fields.nil_qty;
    delete fields.nil_qty;
  }
  // Never allow changing the permanent batch UUID or overwriting creation date implicitly
  delete fields.id;

  const ALLOWED_BATCH_FIELDS = new Set([
    "product_id",
    "product_code",
    "product_name",
    "category",
    "batch_number",
    "supplier",
    "quantity",
    "rate",
    "date",
    "available_qty",
    "damage_qty",
    "display_qty",
    "hold_qty",
    "stock_maintain",
    "is_nil",
    "is_cancelled",
    "is_dead_stock",
    "description",
    "status",
  ]);
  for (const key of Object.keys(fields)) {
    if (!ALLOWED_BATCH_FIELDS.has(key)) {
      delete fields[key];
    }
  }

  try {
    const actor = resolveActor(req);
    const txOutcome = await db.withTransaction(async (client) => {
      const existingRes = await client.query(
        "SELECT * FROM batches WHERE id = $1 FOR UPDATE",
        [id],
      );
      if (existingRes.rows.length === 0) {
        return { notFound: true };
      }
      const oldBatch = existingRes.rows[0];

      // Preserve original creation date unless explicitly changed to a valid non-empty date
      if (fields.date === undefined || fields.date === null || fields.date === "") {
        delete fields.date;
      }

      const oldBatchNumber =
        oldBatch.batch_number && String(oldBatch.batch_number).trim()
          ? String(oldBatch.batch_number).trim()
          : "0";
      let isRenamed = false;
      let newBatchNumber = oldBatchNumber;

      if (fields.batch_number !== undefined) {
        newBatchNumber =
          fields.batch_number && String(fields.batch_number).trim()
            ? String(fields.batch_number).trim()
            : "0";
        fields.batch_number = newBatchNumber;
        isRenamed = newBatchNumber.toLowerCase() !== oldBatchNumber.toLowerCase();

        if (isRenamed) {
          const targetProductId =
            fields.product_id || oldBatch.product_id || null;
          const targetProductName =
            fields.product_name || oldBatch.product_name || "";

          const conflictRes = await client.query(
            `SELECT id, batch_number
             FROM batches
             WHERE id != $1
               AND (
                 ($2::uuid IS NOT NULL AND product_id = $2::uuid)
                 OR ($2::uuid IS NULL AND LOWER(TRIM(product_name)) = LOWER(TRIM($3)))
               )
               AND LOWER(TRIM(COALESCE(NULLIF(batch_number, ''), '0'))) = LOWER(TRIM($4))`,
            [id, targetProductId, targetProductName, newBatchNumber],
          );
          if (conflictRes.rows.length > 0) {
            const err = new Error(
              `Batch "${newBatchNumber}" already exists for product "${targetProductName}". Merging batches during rename is not allowed.`,
            );
            err.statusCode = 409;
            throw err;
          }
        }
      }

      // If this is a simple batch-number rename (quantities match oldBatch or weren't changed),
      // do not overwrite stock quantities or date.
      const qtyKeys = ["quantity", "available_qty", "damage_qty", "display_qty", "hold_qty"];
      const stockChanged = qtyKeys.some(
        (k) => fields[k] !== undefined && Number(fields[k]) !== Number(oldBatch[k] || 0),
      );
      if (isRenamed && !stockChanged) {
        for (const k of qtyKeys) {
          delete fields[k];
        }
      } else {
        // Keep batches.quantity synchronized when manual non-hold buckets are adjusted via API without sending quantity,
        // matching StockList/StockEntry and allowing ledgerService Branch 3 to subtract net manual_adjustment accurately.
        const nonHoldCols = ["available_qty", "display_qty", "damage_qty"];
        const nonHoldDelta = nonHoldCols.reduce(
          (sum, col) =>
            fields[col] !== undefined
              ? sum + (Number(fields[col] || 0) - Number(oldBatch[col] || 0))
              : sum,
          0,
        );
        if (fields.quantity === undefined && nonHoldDelta !== 0) {
          fields.quantity = Number(oldBatch.quantity || 0) + nonHoldDelta;
        }
      }

      if (Object.keys(fields).length === 0) {
        return { oldBatch, updatedBatch: oldBatch, isRenamed: false, stockChanged: false };
      }

      const setClause = Object.keys(fields)
        .map((key, i) => `"${key}" = $${i + 1}`)
        .join(", ");
      const values = Object.values(fields);
      const result = await client.query(
        `UPDATE batches SET ${setClause} WHERE id = $${values.length + 1} RETURNING *`,
        [...values, id],
      );
      const updatedBatch = result.rows[0];

      if (stockChanged) {
        const manualBuckets = [
          { col: "available_qty", cat: "Available" },
          { col: "display_qty", cat: "Display" },
          { col: "damage_qty", cat: "Damage" },
          { col: "hold_qty", cat: "Hold" },
        ];
        for (const { col, cat } of manualBuckets) {
          const beforeVal = Number(oldBatch[col] || 0);
          const afterVal = Number(updatedBatch[col] || 0);
          const delta = afterVal - beforeVal;
          if (delta !== 0) {
            await recordStockMovement(client, {
              movementType: delta > 0 ? "IN" : "OUT",
              sourceType: "manual_adjustment",
              sourceId: updatedBatch.id,
              productId: updatedBatch.product_id || null,
              batchId: updatedBatch.id,
              stockCategory: cat,
              quantity: Math.abs(delta),
              balanceBefore: beforeVal,
              balanceAfter: afterVal,
              notes: `Manual batch adjustment on ${updatedBatch.batch_number || "0"}`,
              actor,
            });
          }
        }
      }

      if (isRenamed) {
        const notifyProductId =
          updatedBatch.product_id ||
          (await resolveProductId(
            updatedBatch.product_name,
            updatedBatch.category || "",
            updatedBatch.status || "Active",
            client,
            false,
          ));
        await client.query(
          `INSERT INTO batch_rename_history (batch_id, product_id, old_batch_number, new_batch_number, changed_by, is_consumed)
           VALUES ($1, $2, $3, $4, $5, FALSE)`,
          [
            id,
            notifyProductId,
            oldBatchNumber,
            newBatchNumber,
            actor.username || actor.userId || "system",
          ],
        );
      }

      if (fields.status) {
        const targetProductId = updatedBatch?.product_id || null;
        const targetProductName = updatedBatch?.product_name || "";

        // Keep products.status Active while at least one batch remains active;
        // only mark the product Inactive when all of its batches are Inactive.
        const activeBatchRes = await client.query(
          `SELECT EXISTS (
             SELECT 1
             FROM batches
             WHERE (
               ($1::uuid IS NOT NULL AND product_id = $1::uuid)
               OR ($1::uuid IS NULL AND LOWER(TRIM(product_name)) = LOWER(TRIM($2)))
             )
               AND (status IS NULL OR LOWER(status) != 'inactive')
           ) AS has_active`,
          [targetProductId, targetProductName],
        );
        const derivedProductStatus = activeBatchRes.rows[0]?.has_active
          ? "Active"
          : "Inactive";

        if (targetProductId) {
          await client.query("UPDATE products SET status = $1 WHERE id = $2", [
            derivedProductStatus,
            targetProductId,
          ]);
        } else if (targetProductName) {
          await client.query(
            "UPDATE products SET status = $1 WHERE LOWER(TRIM(name)) = LOWER(TRIM($2))",
            [derivedProductStatus, targetProductName],
          );
        }
      }

      return {
        oldBatch,
        updatedBatch,
        isRenamed,
        oldBatchNumber,
        newBatchNumber,
        stockChanged,
      };
    });

    if (txOutcome.notFound) {
      return res.status(404).json({ error: "Batch not found" });
    }

    const { oldBatch, updatedBatch, isRenamed, oldBatchNumber, newBatchNumber, stockChanged } = txOutcome;

    if (isRenamed) {
      await logAudit(req, {
        module: "stock",
        action: "RENAME",
        entityType: "batch",
        entityId: updatedBatch.id,
        entityName: `${updatedBatch.product_name || ""} (Batch: ${newBatchNumber})`.trim(),
        summary: `Renamed batch for ${updatedBatch.product_name} from "${oldBatchNumber}" to "${newBatchNumber}" (Batch UUID: ${updatedBatch.id})`,
        oldData: { id: oldBatch.id, batch_number: oldBatchNumber },
        newData: { id: updatedBatch.id, batch_number: newBatchNumber },
      });
    }

    if (!isRenamed || stockChanged) {
      await logAudit(req, {
        module: "stock",
        action: "UPDATE",
        entityType: "batch",
        entityId: updatedBatch.id,
        entityName: `${updatedBatch.product_name || ""} (Batch: ${updatedBatch.batch_number || "0"})`.trim(),
        summary: stockChanged
          ? `Manual stock correction on ${updatedBatch.product_name} (Batch: ${updatedBatch.batch_number || "0"}, Avail: ${oldBatch.available_qty} -> ${updatedBatch.available_qty})`
          : `Updated stock batch ${updatedBatch.product_name} (Batch: ${updatedBatch.batch_number || "0"})`,
        oldData: oldBatch,
        newData: updatedBatch,
      });
    }

    res.json(updatedBatch);
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("PUT /api/orders/group error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.delete("/api/batches/:id", async (req, res) => {
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(404).json({ error: "Batch not found" });
  }
  try {
    const mvCheck = await db.query(
      "SELECT 1 FROM stock_movements WHERE batch_id = $1 LIMIT 1",
      [id],
    );
    if (mvCheck.rows.length > 0) {
      return res.status(409).json({
        error:
          "Cannot delete batch because historical stock movements exist for this batch.",
      });
    }
    const deletedRes = await db.query(
      "DELETE FROM batches WHERE id = $1 RETURNING *",
      [id],
    );
    if (deletedRes.rows[0]) {
      const b = deletedRes.rows[0];
      await logAudit(req, {
        module: "stock",
        action: "DELETE",
        entityType: "batch",
        entityId: id,
        entityName: `${b.product_name || ""} (Batch: ${b.batch_number || "0"})`.trim(),
        summary: `Deleted stock batch ${b.product_name} (Batch: ${b.batch_number || "0"})`,
        oldData: b,
      });
    }
    res.json({ success: true });
  } catch (err) {
    if (err.code === "23503") {
      return res.status(409).json({
        error:
          "Cannot delete batch because related transactions or historical stock movements reference it.",
      });
    }
    res.status(500).json({ error: err.message });
  }
});

// --- Purchases ---
app.get("/api/purchases", async (req, res) => {
  try {
    const result = await db.query("SELECT * FROM purchases");
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function isValidUuid(id) {
  return (
    typeof id === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  );
}

async function resolveProductId(
  productName,
  category = "",
  status = "Active",
  client = null,
  createIfMissing = false,
) {
  const q = client || db;
  const cleanName = (productName || "").trim();
  if (!cleanName) return null;
  const existing = await q.query(
    "SELECT id FROM products WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))",
    [cleanName],
  );
  if (existing.rows.length === 1) return existing.rows[0].id;
  if (existing.rows.length > 1) return null;
  if (!createIfMissing) return null;
  const created = await q.query(
    "INSERT INTO products (name, category, status) VALUES ($1, $2, $3) RETURNING id",
    [cleanName, category || "Standard", status || "Active"],
  );
  return created.rows[0]?.id || null;
}

async function resolveBatchIdentity(productName, batchNo, client = null) {
  const q = client || db;
  const cleanProduct = (productName || "").trim();
  if (!cleanProduct) return { productId: null, batchId: null, batchNumber: null };
  const productId = await resolveProductId(cleanProduct, "", "Active", q, false);
  const normBatch =
    batchNo !== undefined && batchNo !== null && String(batchNo).trim() !== ""
      ? String(batchNo).trim()
      : "0";

  let res;
  if (productId) {
    res = await q.query(
      `SELECT id, product_id, batch_number
       FROM batches
       WHERE (product_id = $1 OR LOWER(TRIM(product_name)) = LOWER(TRIM($2)))
         AND LOWER(TRIM(COALESCE(NULLIF(batch_number, ''), '0'))) = LOWER(TRIM($3))`,
      [productId, cleanProduct, normBatch],
    );
  } else {
    res = await q.query(
      `SELECT id, product_id, batch_number
       FROM batches
       WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))
         AND LOWER(TRIM(COALESCE(NULLIF(batch_number, ''), '0'))) = LOWER(TRIM($2))`,
      [cleanProduct, normBatch],
    );
  }

  // Strictly assign batch_id only when exactly one batch matches
  if (res.rows.length === 1) {
    return {
      productId: res.rows[0].product_id || productId,
      batchId: res.rows[0].id,
      batchNumber: res.rows[0].batch_number,
    };
  }
  return { productId, batchId: null, batchNumber: null };
}

app.post("/api/purchases", async (req, res) => {
  const {
    supplier_name,
    supplier_phone,
    product_name,
    category,
    quantity,
    rate,
    total_amount,
    batch_number,
    date,
  } = req.body;
  const finalBatchNumber =
    batch_number && String(batch_number).trim()
      ? String(batch_number).trim()
      : "0";
  const cleanSupplierName = supplier_name ? String(supplier_name).trim() : "";
  const cleanProductName = product_name ? String(product_name).trim() : "";
  const parsedPurchaseQty = Number(quantity);
  if (!cleanSupplierName || !cleanProductName) {
    return res.status(400).json({ error: "Supplier name and product name are required" });
  }
  if (!Number.isInteger(parsedPurchaseQty) || parsedPurchaseQty <= 0) {
    return res.status(400).json({ error: "Purchase quantity must be a positive whole number" });
  }
  const finalRate = rate !== undefined && rate !== null ? rate : 0;
  const finalTotalAmount =
    total_amount !== undefined && total_amount !== null
      ? total_amount
      : Number(finalRate) * parsedPurchaseQty;
  try {
    const createdPurchase = await db.withTransaction(async (client) => {
      const resolvedProductId = await resolveProductId(
        product_name,
        category || "",
        "Active",
        client,
        true,
      );

      // Find matching batch by product_id / product_name + normalized batch_number
      const existingBatchRes = await client.query(
        `SELECT id FROM batches
         WHERE (
           ($3::uuid IS NOT NULL AND product_id = $3::uuid)
           OR LOWER(TRIM(product_name)) = LOWER(TRIM($1))
         )
         AND LOWER(TRIM(COALESCE(NULLIF(batch_number, ''), '0'))) = LOWER(TRIM($2))
         ORDER BY date DESC, id DESC`,
        [product_name, finalBatchNumber, resolvedProductId],
      );

      const actor = resolveActor(req);
      let resolvedBatchId = null;
      let movementBatchId = null;
      let movementBalanceBefore = 0;

      if (existingBatchRes.rows.length === 1) {
        resolvedBatchId = existingBatchRes.rows[0].id;
        movementBatchId = resolvedBatchId;
        const bRow = (
          await client.query("SELECT id, available_qty FROM batches WHERE id = $1 FOR UPDATE", [resolvedBatchId])
        ).rows[0];
        movementBalanceBefore = Number(bRow?.available_qty || 0);
        await client.query(
          "UPDATE batches SET available_qty = available_qty + $1, quantity = quantity + $1 WHERE id = $2",
          [quantity, resolvedBatchId],
        );
      } else if (existingBatchRes.rows.length > 1) {
        movementBatchId = existingBatchRes.rows[0].id;
        const bRow = (
          await client.query("SELECT id, available_qty FROM batches WHERE id = $1 FOR UPDATE", [movementBatchId])
        ).rows[0];
        movementBalanceBefore = Number(bRow?.available_qty || 0);
        await client.query(
          "UPDATE batches SET available_qty = available_qty + $1, quantity = quantity + $1 WHERE id = $2",
          [quantity, movementBatchId],
        );
      } else {
        // Create new batch if it doesn't exist
        const newBatchInsert = await client.query(
          `INSERT INTO batches 
          (product_id, product_name, category, batch_number, supplier, quantity, available_qty, date) 
          VALUES ($1, $2, $3, $4, $5, $6, $6, $7) RETURNING id`,
          [
            resolvedProductId,
            product_name,
            category,
            finalBatchNumber,
            supplier_name,
            quantity,
            date,
          ],
        );
        resolvedBatchId = newBatchInsert.rows[0]?.id || null;
        movementBatchId = resolvedBatchId;
        movementBalanceBefore = 0;
      }

      const result = await client.query(
        `INSERT INTO purchases (product_id, batch_id, supplier_name, supplier_phone, product_name, category, quantity, rate, total_amount, batch_number, date)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
        [
          resolvedProductId,
          resolvedBatchId,
          supplier_name,
          supplier_phone,
          product_name,
          category,
          quantity,
          finalRate,
          finalTotalAmount,
          finalBatchNumber,
          date,
        ],
      );

      if (movementBatchId && Number(quantity || 0) > 0) {
        await recordStockMovement(client, {
          movementType: "IN",
          sourceType: "purchase",
          sourceId: result.rows[0].id,
          idempotencyKey: `purchase:${result.rows[0].id}:${movementBatchId}`,
          productId: resolvedProductId,
          batchId: movementBatchId,
          stockCategory: "Available",
          quantity: Number(quantity || 0),
          balanceBefore: movementBalanceBefore,
          balanceAfter: movementBalanceBefore + Number(quantity || 0),
          effectiveDate: date || null,
          notes: `Purchase from ${supplier_name || "Supplier"}`,
          actor,
        });
      }

      // Resolve any negative stock across batches of this product
      await resolveNegativeStock(product_name, client, {
        sourceId: result.rows[0].id,
        effectiveDate: date || null,
        actor,
      });

      return result.rows[0];
    });

    await logAudit(req, {
      module: "purchases",
      action: "CREATE",
      entityType: "purchase",
      entityId: createdPurchase.id,
      entityName: `${createdPurchase.product_name || ""} - ${createdPurchase.supplier_name || ""}`.trim(),
      summary: `Created purchase: ${createdPurchase.quantity} x ${createdPurchase.product_name} from ${createdPurchase.supplier_name || "Unknown"} (Batch: ${createdPurchase.batch_number || "0"})`,
      newData: createdPurchase,
    });

    res.json(createdPurchase);
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("PUT /api/orders/group error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.put("/api/purchases/:id", async (req, res) => {
  const { id } = req.params;
  if (!isValidUuid(id)) {
    return res.status(404).json({ error: "Purchase not found" });
  }
  const fields = req.body;
  try {
    const txResult = await db.withTransaction(async (client) => {
      const purchaseRes = await client.query(
        "SELECT * FROM purchases WHERE id = $1",
        [id],
      );
      if (purchaseRes.rows.length === 0) {
        return { notFound: true };
      }
      const oldPurchase = purchaseRes.rows[0];

      const newProduct =
        fields.product_name !== undefined
          ? fields.product_name
          : oldPurchase.product_name;
      const newBatch =
        fields.batch_number !== undefined
          ? fields.batch_number
          : oldPurchase.batch_number;
      const newQty =
        fields.quantity !== undefined
          ? Number(fields.quantity)
          : Number(oldPurchase.quantity);
      const newCategory =
        fields.category !== undefined ? fields.category : oldPurchase.category;
      const newSupplier =
        fields.supplier_name !== undefined
          ? fields.supplier_name
          : oldPurchase.supplier_name;
      const newDate =
        fields.date !== undefined ? fields.date : oldPurchase.date;

      const productChanged = newProduct !== oldPurchase.product_name;
      const batchChanged = newBatch !== oldPurchase.batch_number;
      const qtyChanged = newQty !== Number(oldPurchase.quantity);
      const categoryChanged = newCategory !== oldPurchase.category;
      const supplierChanged = newSupplier !== oldPurchase.supplier_name;
      const dateChanged = newDate !== oldPurchase.date;

      let updatedProductId = oldPurchase.product_id || null;
      let updatedBatchId = oldPurchase.batch_id || null;

      if (
        productChanged ||
        batchChanged ||
        qtyChanged ||
        categoryChanged ||
        supplierChanged ||
        dateChanged
      ) {
        const purchaseActor = resolveActor(req);
        // 1. Revert old stock addition preferring permanent batch_id when available
        let oldBatchToRevert = null;
        if (oldPurchase.batch_id) {
          const bRes = await client.query(
            "SELECT id, product_id, available_qty FROM batches WHERE id = $1 FOR UPDATE",
            [oldPurchase.batch_id],
          );
          oldBatchToRevert = bRes.rows[0] || null;
        } else if (oldPurchase.product_name) {
          const oldBatchNo =
            oldPurchase.batch_number && String(oldPurchase.batch_number).trim()
              ? String(oldPurchase.batch_number).trim()
              : "0";
          const oldBatchRes = await client.query(
            "SELECT id, product_id, available_qty FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1)) AND LOWER(TRIM(COALESCE(NULLIF(batch_number, ''), '0'))) = LOWER(TRIM($2)) ORDER BY date DESC, id DESC LIMIT 1 FOR UPDATE",
            [oldPurchase.product_name, oldBatchNo],
          );
          oldBatchToRevert = oldBatchRes.rows[0] || null;
        }
        if (oldBatchToRevert && Number(oldPurchase.quantity || 0) > 0) {
          const beforeVal = Number(oldBatchToRevert.available_qty || 0);
          const decQty = Number(oldPurchase.quantity || 0);
          await client.query(
            "UPDATE batches SET available_qty = available_qty - $1, quantity = quantity - $1 WHERE id = $2",
            [decQty, oldBatchToRevert.id],
          );
          await recordStockMovement(client, {
            movementType: "OUT",
            sourceType: "purchase_edit_revert",
            sourceId: id,
            productId: oldBatchToRevert.product_id || oldPurchase.product_id || null,
            batchId: oldBatchToRevert.id,
            stockCategory: "Available",
            quantity: decQty,
            balanceBefore: beforeVal,
            balanceAfter: beforeVal - decQty,
            effectiveDate: oldPurchase.date || null,
            notes: `Reverted purchase ${id} prior to update`,
            actor: purchaseActor,
          });
        }

        // 2. Apply new stock addition and resolve permanent IDs
        if (newProduct) {
          updatedProductId = await resolveProductId(
            newProduct,
            newCategory || "",
            "Active",
            client,
            true,
          );
          const finalNewBatch =
            newBatch && String(newBatch).trim() ? String(newBatch).trim() : "0";
          const newBatchRes = await client.query(
            `SELECT id, available_qty FROM batches
             WHERE (
               ($3::uuid IS NOT NULL AND product_id = $3::uuid)
               OR LOWER(TRIM(product_name)) = LOWER(TRIM($1))
             )
             AND LOWER(TRIM(COALESCE(NULLIF(batch_number, ''), '0'))) = LOWER(TRIM($2))
             ORDER BY date DESC, id DESC
             FOR UPDATE`,
            [newProduct, finalNewBatch, updatedProductId],
          );

          if (newBatchRes.rows.length === 1) {
            updatedBatchId = newBatchRes.rows[0].id;
            const beforeVal = Number(newBatchRes.rows[0].available_qty || 0);
            await client.query(
              "UPDATE batches SET available_qty = available_qty + $1, quantity = quantity + $1 WHERE id = $2",
              [newQty, updatedBatchId],
            );
            await recordStockMovement(client, {
              movementType: "IN",
              sourceType: "purchase_edit_add",
              sourceId: id,
              productId: updatedProductId,
              batchId: updatedBatchId,
              stockCategory: "Available",
              quantity: newQty,
              balanceBefore: beforeVal,
              balanceAfter: beforeVal + newQty,
              effectiveDate: newDate || null,
              notes: `Updated purchase ${id}`,
              actor: purchaseActor,
            });
          } else if (newBatchRes.rows.length > 1) {
            updatedBatchId = null;
            const targetLot = newBatchRes.rows[0];
            const beforeVal = Number(targetLot.available_qty || 0);
            await client.query(
              "UPDATE batches SET available_qty = available_qty + $1, quantity = quantity + $1 WHERE id = $2",
              [newQty, targetLot.id],
            );
            await recordStockMovement(client, {
              movementType: "IN",
              sourceType: "purchase_edit_add",
              sourceId: id,
              productId: updatedProductId,
              batchId: targetLot.id,
              stockCategory: "Available",
              quantity: newQty,
              balanceBefore: beforeVal,
              balanceAfter: beforeVal + newQty,
              effectiveDate: newDate || null,
              notes: `Updated purchase ${id}`,
              actor: purchaseActor,
            });
          } else {
            const insBatch = await client.query(
              `INSERT INTO batches 
              (product_id, product_name, category, batch_number, supplier, quantity, available_qty, date) 
              VALUES ($1, $2, $3, $4, $5, $6, $6, $7) RETURNING id`,
              [
                updatedProductId,
                newProduct,
                newCategory,
                finalNewBatch,
                newSupplier,
                newQty,
                newDate,
              ],
            );
            updatedBatchId = insBatch.rows[0]?.id || null;
            if (updatedBatchId && newQty > 0) {
              await recordStockMovement(client, {
                movementType: "IN",
                sourceType: "purchase_edit_add",
                sourceId: id,
                productId: updatedProductId,
                batchId: updatedBatchId,
                stockCategory: "Available",
                quantity: newQty,
                balanceBefore: 0,
                balanceAfter: newQty,
                effectiveDate: newDate || null,
                notes: `Updated purchase ${id}`,
                actor: purchaseActor,
              });
            }
          }
        }
      }

      const updateFields = { ...fields };
      if (updatedProductId !== undefined) updateFields.product_id = updatedProductId;
      if (updatedBatchId !== undefined) updateFields.batch_id = updatedBatchId;

      const setClause = Object.keys(updateFields)
        .map((key, i) => `"${key}" = $${i + 1}`)
        .join(", ");
      const values = Object.values(updateFields);
      const result = await client.query(
        `UPDATE purchases SET ${setClause} WHERE id = $${values.length + 1} RETURNING *`,
        [...values, id],
      );

      // Resolve any negative stock across batches of this product
      await resolveNegativeStock(newProduct, client);

      return { row: result.rows[0], oldPurchase };
    });

    if (txResult.notFound) {
      return res.status(404).json({ error: "Purchase not found" });
    }
    await logAudit(req, {
      module: "purchases",
      action: "UPDATE",
      entityType: "purchase",
      entityId: txResult.row.id,
      entityName: `${txResult.row.product_name || ""} - ${txResult.row.supplier_name || ""}`.trim(),
      summary: `Updated purchase: ${txResult.row.quantity} x ${txResult.row.product_name} from ${txResult.row.supplier_name || "Unknown"}`,
      oldData: txResult.oldPurchase,
      newData: txResult.row,
    });
    res.json(txResult.row);
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("PUT /api/orders/group error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.delete("/api/purchases/:id", async (req, res) => {
  const { id } = req.params;
  try {
    let deletedPurchase = null;
    await db.withTransaction(async (client) => {
      const delActor = resolveActor(req);
      const purchaseRes = await client.query(
        "SELECT * FROM purchases WHERE id = $1 FOR UPDATE",
        [id],
      );
      if (purchaseRes.rows.length > 0) {
        const p = purchaseRes.rows[0];
        deletedPurchase = p;
        let targetBatchRow = null;
        if (p.batch_id) {
          const byId = await client.query(
            "SELECT id, product_id, available_qty FROM batches WHERE id = $1 FOR UPDATE",
            [p.batch_id],
          );
          targetBatchRow = byId.rows[0] || null;
        }
        if (!targetBatchRow && p.product_name) {
          const batchNo =
            p.batch_number && String(p.batch_number).trim()
              ? String(p.batch_number).trim()
              : "0";
          const targetBatchRes = await client.query(
            "SELECT id, product_id, available_qty FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1)) AND LOWER(TRIM(COALESCE(NULLIF(batch_number, ''), '0'))) = LOWER(TRIM($2)) ORDER BY date DESC, id DESC LIMIT 1 FOR UPDATE",
            [p.product_name, batchNo],
          );
          targetBatchRow = targetBatchRes.rows[0] || null;
        }
        if (targetBatchRow && Number(p.quantity || 0) > 0) {
          const beforeVal = Number(targetBatchRow.available_qty || 0);
          const decQty = Number(p.quantity || 0);
          await client.query(
            "UPDATE batches SET available_qty = available_qty - $1, quantity = quantity - $1 WHERE id = $2",
            [decQty, targetBatchRow.id],
          );
          await recordStockMovement(client, {
            movementType: "OUT",
            sourceType: "purchase_delete_revert",
            sourceId: id,
            idempotencyKey: `purchase_delete:${id}:${targetBatchRow.id}`,
            productId: targetBatchRow.product_id || p.product_id || null,
            batchId: targetBatchRow.id,
            stockCategory: "Available",
            quantity: decQty,
            balanceBefore: beforeVal,
            balanceAfter: beforeVal - decQty,
            effectiveDate: p.date || null,
            notes: `Deleted purchase ${id}`,
            actor: delActor,
          });
        }
        if (p.product_name) {
          await resolveNegativeStock(p.product_name, client, { sourceId: id, actor: delActor });
        }
        await client.query("DELETE FROM purchases WHERE id = $1", [id]);
      }
    });
    if (deletedPurchase) {
      await logAudit(req, {
        module: "purchases",
        action: "DELETE",
        entityType: "purchase",
        entityId: id,
        entityName: `${deletedPurchase.product_name || ""} - ${deletedPurchase.supplier_name || ""}`.trim(),
        summary: `Deleted purchase: ${deletedPurchase.quantity} x ${deletedPurchase.product_name} from ${deletedPurchase.supplier_name || "Unknown"}`,
        oldData: deletedPurchase,
      });
    }
    res.json({ success: true });
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("PUT /api/orders/group error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// --- Helper for Challan Numbering ---
async function getNextChallanNumber(prefix = "CH-", client = null) {
  const q = client || db;
  try {
    await q.query("SELECT pg_advisory_xact_lock(987654321)");
  } catch (e) {
    // Continue if advisory lock is not supported or outside transaction
  }
  const result = await q.query(
    `SELECT challan_no FROM challans WHERE challan_no LIKE 'CH-%' OR challan_no LIKE 'P-%' OR challan_no LIKE 'CH%'`,
  );
  let maxNum = 0;
  for (const row of result.rows) {
    const parts = row.challan_no.split("-");
    if (parts.length === 2) {
      const num = parseInt(parts[1], 10);
      if (!isNaN(num)) {
        maxNum = Math.max(maxNum, num);
      }
    }
  }
  const nextNum = maxNum + 1;
  return `${prefix}${String(nextNum).padStart(4, "0")}`;
}

// Stock deduction, restoration, and movement logging live in ./stockService.js

async function reconcileAllProductStocks(productName, client = null) {
  const q = client || db;
  try {
    if (!productName || !productName.trim()) {
      return; // Safeguard against unbounded full-database scans
    }
    const cleanProduct = productName.trim();

    // 1. Fetch all batches for this product
    const pQuery =
      "SELECT id, product_name, batch_number, quantity, available_qty, display_qty, damage_qty, hold_qty FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1)) ORDER BY date ASC, id ASC";
    const allBatches = await q.query(pQuery, [cleanProduct]);
    if (allBatches.rows.length === 0) {
      return;
    }

    // Set of known batch numbers for this product (normalized)
    const existingBatchNumbers = new Set(
      allBatches.rows.map((b) =>
        isBatchSpecified(b.batch_number)
          ? String(b.batch_number).trim().toLowerCase()
          : "",
      ),
    );

    // 2. Fetch all active non-cancelled challans for Available stock
    const activeChallans = await q.query(
      `SELECT id, challan_no, batch_no, quantity, stock_category
       FROM challans
       WHERE LOWER(TRIM(product)) = LOWER(TRIM($1))
         AND is_cancelled = FALSE
         AND (stock_category IS NULL OR LOWER(TRIM(stock_category)) = 'available')`,
      [cleanProduct],
    );

    const hasCancelColsReconcile = await hasReturnCancellationColumns(q);
    const activeRetWhere = hasCancelColsReconcile
      ? `AND COALESCE(status, 'Active') != 'Cancelled'`
      : ``;

    // 3. Fetch all active returns
    const activeReturns = await q.query(
      `SELECT id, batch_no, quantity
       FROM sales_returns
       WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1)) ${activeRetWhere}`,
      [cleanProduct],
    );

    // Check for ambiguity: if any active challan or return has an unspecified batch,
    // or a batch number that does not exist in inventory batches (e.g. batch "0" challans when only named lots exist):
    let isAmbiguous = false;
    for (const ch of activeChallans.rows) {
      const chBatch = isBatchSpecified(ch.batch_no)
        ? String(ch.batch_no).trim().toLowerCase()
        : null;
      if (!chBatch || !existingBatchNumbers.has(chBatch)) {
        isAmbiguous = true;
        break;
      }
    }

    if (!isAmbiguous) {
      for (const ret of activeReturns.rows) {
        const retBatch = isBatchSpecified(ret.batch_no)
          ? String(ret.batch_no).trim().toLowerCase()
          : null;
        if (!retBatch || !existingBatchNumbers.has(retBatch)) {
          isAmbiguous = true;
          break;
        }
      }
    }

    if (isAmbiguous) {
      console.warn(
        `[Reconcile] Ambiguous stock allocation detected for product "${cleanProduct}". Preserving existing stock balances without overwrite.`,
      );
      return;
    }

    // Group batches by normalized batch number
    const batchGroups = new Map();
    for (const b of allBatches.rows) {
      const bNo = isBatchSpecified(b.batch_number)
        ? String(b.batch_number).trim()
        : "";
      const normKey = bNo.toLowerCase();
      if (!batchGroups.has(normKey)) batchGroups.set(normKey, []);
      batchGroups.get(normKey).push(b);
    }

    for (const [normKey, lots] of batchGroups.entries()) {
      const bNo = lots[0].batch_number;

      // Sum net challan stock deductions across BOTH active and cancelled challans:
      // - Active challans deduct full quantity
      // - Cancelled challans deduct un-restored portion (quantity - COALESCE(restored_qty, quantity))
      const activeChallansRes = await q.query(
        `SELECT COALESCE(SUM(
           CASE
             WHEN is_cancelled = FALSE THEN quantity
             ELSE quantity - COALESCE(restored_qty, quantity)
           END
         ), 0) AS total_deducted
         FROM challans
         WHERE LOWER(TRIM(product)) = LOWER(TRIM($1))
           AND LOWER(TRIM(COALESCE(NULLIF(batch_no, ''), '0'))) = LOWER(TRIM($2))
           AND (stock_category IS NULL OR LOWER(TRIM(stock_category)) = 'available')`,
        [cleanProduct, bNo],
      );
      const totalDeducted = Number(
        activeChallansRes.rows[0].total_deducted || 0,
      );

      // Include all active sales returns (linked to active OR cancelled challans, independent, and legacy; exclude cancelled returns)
      // so net physical formula (initial - totalDeducted + totalReturned) stays exact in all cases
      const activeReturnsRes = await q.query(
        `SELECT COALESCE(SUM(quantity), 0) AS total_returned
         FROM sales_returns
         WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))
           AND LOWER(TRIM(COALESCE(NULLIF(batch_no, ''), '0'))) = LOWER(TRIM($2))
           ${activeRetWhere}`,
        [cleanProduct, bNo],
      );
      const totalReturned = Number(
        activeReturnsRes.rows[0].total_returned || 0,
      );

      if (lots.length === 1) {
        const b = lots[0];
        const initialQty = Number(b.quantity || 0);
        const dispQty = Number(b.display_qty || 0);
        const dmgQty = Number(b.damage_qty || 0);
        const hldQty = Number(b.hold_qty || 0);

        const newAvail =
          initialQty -
          totalDeducted +
          totalReturned -
          dispQty -
          dmgQty -
          hldQty;
        await q.query("UPDATE batches SET available_qty = $1 WHERE id = $2", [
          newAvail,
          b.id,
        ]);
      } else {
        // Multi-lot FIFO deduction
        let remainingDeduct = totalDeducted;
        const deductions = new Map();
        for (const b of lots) {
          const initQ = Number(b.quantity || 0);
          const deduct = Math.min(remainingDeduct, initQ);
          deductions.set(b.id, deduct);
          remainingDeduct -= deduct;
        }
        if (remainingDeduct > 0) {
          deductions.set(
            lots[0].id,
            deductions.get(lots[0].id) + remainingDeduct,
          );
        }

        // Multi-lot LIFO return (to lots that had deductions)
        let remainingReturn = totalReturned;
        const returns = new Map();
        for (const b of lots) returns.set(b.id, 0);
        const reversedLots = [...lots].reverse();
        for (const b of reversedLots) {
          if (remainingReturn <= 0) break;
          const deductedFromB = deductions.get(b.id) || 0;
          const canReturn = Math.min(remainingReturn, deductedFromB);
          returns.set(b.id, (returns.get(b.id) || 0) + canReturn);
          remainingReturn -= canReturn;
        }
        if (remainingReturn > 0) {
          returns.set(
            reversedLots[0].id,
            (returns.get(reversedLots[0].id) || 0) + remainingReturn,
          );
        }

        for (const b of lots) {
          const initialQty = Number(b.quantity || 0);
          const dispQty = Number(b.display_qty || 0);
          const dmgQty = Number(b.damage_qty || 0);
          const hldQty = Number(b.hold_qty || 0);
          const deduct = deductions.get(b.id) || 0;
          const ret = returns.get(b.id) || 0;
          const newAvail =
            initialQty - deduct + ret - dispQty - dmgQty - hldQty;
          await q.query("UPDATE batches SET available_qty = $1 WHERE id = $2", [
            newAvail,
            b.id,
          ]);
        }
      }
    }
  } catch (err) {
    console.error("Error in reconcileAllProductStocks:", err.message);
    if (client) throw err;
  }
}

// --- Dashboard Stats ---
app.get("/api/dashboard/stats", async (req, res) => {
  try {
    const [
      totalStockRes,
      pendingRes,
      todaySalesRes,
      todayPurchasesRes,
      todayChallansRes,
      catDistRes,
      monthlyComparisonRes,
    ] = await Promise.all([
      db.query("SELECT COALESCE(SUM(available_qty), 0) as total FROM batches"),
      db.query(
        "SELECT COUNT(*) as count FROM sales WHERE status != 'Delivered' AND status != 'Cancelled' AND COALESCE(pending_qty, 0) > 0",
      ),
      db.query(
        "SELECT COALESCE(SUM(ordered_qty), 0) as total_qty, COALESCE(SUM(total_price), 0) as total_amount FROM sales WHERE order_date = CURRENT_DATE AND status != 'Cancelled'",
      ),
      db.query(
        "SELECT COALESCE(SUM(quantity), 0) as total_qty, COALESCE(SUM(total_amount), 0) as total_amount FROM purchases WHERE date = CURRENT_DATE",
      ),
      db.query(
        "SELECT COUNT(*) as count FROM challans WHERE created_at = CURRENT_DATE AND is_cancelled = FALSE",
      ),
      db.query(`
        SELECT category as name, COALESCE(SUM(quantity), 0) as value 
        FROM batches 
        WHERE category IS NOT NULL AND TRIM(category) != '' 
        GROUP BY category 
        HAVING SUM(quantity) > 0
        ORDER BY value DESC
      `),
      db.query(`
        WITH months AS (
          SELECT DISTINCT TO_CHAR(d, 'YYYY-MM') as month, DATE_TRUNC('month', d) as m_date
          FROM GENERATE_SERIES(
            CURRENT_DATE - INTERVAL '5 months',
            CURRENT_DATE,
            '1 month'::interval
          ) d
        ),
        monthly_sales AS (
          SELECT TO_CHAR(order_date, 'YYYY-MM') as month, COALESCE(SUM(ordered_qty), 0) as sales_qty
          FROM sales
          WHERE order_date IS NOT NULL AND status != 'Cancelled'
          GROUP BY TO_CHAR(order_date, 'YYYY-MM')
        ),
        monthly_purchases AS (
          SELECT TO_CHAR(date, 'YYYY-MM') as month, COALESCE(SUM(quantity), 0) as purchase_qty
          FROM purchases
          WHERE date IS NOT NULL
          GROUP BY TO_CHAR(date, 'YYYY-MM')
        )
        SELECT 
          months.month,
          COALESCE(s.sales_qty, 0)::integer as "salesQty",
          COALESCE(p.purchase_qty, 0)::integer as "purchaseQty"
        FROM months
        LEFT JOIN monthly_sales s ON months.month = s.month
        LEFT JOIN monthly_purchases p ON months.month = p.month
        ORDER BY months.m_date ASC
      `),
    ]);

    const todaySalesQty = Number(todaySalesRes.rows[0]?.total_qty || 0);
    const todaySalesAmount = Number(todaySalesRes.rows[0]?.total_amount || 0);
    const todayPurchasesQty = Number(todayPurchasesRes.rows[0]?.total_qty || 0);
    const todayPurchasesAmount = Number(todayPurchasesRes.rows[0]?.total_amount || 0);

    const monthlyComparison = monthlyComparisonRes.rows.map((r) => ({
      month: r.month,
      salesQty: Number(r.salesQty || 0),
      purchaseQty: Number(r.purchaseQty || 0),
      sales: Number(r.salesQty || 0),
      purchase: Number(r.purchaseQty || 0),
    }));

    res.json({
      totalStock: Number(totalStockRes.rows[0]?.total || 0),
      pendingDeliveries: Number(pendingRes.rows[0]?.count || 0),
      todaySalesQty,
      todayPurchasesQty,
      todaySales: todaySalesQty,
      todayPurchases: todayPurchasesQty,
      todaySalesAmount,
      todayPurchasesAmount,
      todayChallans: Number(todayChallansRes.rows[0]?.count || 0),
      catDist: catDistRes.rows.map((r) => ({
        name: r.name,
        value: Number(r.value),
      })),
      monthlyComparison,
      monthlySales: monthlyComparison,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Sales ---

app.get("/api/sales", async (req, res) => {
  try {
    const { pendingOnly } = req.query;
    let query = "SELECT * FROM sales";
    if (pendingOnly === "true") {
      query +=
        " WHERE status != 'Delivered' AND status != 'Cancelled' AND COALESCE(pending_qty, 0) > 0";
    }
    query += " ORDER BY order_date DESC, created_at DESC";
    const result = await db.query(query);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/sales/classify-order", async (req, res) => {
  const { orderNo, challanNo, salesIds, isOrder } = req.body;
  const isOrderBool = Boolean(isOrder);
  try {
    await db.withTransaction(async (client) => {
      if (salesIds && Array.isArray(salesIds) && salesIds.length > 0) {
        const validIds = salesIds.filter(Boolean);
        if (validIds.length > 0) {
          await client.query(
            "UPDATE sales SET is_order = $1 WHERE id = ANY($2::uuid[])",
            [isOrderBool, validIds],
          );
          await client.query(
            "UPDATE challans SET is_order = $1 WHERE sales_id = ANY($2::uuid[])",
            [isOrderBool, validIds],
          );
        }
      }
      if (orderNo) {
        await client.query(
          "UPDATE sales SET is_order = $1 WHERE order_no = $2",
          [isOrderBool, orderNo],
        );
        await client.query(
          "UPDATE challans SET is_order = $1 WHERE sales_id IN (SELECT id FROM sales WHERE order_no = $2)",
          [isOrderBool, orderNo],
        );
      }
      if (challanNo) {
        await client.query(
          "UPDATE challans SET is_order = $1 WHERE challan_no = $2",
          [isOrderBool, challanNo],
        );
        await client.query(
          "UPDATE sales SET is_order = $1 WHERE id IN (SELECT sales_id FROM challans WHERE challan_no = $2)",
          [isOrderBool, challanNo],
        );
      }
    });

    await logAudit(req, {
      module: "sales",
      action: "UPDATE",
      entityType: "order_classification",
      entityId: orderNo || challanNo || (Array.isArray(salesIds) ? salesIds.join(",") : null),
      entityName: orderNo || challanNo || null,
      summary: `Classified ${orderNo || challanNo || "order"} as ${isOrderBool ? "Order" : "Direct"}`,
      newData: { orderNo, challanNo, salesIds, isOrder: isOrderBool },
    });

    res.json({ success: true, isOrder: isOrderBool });
  } catch (err) {
    console.error("Failed to classify order:", err.message);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Normalizes an array of sales items by merging duplicate lines that share the
 * same inventory identity (product name, batch number, stock category, and category).
 * Validates that quantities are valid positive numbers and ensures compatibility
 * of rate, GST, and other item-level fields.
 *
 * @param {Array} items - List of raw order items
 * @param {string} [orderCategory] - Fallback order-level category
 * @returns {Array} Normalized items with merged quantities
 */
function normalizeOrderItems(items, orderCategory = "Regular") {
  if (!items || !Array.isArray(items)) return [];

  const mergedMap = new Map();

  for (const item of items) {
    const rawProd = item.productName || item.product;
    if (!rawProd || typeof rawProd !== "string" || !rawProd.trim()) {
      const err = new Error("Product name is required for all items.");
      err.statusCode = 400;
      throw err;
    }
    const productName = rawProd.trim();

    const rawQty =
      item.quantity !== undefined ? item.quantity : item.ordered_qty;
    const q = Number(rawQty);
    if (
      rawQty === null ||
      rawQty === undefined ||
      rawQty === "" ||
      isNaN(q) ||
      !isFinite(q) ||
      q <= 0
    ) {
      const err = new Error(
        `Quantity must be a valid number greater than 0 for product "${productName}". Cannot sell 0 or negative quantity.`,
      );
      err.statusCode = 400;
      throw err;
    }

    const rawBatchNo =
      item.batchNo !== undefined ? item.batchNo : item.batch_no;
    const isSpecified = isBatchSpecified(rawBatchNo);
    const batchNo = isSpecified ? String(rawBatchNo).trim() : null;

    const stockCategory = (
      item.stockCategory ||
      item.stock_category ||
      "Available"
    ).trim();

    const itemCategory = (item.category || orderCategory || "Regular").trim();

    const rate = Number(item.rate || 0);
    const gst = Number(item.GST !== undefined ? item.GST : item.gst || 0);
    const damageQty = Number(
      item.damageQty !== undefined ? item.damageQty : item.damage_qty || 0,
    );
    const notes = (
      item.notes !== undefined ? item.notes : item.remarks || ""
    ).trim();

    const incomingMergedSalesIds = Array.isArray(item.mergedSalesIds)
      ? item.mergedSalesIds.map((v) => String(v)).filter(Boolean)
      : [];
    const incomingMergedIds = Array.isArray(item.mergedIds)
      ? item.mergedIds.map((v) => String(v)).filter(Boolean)
      : [];

    // Inventory identity key: product (case-insensitive) + batch (case-insensitive) + stockCategory + category
    const identityKey = [
      productName.toLowerCase(),
      (batchNo || "0").toLowerCase(),
      stockCategory.toLowerCase(),
      itemCategory.toLowerCase(),
    ].join("||");

    if (mergedMap.has(identityKey)) {
      const existing = mergedMap.get(identityKey);

      // Verify compatibility of financial and classification fields
      if (Math.abs(existing.rate - rate) > 0.0001) {
        const err = new Error(
          `Cannot merge duplicate lines for "${productName}" (batch: ${batchNo || "unspecified"}) with conflicting rates (${existing.rate} vs ${rate}). Please resolve pricing before submitting.`,
        );
        err.statusCode = 400;
        throw err;
      }

      if (Math.abs(existing.GST - gst) > 0.0001) {
        const err = new Error(
          `Cannot merge duplicate lines for "${productName}" with conflicting GST rates (${existing.GST}% vs ${gst}%).`,
        );
        err.statusCode = 400;
        throw err;
      }

      // Merge quantities
      existing.quantity += q;
      existing.ordered_qty += q;
      if (!existing.mergedSalesIds) existing.mergedSalesIds = [];
      for (const sId of [
        existing.salesId ? String(existing.salesId) : null,
        item.salesId ? String(item.salesId) : null,
        ...incomingMergedSalesIds,
      ]) {
        if (sId && !existing.mergedSalesIds.includes(sId)) {
          existing.mergedSalesIds.push(sId);
        }
      }
      if (!existing.mergedIds) existing.mergedIds = [];
      for (const cId of [
        existing.id ? String(existing.id) : null,
        item.id ? String(item.id) : null,
        ...incomingMergedIds,
      ]) {
        if (cId && !existing.mergedIds.includes(cId)) {
          existing.mergedIds.push(cId);
        }
      }
      if (!existing.salesId && item.salesId) existing.salesId = item.salesId;
      if (!existing.id && item.id) existing.id = item.id;
      if (stockCategory === "Damage") {
        existing.damageQty =
          (existing.damageQty || 0) + (damageQty > 0 ? damageQty : q);
        existing.damage_qty = existing.damageQty;
      }

      // Merge notes if distinct
      if (notes) {
        if (existing.notes && existing.notes !== notes) {
          existing.notes = `${existing.notes}; ${notes}`;
          existing.remarks = existing.notes;
        } else if (!existing.notes) {
          existing.notes = notes;
          existing.remarks = notes;
        }
      }
    } else {
      const initialMergedSalesIds = Array.from(
        new Set(
          [
            ...(item.salesId ? [String(item.salesId)] : []),
            ...incomingMergedSalesIds,
          ].filter(Boolean),
        ),
      );
      const initialMergedIds = Array.from(
        new Set(
          [
            ...(item.id ? [String(item.id)] : []),
            ...incomingMergedIds,
          ].filter(Boolean),
        ),
      );
      mergedMap.set(identityKey, {
        id: item.id || initialMergedIds[0],
        salesId: item.salesId || initialMergedSalesIds[0],
        mergedIds: initialMergedIds,
        mergedSalesIds: initialMergedSalesIds,
        productName,
        product: productName,
        quantity: q,
        ordered_qty: q,
        batchNo,
        batch_no: batchNo,
        stockCategory,
        stock_category: stockCategory,
        category: itemCategory,
        rate,
        GST: gst,
        gst,
        damageQty:
          stockCategory === "Damage" ? (damageQty > 0 ? damageQty : q) : 0,
        damage_qty:
          stockCategory === "Damage" ? (damageQty > 0 ? damageQty : q) : 0,
        notes,
        remarks: notes,
      });
    }
  }

  return Array.from(mergedMap.values());
}

app.post("/api/sales/bulk", async (req, res) => {
  const {
    customer,
    clientPhone,
    orderDate,
    status,
    remarks,
    category,
    items: rawItems = [],
  } = req.body;

  const finalCustomer = customer ? customer.trim() : "";
  const finalClientPhone = clientPhone ? clientPhone.trim() : "";
  const finalOrderDate = orderDate || getIstDateString();
  const finalRemarks = remarks || "";
  const finalStatus = status || "Pending";

  if (!finalCustomer) {
    return res.status(400).json({ error: "Customer name is required." });
  }

  if (!rawItems || !Array.isArray(rawItems) || rawItems.length === 0) {
    return res
      .status(400)
      .json({ error: "At least one product item is required." });
  }

  let items;
  try {
    items = normalizeOrderItems(rawItems, category || "Regular");
  } catch (err) {
    return res.status(err.statusCode || 400).json({ error: err.message });
  }

  if (items.length === 0) {
    return res
      .status(400)
      .json({ error: "At least one valid product item is required." });
  }

  try {
    const createdSales = await db.withTransaction(async (client) => {
      // 1. Automatically update or create client profile
      await client.query(
        "INSERT INTO clients (name, phone, price_category) VALUES ($1, $2, $3) ON CONFLICT (name) DO UPDATE SET phone = EXCLUDED.phone, price_category = EXCLUDED.price_category",
        [finalCustomer, finalClientPhone, category || "Regular"],
      );

      const orderNum = `ORD-${Date.now().toString(36).toUpperCase()}`;

      let challanNum = null;
      let pChallanNum = null;

      let hasCH = false;
      let hasP = false;

      const itemDetails = [];
      const runningStockMap = new Map();

      for (const item of items) {
        const finalProduct = item.productName;
        const rawBatchNo =
          item.batchNo !== undefined ? item.batchNo : item.batch_no;
        const isSpecified = isBatchSpecified(rawBatchNo);
        const finalBatchNo = isSpecified ? String(rawBatchNo).trim() : null;
        const finalOrderedQty = Number(item.quantity || 0);
        const finalStockCategory = item.stockCategory || "Available";

        let updateCol = "available_qty";
        if (finalStockCategory === "Damage") updateCol = "damage_qty";
        else if (finalStockCategory === "Display") updateCol = "display_qty";

        const poolKey = `${finalProduct.trim().toLowerCase()}||${(finalBatchNo || "0").trim().toLowerCase()}||${updateCol}`;

        let bQuery =
          "SELECT id, batch_number, available_qty, display_qty, damage_qty FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))";
        let bParams = [finalProduct];
        if (isSpecified) {
          bQuery += " AND LOWER(TRIM(batch_number)) = LOWER(TRIM($2))";
          bParams.push(finalBatchNo);
        }
        bQuery += " ORDER BY date ASC, id ASC";

        const batchesResult = await client.query(bQuery, bParams);

        let totalAvailable;
        if (runningStockMap.has(poolKey)) {
          totalAvailable = runningStockMap.get(poolKey);
        } else {
          totalAvailable = batchesResult.rows.reduce(
            (sum, b) => sum + Number(b[updateCol] || 0),
            0,
          );
        }

        const fulfillableQty = Math.min(
          finalOrderedQty,
          Math.max(0, totalAvailable),
        );
        const pendingRemaining = finalOrderedQty - fulfillableQty;

        runningStockMap.set(
          poolKey,
          Math.max(0, totalAvailable - fulfillableQty),
        );

        let lastBatchNo = finalBatchNo;
        if (batchesResult.rows.length > 0) {
          lastBatchNo = batchesResult.rows[0].batch_number;
        }

        if (fulfillableQty > 0) hasCH = true;
        if (pendingRemaining > 0) hasP = true;

        itemDetails.push({
          item,
          fulfillableQty,
          pendingRemaining,
          lastBatchNo,
          finalBatchNo,
        });
      }

      if (hasCH) {
        challanNum = await getNextChallanNumber("CH-", client);
      }
      if (hasP) {
        if (hasCH && challanNum) {
          pChallanNum = challanNum.replace(/^CH-?/, "P-");
        } else {
          pChallanNum = await getNextChallanNumber("P-", client);
        }
      }

      const salesList = [];

      const bulkActor = resolveActor(req);
      for (const details of itemDetails) {
        const { item, fulfillableQty, pendingRemaining, finalBatchNo } =
          details;
        const finalProduct = item.productName;
        const finalOrderedQty = Number(item.quantity || 0);
        const finalStockCategory = item.stockCategory || "Available";
        const finalDamageQty = item.damageQty || 0;

        const finalRate = Number(item.rate || 0);
        const finalGST = Number(item.GST || 0);
        const totalPrice = finalOrderedQty * finalRate;
        const preSaleId = uid();

        // Deduct stock immediately and record movement
        const actualBatchNo = await deductStock(
          finalProduct,
          finalBatchNo,
          finalOrderedQty,
          finalStockCategory,
          client,
          {
            sourceType: "sale_create",
            sourceId: preSaleId,
            idempotencyPrefix: `sale_create:${preSaleId}`,
            effectiveDate: finalOrderDate,
            notes: `Order ${orderNum} bulk sale`,
            actor: bulkActor,
          },
        );
        await resolveNegativeStock(finalProduct, client, {
          sourceId: preSaleId,
          effectiveDate: finalOrderDate,
          actor: bulkActor,
        });
        const batchIdentity = await resolveBatchIdentity(
          finalProduct,
          actualBatchNo || finalBatchNo,
          client,
        );

        const saleInsertResult = await client.query(
          `INSERT INTO sales 
          (id, product_id, batch_id, order_no, customer, client_phone, product, category, ordered_qty, delivered_qty, pending_qty, rate, "GST", total_price, order_date, value_category, batch_no, remarks, status, stock_category, damage_qty, created_at, updated_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'Standard', $16, $17, $18, $19, $20, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) RETURNING *`,
          [
            preSaleId,
            batchIdentity.productId,
            batchIdentity.batchId,
            orderNum,
            finalCustomer,
            finalClientPhone,
            finalProduct,
            category || "Regular",
            finalOrderedQty,
            0,
            finalOrderedQty,
            finalRate,
            finalGST,
            totalPrice,
            finalOrderDate,
            actualBatchNo || finalBatchNo || null,
            finalRemarks,
            finalStatus,
            finalStockCategory,
            finalDamageQty,
          ],
        );

        const createdSale = saleInsertResult.rows[0];
        salesList.push(createdSale);

        await consumeBatchUpdateNotifications(
          batchIdentity.productId,
          createdSale.id,
          client,
        );

        if (fulfillableQty > 0 && challanNum) {
          await client.query(
            `INSERT INTO challans 
            (product_id, batch_id, challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, stock_category, is_printed, is_built, is_cancelled) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'Pending', CURRENT_DATE, $10, $11, FALSE, FALSE, FALSE)`,
            [
              batchIdentity.productId,
              batchIdentity.batchId,
              challanNum,
              createdSale.id,
              finalCustomer,
              finalClientPhone,
              finalProduct,
              actualBatchNo,
              fulfillableQty,
              finalRemarks,
              finalStockCategory,
            ],
          );
        }

        if (pendingRemaining > 0 && pChallanNum) {
          await client.query(
            `INSERT INTO challans 
            (product_id, batch_id, challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, stock_category, is_printed, is_built, is_cancelled) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'Pending', CURRENT_DATE, $10, $11, FALSE, FALSE, FALSE)`,
            [
              batchIdentity.productId,
              batchIdentity.batchId,
              pChallanNum,
              createdSale.id,
              finalCustomer,
              finalClientPhone,
              finalProduct,
              actualBatchNo,
              pendingRemaining,
              finalRemarks,
              finalStockCategory,
            ],
          );
        }
      }

      return salesList;
    });

    const firstSale = createdSales[0];
    await logAudit(req, {
      module: "sales",
      action: "CREATE",
      entityType: "sale_bulk",
      entityId: firstSale ? firstSale.order_no : null,
      entityName: firstSale ? `${firstSale.order_no} - ${firstSale.customer}` : null,
      summary: `Created bulk sale ${firstSale?.order_no || ""} for ${firstSale?.customer || "Unknown"} (${createdSales.length} item(s))`,
      newData: createdSales,
    });

    res.json(createdSales);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/sales", async (req, res) => {
  const {
    customer,
    client_name,
    client_phone,
    clientPhone,
    product,
    product_name,
    category,
    ordered_qty,
    quantity,
    remarks,
    narration,
    value_category,
    valueCategory,
    batch_no,
    batchNo,
    stock_category = "Available",
    damage_qty,
    damageQty,
    order_date,
    status,
  } = req.body;

  const finalCustomer = customer || client_name;
  const finalClientPhone = client_phone || clientPhone;
  const finalProduct = product || product_name;
  const finalOrderedQty = Number(
    ordered_qty !== undefined ? ordered_qty : quantity || 0,
  );
  const finalRate = 0;
  const finalGST = 0;
  const finalRemarks = remarks !== undefined ? remarks : narration;
  const finalValueCategory = value_category || valueCategory || "Standard";
  const rawBatchNo = batch_no !== undefined ? batch_no : batchNo;
  const isSpecified = isBatchSpecified(rawBatchNo);
  const finalBatchNo = isSpecified ? String(rawBatchNo).trim() : null;
  const finalStockCategory = stock_category;
  const finalDamageQty = Number(
    damage_qty !== undefined ? damage_qty : damageQty || 0,
  );
  const finalOrderDate = order_date || getIstDateString();

  try {
    const createdSale = await db.withTransaction(async (client) => {
      // 1. Automatically update or create client profile
      await client.query(
        "INSERT INTO clients (name, phone, price_category) VALUES ($1, $2, $3) ON CONFLICT (name) DO UPDATE SET phone = EXCLUDED.phone, price_category = EXCLUDED.price_category",
        [finalCustomer, finalClientPhone, category || "Regular"],
      );

      // 2. Check available stock to decide CH- vs P- prefix (NO deduction at sale creation)
      let bQuery =
        "SELECT id, batch_number, available_qty, display_qty, damage_qty FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))";
      let bParams = [finalProduct];
      if (isSpecified) {
        bQuery += " AND LOWER(TRIM(batch_number)) = LOWER(TRIM($2))";
        bParams.push(finalBatchNo);
      }
      bQuery += " ORDER BY date ASC, id ASC";

      const batchesResult = await client.query(bQuery, bParams);

      let updateCol = "available_qty";
      if (finalStockCategory === "Damage") updateCol = "damage_qty";
      else if (finalStockCategory === "Display") updateCol = "display_qty";

      const totalAvailable = batchesResult.rows.reduce(
        (sum, b) => sum + Number(b[updateCol] || 0),
        0,
      );
      const fulfillableQty = Math.min(
        finalOrderedQty,
        Math.max(0, totalAvailable),
      );
      const pendingRemaining = finalOrderedQty - fulfillableQty;

      const pendingQty = finalOrderedQty; // always full qty pending until delivered
      const deliveredQty = 0; // never deduct at creation
      const finalStatus = "Confirmed";

      const orderNum = `ORD-${Date.now().toString(36).toUpperCase()}`;
      const totalPrice = finalOrderedQty * finalRate;
      const singleActor = resolveActor(req);
      const preSaleId = uid();

      // Deduct stock immediately and record movement
      const actualBatchNo = await deductStock(
        finalProduct,
        finalBatchNo,
        finalOrderedQty,
        finalStockCategory,
        client,
        {
          sourceType: "sale_create",
          sourceId: preSaleId,
          idempotencyPrefix: `sale_create:${preSaleId}`,
          effectiveDate: finalOrderDate,
          notes: `Order ${orderNum} sale`,
          actor: singleActor,
        },
      );
      await resolveNegativeStock(finalProduct, client, {
        sourceId: preSaleId,
        effectiveDate: finalOrderDate,
        actor: singleActor,
      });
      const batchIdentity = await resolveBatchIdentity(
        finalProduct,
        actualBatchNo || finalBatchNo,
        client,
      );

      // 3. Insert Sales record
      const result = await client.query(
        `INSERT INTO sales 
        (id, product_id, batch_id, order_no, customer, client_phone, product, category, ordered_qty, delivered_qty, pending_qty, rate, "GST", total_price, order_date, value_category, batch_no, remarks, status, stock_category, damage_qty, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) RETURNING *`,
        [
          preSaleId,
          batchIdentity.productId,
          batchIdentity.batchId,
          orderNum,
          finalCustomer,
          finalClientPhone,
          finalProduct,
          category || "Regular",
          finalOrderedQty,
          deliveredQty,
          pendingQty,
          finalRate,
          finalGST,
          totalPrice,
          finalOrderDate,
          finalValueCategory,
          actualBatchNo || finalBatchNo || null,
          finalRemarks,
          finalStatus,
          finalStockCategory,
          finalDamageQty,
        ],
      );

      const saleRow = result.rows[0];

      await consumeBatchUpdateNotifications(
        batchIdentity.productId,
        saleRow.id,
        client,
      );

      // 4. Create challan(s) based on stock availability
      //    - fulfillableQty > 0 → CH-xxxx (visible in ChallanPage, ready to confirm+deliver)
      //    - pendingRemaining > 0 → P-xxxx  (visible in PendingDeliveries, needs stock before delivery)
      let challanNum = null;
      if (fulfillableQty > 0) {
        challanNum = await getNextChallanNumber("CH-", client);
        await client.query(
          `INSERT INTO challans 
          (product_id, batch_id, challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, stock_category, is_printed, is_built, is_cancelled) 
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'Confirmed', CURRENT_DATE, $10, $11, FALSE, FALSE, FALSE)`,
          [
            batchIdentity.productId,
            batchIdentity.batchId,
            challanNum,
            saleRow.id,
            finalCustomer,
            finalClientPhone,
            finalProduct,
            actualBatchNo,
            fulfillableQty,
            finalRemarks || "",
            finalStockCategory,
          ],
        );
      }

      if (pendingRemaining > 0) {
        const pChallanNum = challanNum
          ? challanNum.replace(/^CH-?/, "P-")
          : await getNextChallanNumber("P-", client);
        await client.query(
          `INSERT INTO challans 
          (product_id, batch_id, challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, stock_category, is_printed, is_built, is_cancelled) 
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'Pending', CURRENT_DATE, $10, $11, FALSE, FALSE, FALSE)`,
          [
            batchIdentity.productId,
            batchIdentity.batchId,
            pChallanNum,
            saleRow.id,
            finalCustomer,
            finalClientPhone,
            finalProduct,
            actualBatchNo,
            pendingRemaining,
            finalRemarks || "",
            finalStockCategory,
          ],
        );
      }

      return saleRow;
    });

    await logAudit(req, {
      module: "sales",
      action: "CREATE",
      entityType: "sale",
      entityId: createdSale.id,
      entityName: `${createdSale.order_no || ""} - ${createdSale.customer || ""} (${createdSale.product || ""})`.trim(),
      summary: `Created sale ${createdSale.order_no || ""}: ${createdSale.ordered_qty} x ${createdSale.product} for ${createdSale.customer}`,
      newData: createdSale,
    });

    res.json(createdSale);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.put("/api/sales/:id", async (req, res) => {
  const { id } = req.params;
  try {
    const saleActor = resolveActor(req);
    const updatedSale = await db.withTransaction(async (client) => {
      // Lock existing sale record FOR UPDATE
      const saleRes = await client.query("SELECT * FROM sales WHERE id = $1 FOR UPDATE", [
        id,
      ]);
      if (saleRes.rows.length === 0) {
        const err = new Error("Sale record not found");
        err.statusCode = 404;
        throw err;
      }
      const sale = saleRes.rows[0];
      const deliveredQty = Number(sale.delivered_qty || 0);
      const existingCancelledQty = Number(sale.cancelled_qty || 0);
      const activeOrderedTotal = Math.max(
        0,
        Number(sale.ordered_qty || 0) - existingCancelledQty,
      );

      const updates = {};

      const newQtyFromBody =
        req.body.ordered_qty !== undefined
          ? Number(req.body.ordered_qty)
          : req.body.quantity !== undefined
            ? Number(req.body.quantity)
            : null;

      if (sale.status === "Cancelled") {
        const triesInventoryOrReactivate =
          (newQtyFromBody !== null &&
            newQtyFromBody !== Number(sale.ordered_qty || 0)) ||
          (req.body.product !== undefined &&
            req.body.product !== sale.product) ||
          (req.body.productName !== undefined &&
            req.body.productName !== sale.product) ||
          (req.body.batch_no !== undefined &&
            req.body.batch_no !== sale.batch_no) ||
          (req.body.batchNo !== undefined &&
            req.body.batchNo !== sale.batch_no) ||
          (req.body.stock_category !== undefined &&
            req.body.stock_category !== sale.stock_category) ||
          (req.body.stockCategory !== undefined &&
            req.body.stockCategory !== sale.stock_category) ||
          (req.body.status !== undefined && req.body.status !== "Cancelled");
        if (triesInventoryOrReactivate) {
          const err = new Error(
            "Cannot modify quantities, product, batch, or reactivate a fully cancelled sale.",
          );
          err.statusCode = 400;
          throw err;
        }
      }

      // Delivered State (all non-cancelled units delivered): lock customer, product; allow explicit qty amendment.
      if (sale.status !== "Cancelled" && deliveredQty >= activeOrderedTotal) {
        const isTryingToEditLocked =
          (req.body.customer !== undefined &&
            req.body.customer !== sale.customer) ||
          (req.body.clientName !== undefined &&
            req.body.clientName !== sale.customer) ||
          (req.body.product !== undefined &&
            req.body.product !== sale.product) ||
          (req.body.productName !== undefined &&
            req.body.productName !== sale.product) ||
          (newQtyFromBody !== null && newQtyFromBody < deliveredQty);

        if (isTryingToEditLocked) {
          const err = new Error(
            "Cannot edit product or customer on a fully delivered sale, and cannot reduce quantity below delivered amount.",
          );
          err.statusCode = 400;
          throw err;
        }

        if (
          newQtyFromBody !== null &&
          newQtyFromBody !== Number(sale.ordered_qty || 0)
        ) {
          const oldActivePending = Math.max(
            0,
            Number(sale.ordered_qty || 0) - deliveredQty - existingCancelledQty,
          );
          const effectiveCancelledQty = Math.min(
            existingCancelledQty,
            Math.max(0, newQtyFromBody - deliveredQty),
          );
          const newPending = Math.max(
            0,
            newQtyFromBody - deliveredQty - effectiveCancelledQty,
          );
          const pendingDelta = newPending - oldActivePending;

          if (pendingDelta > 0) {
            await deductStock(
              sale.product,
              sale.batch_no,
              pendingDelta,
              sale.stock_category,
              client,
              {
                sourceType: "sale_amend_deduct",
                sourceId: id,
                batchId: sale.batch_id,
                productId: sale.product_id,
                notes: `Order ${sale.order_no || id} qty increase (+${pendingDelta})`,
                actor: saleActor,
              },
            );
          }

          updates.ordered_qty = newQtyFromBody;
          updates.cancelled_qty = effectiveCancelledQty;
          updates.pending_qty = newPending;
          updates.status = newPending > 0 ? "Partial" : "Delivered";

          if (newPending > 0) {
            // Lock all challans for this sale inside the transaction (sales -> challans canonical lock order)
            const lockedChRes = await client.query(
              `SELECT * FROM challans
               WHERE sales_id = $1
               ORDER BY created_at ASC, id ASC
               FOR UPDATE`,
              [id],
            );
            const activeChallansForSale = lockedChRes.rows.filter(
              (ch) => !ch.is_cancelled && ch.status !== "Cancelled",
            );
            const existingPendingPRows = activeChallansForSale.filter(
              (ch) =>
                ch.challan_no &&
                ch.challan_no.startsWith("P-") &&
                ch.status === "Pending",
            );
            const otherActiveNonDeliveredQty = activeChallansForSale
              .filter(
                (ch) =>
                  ch.status !== "Delivered" &&
                  !(ch.challan_no && ch.challan_no.startsWith("P-") && ch.status === "Pending"),
              )
              .reduce((sum, ch) => sum + Number(ch.quantity || 0), 0);
            const targetPendingPQty = Math.max(
              0,
              newPending - otherActiveNonDeliveredQty,
            );

            if (existingPendingPRows.length > 0) {
              // Reuse existing active Pending P- row (do not create a duplicate or delete legacy duplicates)
              const primaryPendingP = existingPendingPRows[0];
              if (targetPendingPQty > 0) {
                await client.query(
                  `UPDATE challans
                   SET customer = $1,
                       client_phone = $2,
                       product = $3,
                       batch_no = $4,
                       quantity = $5,
                       notes = $6,
                       stock_category = $7,
                       product_id = COALESCE($8, product_id),
                       batch_id = COALESCE($9, batch_id),
                       updated_at = CURRENT_TIMESTAMP
                   WHERE id = $10`,
                  [
                    sale.customer,
                    sale.client_phone,
                    sale.product,
                    sale.batch_no,
                    targetPendingPQty,
                    sale.remarks || "",
                    sale.stock_category,
                    sale.product_id || null,
                    sale.batch_id || null,
                    primaryPendingP.id,
                  ],
                );
              }
            } else if (targetPendingPQty > 0) {
              const existingCH = activeChallansForSale.find(
                (ch) =>
                  ch.challan_no &&
                  (ch.challan_no.startsWith("CH-") || ch.challan_no.startsWith("CH")),
              );
              let pChallanNum;
              if (existingCH) {
                const candidate = existingCH.challan_no.replace(/^CH-?/, "P-");
                const candidateExists = await client.query(
                  "SELECT 1 FROM challans WHERE challan_no = $1 AND is_cancelled = FALSE",
                  [candidate],
                );
                pChallanNum =
                  candidateExists.rows.length === 0
                    ? candidate
                    : await getNextChallanNumber("P-", client);
              } else {
                pChallanNum = await getNextChallanNumber("P-", client);
              }
              await client.query(
                `INSERT INTO challans
                (product_id, batch_id, challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, stock_category, is_printed, is_built, is_cancelled)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'Pending', CURRENT_DATE, $10, $11, FALSE, FALSE, FALSE)`,
                [
                  sale.product_id || null,
                  sale.batch_id || null,
                  pChallanNum,
                  id,
                  sale.customer,
                  sale.client_phone,
                  sale.product,
                  sale.batch_no,
                  targetPendingPQty,
                  sale.remarks || "",
                  sale.stock_category,
                ],
              );
            }
          }
        }
      }

      // Partial State: lock customer, product. Adjust only uncancelled pending difference; never re-restore cancelled_qty.
      if (
        sale.status !== "Cancelled" &&
        deliveredQty > 0 &&
        deliveredQty < activeOrderedTotal
      ) {
        const isTryingToEditLocked =
          (req.body.customer !== undefined &&
            req.body.customer !== sale.customer) ||
          (req.body.clientName !== undefined &&
            req.body.clientName !== sale.customer) ||
          (req.body.product !== undefined &&
            req.body.product !== sale.product) ||
          (req.body.productName !== undefined &&
            req.body.productName !== sale.product);

        if (isTryingToEditLocked) {
          const err = new Error(
            "Cannot edit customer or product on a partially delivered sale.",
          );
          err.statusCode = 400;
          throw err;
        }

        const newQty = newQtyFromBody;
        if (newQty !== null) {
          if (!Number.isFinite(newQty) || !Number.isInteger(newQty) || newQty <= 0) {
            const err = new Error(
              `Quantity must be a positive integer for ${sale.product}.`,
            );
            err.statusCode = 400;
            throw err;
          }
          if (newQty < deliveredQty) {
            const err = new Error(
              `Quantity cannot be reduced below the delivered quantity (${deliveredQty}).`,
            );
            err.statusCode = 400;
            throw err;
          }

          const oldPending = Math.max(
            0,
            Number(sale.ordered_qty || 0) - deliveredQty - existingCancelledQty,
          );
          const effectiveCancelledQty = Math.min(
            existingCancelledQty,
            Math.max(0, newQty - deliveredQty),
          );
          const newPending = Math.max(
            0,
            newQty - deliveredQty - effectiveCancelledQty,
          );
          const diff = newPending - oldPending;
          if (diff > 0) {
            await deductStock(
              sale.product,
              sale.batch_no,
              diff,
              sale.stock_category,
              client,
              {
                sourceType: "sale_amend_deduct",
                sourceId: id,
                batchId: sale.batch_id,
                productId: sale.product_id,
                notes: `Order ${sale.order_no || id} partial qty increase (+${diff})`,
                actor: saleActor,
              },
            );
          } else if (diff < 0) {
            await restoreStock(
              sale.product,
              sale.batch_no,
              Math.abs(diff),
              sale.stock_category,
              client,
              {
                sourceType: "sale_amend_restore",
                sourceId: id,
                batchId: sale.batch_id,
                productId: sale.product_id,
                notes: `Order ${sale.order_no || id} partial qty decrease (${diff})`,
                actor: saleActor,
              },
            );
          }

          updates.ordered_qty = newQty;
          updates.cancelled_qty = effectiveCancelledQty;
          updates.pending_qty = newPending;
          updates.status = newPending === 0 ? "Delivered" : "Partial";

          // Sync pending challans (P-draft) and active CH- delivery challans using updated newPending

          // --- FIX: Also update
          // any active (non-delivered) CH- delivery challan quantity
          // when the order pending quantity is reduced below what the CH- challan covers.
          const activeCHChallansPartial = await client.query(
            `SELECT * FROM challans 
             WHERE sales_id = $1 AND (challan_no LIKE 'CH-%' OR challan_no LIKE 'CH%') 
               AND is_cancelled = FALSE AND status != 'Delivered'
             ORDER BY created_at ASC, id ASC`,
            [id],
          );
          const activeCHQtyPartial = activeCHChallansPartial.rows.reduce(
            (sum, c) => sum + Number(c.quantity || 0),
            0,
          );
          if (activeCHQtyPartial > newPending) {
            let remainingCHQty = newPending;
            for (const chRow of activeCHChallansPartial.rows) {
              if (remainingCHQty > 0) {
                const allocate = Math.min(remainingCHQty, Number(chRow.quantity || 0));
                await client.query(
                  `UPDATE challans SET quantity = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
                  [allocate, chRow.id],
                );
                remainingCHQty -= allocate;
              } else {
                await client.query("DELETE FROM challans WHERE id = $1", [chRow.id]);
              }
            }
          }

          const pChallanRes = await client.query(
            "SELECT * FROM challans WHERE sales_id = $1 AND challan_no LIKE 'P-%' AND is_cancelled = FALSE AND status != 'Delivered' ORDER BY created_at ASC, id ASC",
            [id],
          );
          if (pChallanRes.rows.length > 0) {
            const pChallan = pChallanRes.rows[0];
            if (newPending > 0) {
              const pStatus = sale.status === "Confirmed" ? "Confirmed" : pChallan.status;
              await client.query(
                "UPDATE challans SET quantity = $1, status = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3",
                [newPending, pStatus, pChallan.id],
              );
              for (let k = 1; k < pChallanRes.rows.length; k++) {
                await client.query("DELETE FROM challans WHERE id = $1", [
                  pChallanRes.rows[k].id,
                ]);
              }
            } else {
              for (const pRow of pChallanRes.rows) {
                await client.query("DELETE FROM challans WHERE id = $1", [
                  pRow.id,
                ]);
              }
            }
          } else if (newPending > 0) {
            const existingCH = await client.query(
              "SELECT challan_no FROM challans WHERE sales_id = $1 AND (challan_no LIKE 'CH-%' OR challan_no LIKE 'CH%') AND is_cancelled = FALSE ORDER BY id ASC LIMIT 1",
              [id],
            );
            const pChallanNum =
              existingCH.rows.length > 0
                ? existingCH.rows[0].challan_no.replace(/^CH-?/, "P-")
                : await getNextChallanNumber("P-", client);
            const initialPStatus = sale.status === "Confirmed" ? "Confirmed" : "Pending";
            await client.query(
              `INSERT INTO challans
              (challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, stock_category, is_printed, is_built, is_cancelled)
              VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_DATE, $9, $10, FALSE, FALSE, FALSE)`,
              [
                pChallanNum,
                id,
                sale.customer,
                sale.client_phone,
                sale.product,
                sale.batch_no,
                newPending,
                initialPStatus,
                sale.remarks || "",
                sale.stock_category,
              ],
            );
          }
        }
      }

      // Pending State (delivered_qty === 0): allow edits while respecting cancelled_qty
      let isInventoryChanged = false;
      if (sale.status !== "Cancelled" && deliveredQty === 0) {
        const newQty =
          req.body.ordered_qty !== undefined
            ? Number(req.body.ordered_qty)
            : req.body.quantity !== undefined
              ? Number(req.body.quantity)
              : null;
        const newProduct =
          req.body.product !== undefined
            ? req.body.product
            : req.body.productName !== undefined
              ? req.body.productName
              : null;
        const newBatchNo =
          req.body.batch_no !== undefined
            ? req.body.batch_no
            : req.body.batchNo !== undefined
              ? req.body.batchNo
              : null;
        const newStockCategory =
          req.body.stock_category !== undefined
            ? req.body.stock_category
            : req.body.stockCategory !== undefined
              ? req.body.stockCategory
              : null;

        if (
          (newQty !== null && newQty !== Number(sale.ordered_qty)) ||
          (newProduct !== null && newProduct !== sale.product) ||
          (newBatchNo !== null && newBatchNo !== sale.batch_no) ||
          (newStockCategory !== null &&
            newStockCategory !== sale.stock_category)
        ) {
          isInventoryChanged = true;
        }

        if (newQty !== null) {
          const effectiveCancelledQty = Math.min(
            existingCancelledQty,
            Math.max(0, newQty),
          );
          const computedPending = Math.max(0, newQty - effectiveCancelledQty);
          updates.ordered_qty = newQty;
          updates.cancelled_qty = effectiveCancelledQty;
          updates.pending_qty = computedPending;
          if (computedPending === 0 && effectiveCancelledQty > 0) {
            updates.status = "Cancelled";
          } else if (
            sale.status === "Confirmed" ||
            sale.status === "Delivered" ||
            sale.status === "Partial"
          ) {
            updates.status = sale.status;
          } else {
            updates.status = "Pending";
          }
        }

        const newCustomer =
          req.body.customer !== undefined
            ? req.body.customer
            : req.body.clientName;
        if (newCustomer !== undefined) updates.customer = newCustomer;

        if (newProduct !== null) updates.product = newProduct;

        if (isInventoryChanged) {
          const finalQty =
            updates.ordered_qty !== undefined
              ? updates.ordered_qty
              : Number(sale.ordered_qty);
          const finalCancelled =
            updates.cancelled_qty !== undefined
              ? updates.cancelled_qty
              : existingCancelledQty;
          const oldActivePending = Math.max(
            0,
            Number(sale.ordered_qty || 0) - existingCancelledQty,
          );
          const finalActivePending = Math.max(0, finalQty - finalCancelled);
          const finalProd =
            updates.product !== undefined ? updates.product : sale.product;
          const rawBatch =
            req.body.batch_no !== undefined
              ? req.body.batch_no
              : req.body.batchNo !== undefined
                ? req.body.batchNo
                : sale.batch_no;
          const finalBatch = isBatchSpecified(rawBatch)
            ? String(rawBatch).trim()
            : null;
          const finalStockCat =
            req.body.stock_category !== undefined
              ? req.body.stock_category
              : req.body.stockCategory !== undefined
                ? req.body.stockCategory
                : sale.stock_category;

          // 1. Revert ONLY uncancelled active pending stock (never double-restore cancelled_qty)
          if (oldActivePending > 0) {
            await restoreStock(
              sale.product,
              sale.batch_no,
              oldActivePending,
              sale.stock_category,
              client,
              {
                sourceType: "sale_amend_restore",
                sourceId: id,
                batchId: sale.batch_id,
                productId: sale.product_id,
                notes: `Order ${sale.order_no || id} pending edit revert`,
                actor: saleActor,
              },
            );
          }

          // 2. Deduct new active pending stock
          let actualBatchNo = finalBatch || sale.batch_no || null;
          if (finalActivePending > 0) {
            actualBatchNo = await deductStock(
              finalProd,
              finalBatch,
              finalActivePending,
              finalStockCat,
              client,
              {
                sourceType: "sale_amend_deduct",
                sourceId: id,
                batchId: finalProd === sale.product && finalBatch === sale.batch_no ? sale.batch_id : null,
                notes: `Order ${sale.order_no || id} pending edit apply`,
                actor: saleActor,
              },
            );
          }
          updates.batch_no = actualBatchNo || finalBatch || null;

          // 3. Sync and distribute remaining active pending quantity across active challans for this sale item
          const finalCustomer =
            updates.customer !== undefined ? updates.customer : sale.customer;
          const finalClientPhone =
            req.body.client_phone !== undefined
              ? req.body.client_phone
              : req.body.clientPhone !== undefined
                ? req.body.clientPhone
                : sale.client_phone;
          const finalRemarks =
            req.body.remarks !== undefined
              ? req.body.remarks
              : req.body.narration !== undefined
                ? req.body.narration
                : sale.remarks;

          const activeChallans = await client.query(
            "SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE ORDER BY created_at ASC",
            [id],
          );

          if (activeChallans.rows.length > 0) {
            const chChallans = activeChallans.rows.filter(
              (c) =>
                c.challan_no.startsWith("CH-") ||
                c.challan_no.startsWith("CH") ||
                c.status === "Confirmed",
            );
            const pDraftChallans = activeChallans.rows.filter(
              (c) => c.challan_no.startsWith("P-") && c.status === "Pending",
            );

            let remainingQty = finalActivePending;

            // 1. Allocate quantity to main delivery / confirmed challans first
            for (const ch of chChallans) {
              const allocatedQty = Math.min(
                remainingQty,
                Number(ch.quantity || 0) || remainingQty,
              );
              remainingQty = Math.max(0, remainingQty - allocatedQty);

              if (allocatedQty > 0) {
                await client.query(
                  `UPDATE challans
                   SET customer = $1, client_phone = $2, product = $3, batch_no = $4, quantity = $5, stock_category = $6, notes = $7
                   WHERE id = $8`,
                  [
                    finalCustomer,
                    finalClientPhone,
                    finalProd,
                    actualBatchNo,
                    allocatedQty,
                    finalStockCat,
                    finalRemarks || "",
                    ch.id,
                  ],
                );
              } else {
                await client.query("DELETE FROM challans WHERE id = $1", [ch.id]);
              }
            }

            // 2. Assign remaining unhandled pending quantity to draft P- challan
            if (pDraftChallans.length > 0) {
              for (const pCh of pDraftChallans) {
                if (remainingQty > 0) {
                  await client.query(
                    `UPDATE challans 
                     SET customer = $1, client_phone = $2, product = $3, batch_no = $4, quantity = $5, stock_category = $6, notes = $7 
                     WHERE id = $8`,
                    [
                      finalCustomer,
                      finalClientPhone,
                      finalProd,
                      actualBatchNo,
                      remainingQty,
                      finalStockCat,
                      finalRemarks || "",
                      pCh.id,
                    ],
                  );
                  remainingQty = 0;
                } else {
                  await client.query("DELETE FROM challans WHERE id = $1", [
                    pCh.id,
                  ]);
                }
              }
            } else if (remainingQty > 0) {
              const existingCH = await client.query(
                "SELECT challan_no FROM challans WHERE sales_id = $1 AND (challan_no LIKE 'CH-%' OR challan_no LIKE 'CH%') AND is_cancelled = FALSE ORDER BY id ASC LIMIT 1",
                [id],
              );
              const pChallanNum =
                existingCH.rows.length > 0
                  ? existingCH.rows[0].challan_no.replace(/^CH-?/, "P-")
                  : await getNextChallanNumber("P-", client);
              await client.query(
                `INSERT INTO challans 
                (challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, stock_category, is_printed, is_built, is_cancelled) 
                VALUES ($1, $2, $3, $4, $5, $6, $7, 'Pending', CURRENT_DATE, $8, $9, FALSE, FALSE, FALSE)`,
                [
                  pChallanNum,
                  id,
                  finalCustomer,
                  finalClientPhone,
                  finalProd,
                  actualBatchNo,
                  remainingQty,
                  finalRemarks || "",
                  finalStockCat,
                ],
              );
            }
          }
        }
      }

      // Fields editable in all states (except fully locked Delivered if they affect price/qty, but here they are safety checked)
      const finalCustomerPhone =
        req.body.client_phone !== undefined
          ? req.body.client_phone
          : req.body.clientPhone;
      if (finalCustomerPhone !== undefined)
        updates.client_phone = finalCustomerPhone;

      const finalRemarks =
        req.body.remarks !== undefined ? req.body.remarks : req.body.narration;
      if (finalRemarks !== undefined) updates.remarks = finalRemarks;

      if (req.body.category !== undefined) updates.category = req.body.category;
      if (
        req.body.stock_category !== undefined ||
        req.body.stockCategory !== undefined
      ) {
        const newStockCategory =
          req.body.stock_category !== undefined
            ? req.body.stock_category
            : req.body.stockCategory;
        if (deliveredQty > 0 || !isInventoryChanged) {
          updates.stock_category = newStockCategory;
        }
      }
      if (
        req.body.damage_qty !== undefined ||
        req.body.damageQty !== undefined
      ) {
        updates.damage_qty =
          req.body.damage_qty !== undefined
            ? req.body.damage_qty
            : req.body.damageQty;
      }
      if (req.body.batch_no !== undefined || req.body.batchNo !== undefined) {
        const newBatchNo =
          req.body.batch_no !== undefined
            ? req.body.batch_no
            : req.body.batchNo;
        if (deliveredQty > 0 || !isInventoryChanged) {
          updates.batch_no = newBatchNo;
        }
      }
      if (req.body.status !== undefined) {
        const activeChallanRes = await client.query(
          "SELECT status FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE ORDER BY created_at ASC LIMIT 1",
          [id],
        );
        const existingChallanStatus = activeChallanRes.rows[0]?.status;
        const currentEffectiveStatus = existingChallanStatus || sale.status;

        if (
          req.body.status !== "Pending" ||
          currentEffectiveStatus === "Pending"
        ) {
          updates.status = req.body.status;
        } else {
          updates.status = currentEffectiveStatus;
        }
      }
      if (
        req.body.estimated_delivery_date !== undefined ||
        req.body.estimatedDeliveryDate !== undefined
      ) {
        updates.estimated_delivery_date =
          req.body.estimated_delivery_date !== undefined
            ? req.body.estimated_delivery_date
            : req.body.estimatedDeliveryDate;
      }
      if (req.body.is_order !== undefined || req.body.isOrder !== undefined) {
        const isOrderVal = Boolean(
          req.body.is_order !== undefined
            ? req.body.is_order
            : req.body.isOrder,
        );
        updates.is_order = isOrderVal;
        await client.query(
          "UPDATE challans SET is_order = $1 WHERE sales_id = $2",
          [isOrderVal, id],
        );
      }

      // Sync client_phone, customer, or notes/remarks to challans if inventory didn't change but customer/phone/remarks did
      if (deliveredQty === 0 && !isInventoryChanged) {
        const finalCustomer =
          updates.customer !== undefined ? updates.customer : sale.customer;
        const finalClientPhone =
          updates.client_phone !== undefined
            ? updates.client_phone
            : sale.client_phone;
        const finalRemarks =
          updates.remarks !== undefined ? updates.remarks : sale.remarks;
        if (
          updates.customer !== undefined ||
          updates.client_phone !== undefined ||
          updates.remarks !== undefined
        ) {
          await client.query(
            "UPDATE challans SET customer = $1, client_phone = $2, notes = $3 WHERE sales_id = $4",
            [finalCustomer, finalClientPhone, finalRemarks || "", id],
          );
        }
      }

      // Recalculate total price
      const finalOrderedQty =
        updates.ordered_qty !== undefined
          ? updates.ordered_qty
          : Number(sale.ordered_qty);
      const finalRate = Number(sale.rate || 0);
      updates.total_price = finalOrderedQty * finalRate;

      if (Object.keys(updates).length > 0) {
        const setClause = Object.keys(updates)
          .map((key, i) => `"${key}" = $${i + 1}`)
          .join(", ");
        const values = Object.values(updates);
        const result = await client.query(
          `UPDATE sales SET ${setClause}, updated_at = CURRENT_TIMESTAMP WHERE id = $${values.length + 1} RETURNING *`,
          [...values, id],
        );
        return { updated: result.rows[0], oldSale: sale };
      } else {
        return { updated: sale, oldSale: sale };
      }
    });

    await logAudit(req, {
      module: "sales",
      action: "UPDATE",
      entityType: "sale",
      entityId: updatedSale.updated.id,
      entityName: `${updatedSale.updated.order_no || ""} - ${updatedSale.updated.customer || ""} (${updatedSale.updated.product || ""})`.trim(),
      summary: `Updated sale ${updatedSale.updated.order_no || ""}: ${updatedSale.updated.product} for ${updatedSale.updated.customer}`,
      oldData: updatedSale.oldSale,
      newData: updatedSale.updated,
    });

    res.json(updatedSale.updated);
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/sales/:id", async (req, res) => {
  const { id } = req.params;
  try {
    const deleteSaleActor = resolveActor(req);
    let deletedSale = null;
    await db.withTransaction(async (client) => {
      const existingSaleRes = await client.query(
        "SELECT * FROM sales WHERE id = $1 FOR UPDATE",
        [id],
      );
      if (existingSaleRes.rows.length === 0) return;
      deletedSale = existingSaleRes.rows[0];
      // Lock all associated challans first
      const allSaleChallansRes = await client.query(
        "SELECT * FROM challans WHERE sales_id = $1 ORDER BY id ASC FOR UPDATE",
        [id],
      );
      const allSaleChallanIds = allSaleChallansRes.rows.map((c) => c.id);
      const linkedReturnCheck = await client.query(
        `SELECT 1 FROM sales_returns
         WHERE sales_id = $1 OR ($2::uuid[] <> '{}'::uuid[] AND challan_id = ANY($2::uuid[]))
         LIMIT 1`,
        [id, allSaleChallanIds],
      );
      let hasAllocatedReturns = false;
      if (await hasReturnAllocationsTable(client)) {
        const allocCheck = await client.query(
          `SELECT 1 FROM sales_return_allocations
           WHERE sales_id = $1 OR ($2::uuid[] <> '{}'::uuid[] AND challan_id = ANY($2::uuid[]))
           LIMIT 1`,
          [id, allSaleChallanIds],
        );
        hasAllocatedReturns = allocCheck.rows.length > 0;
      }
      if (linkedReturnCheck.rows.length > 0 || hasAllocatedReturns) {
        const err = new Error(
          "Cannot permanently delete a sales order that has linked or allocated sales returns; use Cancel Order instead to preserve return history.",
        );
        err.statusCode = 409;
        throw err;
      }

      const activeChallansToRestore = allSaleChallansRes.rows.filter(
        (c) => !c.is_cancelled && c.status !== "Cancelled",
      );
      const deleteTrack = createCancelReturnTracker();
      for (const item of activeChallansToRestore) {
        const stockCategory = item.stock_category || "Available";
        const { restoreQty } = await computeChallanCancelRestoration(
          client,
          item,
          deleteTrack,
        );

        if (restoreQty > 0) {
          await restoreStock(
            item.product,
            item.batch_no || "0",
            restoreQty,
            stockCategory,
            client,
            {
              sourceType: "sale_delete_restore",
              sourceId: id,
              idempotencyPrefix: `sale_delete:${item.id}`,
              batchId: item.batch_id,
              productId: item.product_id,
              effectiveDate: getIstDateString(),
              notes: `Deleted sale ${deletedSale.order_no || id} (Challan: ${item.challan_no || item.id})`,
              actor: deleteSaleActor,
            },
          );
        }
      }

      // Delete associated challans first
      await client.query("DELETE FROM challans WHERE sales_id = $1", [id]);
      await client.query("DELETE FROM sales WHERE id = $1", [id]);
    });

    if (deletedSale) {
      await logAudit(req, {
        module: "sales",
        action: "DELETE",
        entityType: "sale",
        entityId: id,
        entityName: `${deletedSale.order_no || ""} - ${deletedSale.customer || ""} (${deletedSale.product || ""})`.trim(),
        summary: `Deleted sale ${deletedSale.order_no || ""}: ${deletedSale.ordered_qty} x ${deletedSale.product} for ${deletedSale.customer}`,
        oldData: deletedSale,
      });
    }

    res.json({ success: true });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// Confirm a sale (Pending → Confirmed) — also updates its pending challan status
app.put("/api/sales/:id/confirm", async (req, res) => {
  const { id } = req.params;
  try {
    let confirmedSale = null;
    await db.withTransaction(async (client) => {
      const saleRes = await client.query("SELECT * FROM sales WHERE id = $1 FOR UPDATE", [
        id,
      ]);
      if (saleRes.rows.length === 0) {
        const err = new Error("Sale not found");
        err.statusCode = 404;
        throw err;
      }
      const sale = saleRes.rows[0];
      confirmedSale = sale;
      if (sale.status !== "Pending") {
        const err = new Error(
          `Cannot confirm a sale with status: ${sale.status}`,
        );
        err.statusCode = 400;
        throw err;
      }
      await client.query(
        "UPDATE sales SET status = 'Confirmed', updated_at = CURRENT_TIMESTAMP WHERE id = $1",
        [id],
      );
      // Also update associated pending challans to Confirmed and refresh updated_at
      await client.query(
        "UPDATE challans SET status = 'Confirmed', updated_at = CURRENT_TIMESTAMP WHERE sales_id = $1 AND status = 'Pending' AND is_cancelled = FALSE",
        [id],
      );
    });
    if (confirmedSale) {
      await logAudit(req, {
        module: "sales",
        action: "CONFIRM",
        entityType: "sale",
        entityId: id,
        entityName: `${confirmedSale.order_no || ""} - ${confirmedSale.customer || ""} (${confirmedSale.product || ""})`.trim(),
        summary: `Confirmed sale ${confirmedSale.order_no || ""} for ${confirmedSale.customer}`,
        oldData: { status: confirmedSale.status },
        newData: { status: "Confirmed" },
      });
    }
    res.json({ success: true });
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("PUT /api/sales/:id/confirm error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// Shared transactional delivery validator & executor used across all delivery endpoints.
// Assumes caller has already locked `sale` (first) and `challan` (second) via FOR UPDATE.
async function validateAndDeliverChallan(
  client,
  sale,
  challan,
  { effectiveDeliveredAt = null, effectiveDeliveryDate = null } = {},
) {
  if (challan.is_cancelled || challan.status === "Cancelled") {
    const err = new Error("Cannot deliver a cancelled challan.");
    err.statusCode = 409;
    throw err;
  }

  if (challan.status === "Delivered") {
    const err = new Error("Challan is already delivered.");
    err.statusCode = 409;
    throw err;
  }

  if (challan.status !== "Pending" && challan.status !== "Confirmed") {
    const err = new Error("Challan is not in a deliverable state.");
    err.statusCode = 400;
    throw err;
  }

  if (!sale) {
    const err = new Error("Associated Sale record not found.");
    err.statusCode = 404;
    throw err;
  }

  if (sale.status === "Cancelled") {
    const err = new Error("Cannot deliver a challan for a cancelled sales order.");
    err.statusCode = 409;
    throw err;
  }

  const quantityToDeliver = Number(challan.quantity || 0);
  if (quantityToDeliver <= 0) {
    await client.query("DELETE FROM challans WHERE id = $1", [challan.id]);
    return { removedEmpty: true, challan, newStatus: sale.status };
  }

  // Revalidate eligible delivery quantity inside the transaction against authoritative
  // current sale & active challan rows (excluding this challan from otherActiveNonDeliveredQty).
  const allSaleChallansRes = await client.query(
    "SELECT id, challan_no, quantity, status, is_cancelled FROM challans WHERE sales_id = $1 ORDER BY created_at ASC, id ASC FOR UPDATE",
    [sale.id],
  );
  const activeChallans = allSaleChallansRes.rows.filter(
    (c) => !c.is_cancelled && c.status !== "Cancelled",
  );
  const deliveredInChallans = activeChallans
    .filter((c) => c.status === "Delivered")
    .reduce((sum, c) => sum + Number(c.quantity || 0), 0);
  const effectiveDeliveredQty = Math.max(
    Number(sale.delivered_qty || 0),
    deliveredInChallans,
  );
  const cancelledQty = Math.max(0, Number(sale.cancelled_qty || 0));
  const otherActiveNonDeliveredQty = activeChallans
    .filter(
      (c) => c.status !== "Delivered" && String(c.id) !== String(challan.id),
    )
    .reduce((sum, c) => sum + Number(c.quantity || 0), 0);

  const eligibleDeliveryQty = Math.max(
    0,
    Number(sale.ordered_qty || 0) -
      effectiveDeliveredQty -
      cancelledQty -
      otherActiveNonDeliveredQty,
  );

  if (quantityToDeliver > eligibleDeliveryQty) {
    const err = new Error(
      `Cannot deliver challan ${challan.challan_no || challan.id}: challan quantity (${quantityToDeliver}) exceeds currently eligible delivery quantity (${eligibleDeliveryQty}).`,
    );
    err.statusCode = 409;
    throw err;
  }

  const deliveredAtVal = effectiveDeliveredAt || new Date();
  const deliveryDateVal =
    effectiveDeliveryDate || getIstDateString(deliveredAtVal);

  await client.query(
    `UPDATE challans
     SET status = 'Delivered', batch_no = $1, delivered_at = $2, delivery_date = $3, updated_at = CURRENT_TIMESTAMP
     WHERE id = $4`,
    [challan.batch_no || "0", deliveredAtVal, deliveryDateVal, challan.id],
  );

  const delSumRes = await client.query(
    `SELECT COALESCE(SUM(quantity), 0) AS del_sum FROM challans WHERE sales_id = $1 AND status = 'Delivered' AND is_cancelled = FALSE`,
    [sale.id],
  );
  const newDeliveredQty = Number(delSumRes.rows[0].del_sum || 0);
  const newPendingQty = Math.max(
    0,
    Number(sale.ordered_qty || 0) - newDeliveredQty - cancelledQty,
  );
  const newStatus =
    newPendingQty === 0 && newDeliveredQty > 0
      ? cancelledQty > 0
        ? "Partial"
        : "Delivered"
      : newDeliveredQty > 0
        ? "Partial"
        : "Pending";

  await client.query(
    `UPDATE sales
     SET delivered_qty = $1, pending_qty = $2, status = $3, delivered_at = $4, updated_at = CURRENT_TIMESTAMP
     WHERE id = $5`,
    [newDeliveredQty, newPendingQty, newStatus, deliveredAtVal, sale.id],
  );

  return {
    removedEmpty: false,
    challan,
    newDeliveredQty,
    newPendingQty,
    newStatus,
    eligibleDeliveryQty,
  };
}

// Deliver a sale directly from the Sales page — deducts stock via its pending/confirmed challan
app.put("/api/sales/:id/deliver", async (req, res) => {
  const { id } = req.params;
  try {
    const result = await db.withTransaction(async (client) => {
      const saleRes = await client.query("SELECT * FROM sales WHERE id = $1 FOR UPDATE", [
        id,
      ]);
      if (saleRes.rows.length === 0) {
        const err = new Error("Sale not found");
        err.statusCode = 404;
        throw err;
      }
      const sale = saleRes.rows[0];

      if (sale.status === "Delivered" || sale.status === "Cancelled") {
        const err = new Error(`Sale is already ${sale.status}.`);
        err.statusCode = sale.status === "Cancelled" ? 409 : 400;
        throw err;
      }

      // Lock active challans, preferring CH-/Confirmed over Pending P-
      const challanRes = await client.query(
        `SELECT * FROM challans
         WHERE sales_id = $1 AND is_cancelled = FALSE AND status != 'Cancelled' AND status != 'Delivered'
         ORDER BY (CASE WHEN challan_no LIKE 'CH%' OR status = 'Confirmed' THEN 0 ELSE 1 END), created_at ASC, id ASC
         LIMIT 1
         FOR UPDATE`,
        [id],
      );

      if (challanRes.rows.length === 0) {
        const err = new Error(
          "No active challan found for this sale. Cannot deliver.",
        );
        err.statusCode = 404;
        throw err;
      }
      const challan = challanRes.rows[0];
      const deliveryOutcome = await validateAndDeliverChallan(client, sale, challan);

      return { success: true, status: deliveryOutcome.newStatus, sale };
    });

    await logAudit(req, {
      module: "sales",
      action: "DELIVER",
      entityType: "sale",
      entityId: id,
      entityName: `${result.sale.order_no || ""} - ${result.sale.customer || ""} (${result.sale.product || ""})`.trim(),
      summary: `Delivered sale ${result.sale.order_no || ""} for ${result.sale.customer} (${result.status})`,
      oldData: { status: result.sale.status },
      newData: { status: result.status },
    });

    res.json({ success: true, status: result.status });
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("PUT /api/orders/group error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.get("/api/sales-returns", async (req, res) => {
  try {
    const hasAllocTable = await hasReturnAllocationsTable(db);
    const hasCancelCols = await hasReturnCancellationColumns(db);
    const remExpr = hasCancelCols
      ? `CASE
           WHEN COALESCE(sr.status, 'Active') = 'Cancelled' THEN 0
           WHEN COALESCE(sr.return_type, 'independent') = 'independent'
           THEN GREATEST(0, COALESCE(sr.quantity, 0) - COALESCE(alloc.allocated_qty, 0))::int
           ELSE 0
         END AS remaining_independent_qty`
      : `CASE
           WHEN COALESCE(sr.return_type, 'independent') = 'independent'
           THEN GREATEST(0, COALESCE(sr.quantity, 0) - COALESCE(alloc.allocated_qty, 0))::int
           ELSE 0
         END AS remaining_independent_qty`;
    const noAllocRemExpr = hasCancelCols
      ? `CASE WHEN COALESCE(sr.status, 'Active') = 'Cancelled' THEN 0 WHEN COALESCE(sr.return_type, 'independent') = 'independent' THEN COALESCE(sr.quantity, 0)::int ELSE 0 END AS remaining_independent_qty`
      : `CASE WHEN COALESCE(sr.return_type, 'independent') = 'independent' THEN COALESCE(sr.quantity, 0)::int ELSE 0 END AS remaining_independent_qty`;

    if (!hasAllocTable) {
      const result = await db.query(
        `SELECT
           sr.*,
           0::int AS allocated_qty,
           ${noAllocRemExpr},
           '[]'::json AS allocations
         FROM sales_returns sr
         ORDER BY sr.receive_date DESC, sr.created_at DESC`,
      );
      return res.json(result.rows);
    }

    const result = await db.query(
      `SELECT
         sr.*,
         COALESCE(alloc.allocated_qty, 0)::int AS allocated_qty,
         ${remExpr},
         COALESCE(alloc.allocations, '[]'::json) AS allocations
       FROM sales_returns sr
       LEFT JOIN (
         SELECT
           sra.sales_return_id,
           COALESCE(SUM(sra.allocated_qty), 0)::int AS allocated_qty,
           JSON_AGG(
             JSON_BUILD_OBJECT(
               'id', sra.id,
               'salesReturnId', sra.sales_return_id,
               'salesId', sra.sales_id,
               'challanId', sra.challan_id,
               'challanNo', sra.challan_no,
               'orderNo', s.order_no,
               'allocatedQty', sra.allocated_qty,
               'notes', sra.notes,
               'allocatedBy', sra.allocated_by,
               'challanCancelled', COALESCE(c.is_cancelled, FALSE),
               'createdAt', sra.created_at
             ) ORDER BY sra.created_at ASC, sra.id ASC
           ) AS allocations
         FROM sales_return_allocations sra
         LEFT JOIN sales s ON s.id = sra.sales_id
         LEFT JOIN challans c ON c.id = sra.challan_id
         GROUP BY sra.sales_return_id
       ) alloc ON alloc.sales_return_id = sr.id
       ORDER BY sr.receive_date DESC, sr.created_at DESC`,
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/sales-returns", async (req, res) => {
  const {
    client_name,
    client_phone,
    price_category,
    receive_date,
    product_name,
    quantity,
    batch_no,
    notes,
    return_type,
    sales_id,
    challan_id,
    challan_no,
    idempotency_key,
    client_request_id,
  } = req.body;
  const qty = Number(quantity || 0);
  const idemKey =
    (idempotency_key && String(idempotency_key).trim()) ||
    (client_request_id && String(client_request_id).trim()) ||
    null;

  try {
    if (!Number.isFinite(qty) || qty <= 0) {
      const err = new Error("Return quantity must be greater than 0");
      err.statusCode = 400;
      throw err;
    }

    const srActor = resolveActor(req);
    let wasDeduplicated = false;
    const createdReturn = await db.withTransaction(async (client) => {
      if (idemKey) {
        const existingIdem = await client.query(
          "SELECT * FROM sales_returns WHERE idempotency_key = $1 FOR UPDATE",
          [idemKey],
        );
        if (existingIdem.rows.length > 0) {
          wasDeduplicated = true;
          return existingIdem.rows[0];
        }
      }

      const hasLinkRef = Boolean(challan_id || sales_id);
      if (return_type === "independent" && hasLinkRef) {
        const err = new Error(
          "Independent stock return cannot be linked to a sale or challan.",
        );
        err.statusCode = 400;
        throw err;
      }

      const isSalesLinked = return_type === "sales_linked" || hasLinkRef;
      let resolvedReturnType = isSalesLinked ? "sales_linked" : "independent";
      let targetChallan = null;
      let finalProductName = (product_name || "").trim();
      let finalBatchNo = (batch_no || "0").trim();
      let finalClientName = client_name;
      let finalClientPhone = client_phone;
      let restoreCategory = "Available";
      let batchIdentity;

      if (isSalesLinked) {
        // Canonical lock order: sales -> challans -> sales_returns -> sales_return_allocations -> batches
        if (!challan_id && !sales_id) {
          const err = new Error(
            "A sales-linked return requires a target challan_id or sales_id.",
          );
          err.statusCode = 400;
          throw err;
        }

        let discoveredSalesId = sales_id ? String(sales_id).trim() : null;
        if (challan_id) {
          const preChRes = await client.query(
            "SELECT id, sales_id FROM challans WHERE id = $1",
            [challan_id],
          );
          if (preChRes.rows.length === 0) {
            const err = new Error("Linked challan not found.");
            err.statusCode = 404;
            throw err;
          }
          if (preChRes.rows[0].sales_id) {
            discoveredSalesId = String(preChRes.rows[0].sales_id);
          }
        }

        let lockedSalesId = null;
        if (discoveredSalesId) {
          await client.query(
            "SELECT id FROM sales WHERE id = $1 FOR UPDATE",
            [discoveredSalesId],
          );
          lockedSalesId = discoveredSalesId;
        }

        if (challan_id) {
          const chRes = await client.query(
            "SELECT * FROM challans WHERE id = $1 FOR UPDATE",
            [challan_id],
          );
          if (chRes.rows.length === 0) {
            const err = new Error("Linked challan not found.");
            err.statusCode = 404;
            throw err;
          }
          targetChallan = chRes.rows[0];
        } else {
          const chListRes = await client.query(
            "SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE ORDER BY created_at ASC, id ASC FOR UPDATE",
            [sales_id],
          );
          if (chListRes.rows.length === 0) {
            const err = new Error(
              "No active challan found for the selected sale; cannot record sales-linked return.",
            );
            err.statusCode = 409;
            throw err;
          }
          if (chListRes.rows.length > 1) {
            const err = new Error(
              "Multiple active challans exist for this sale; please select the specific challan_id for this return.",
            );
            err.statusCode = 409;
            throw err;
          }
          targetChallan = chListRes.rows[0];
        }

        if (targetChallan.sales_id && String(targetChallan.sales_id) !== lockedSalesId) {
          await client.query(
            "SELECT id FROM sales WHERE id = $1 FOR UPDATE",
            [targetChallan.sales_id],
          );
        }

        if (targetChallan.is_cancelled || targetChallan.status === "Cancelled") {
          const err = new Error(
            `Challan ${targetChallan.challan_no} is already cancelled; record an Independent stock return instead.`,
          );
          err.statusCode = 409;
          throw err;
        }

        if (
          finalProductName &&
          finalProductName.toLowerCase() !==
            (targetChallan.product || "").trim().toLowerCase()
        ) {
          const err = new Error(
            `Return product "${finalProductName}" does not match challan ${targetChallan.challan_no} product "${targetChallan.product}".`,
          );
          err.statusCode = 400;
          throw err;
        }

        const normTargetBatch = (targetChallan.batch_no || "0").trim().toLowerCase();
        if (
          batch_no !== undefined &&
          batch_no !== null &&
          String(batch_no).trim() !== "" &&
          String(batch_no).trim().toLowerCase() !== normTargetBatch
        ) {
          const err = new Error(
            `Return batch "${batch_no}" does not match challan ${targetChallan.challan_no} batch "${targetChallan.batch_no || "0"}".`,
          );
          err.statusCode = 400;
          throw err;
        }

        finalProductName = targetChallan.product;
        finalBatchNo = (targetChallan.batch_no || "0").trim();
        finalClientName = finalClientName || targetChallan.customer;
        finalClientPhone =
          finalClientPhone !== undefined
            ? finalClientPhone
            : targetChallan.client_phone;
        restoreCategory = targetChallan.stock_category || "Available";

        const activeSrCond = (await hasReturnCancellationColumns(client))
          ? "AND COALESCE(status, 'Active') != 'Cancelled'"
          : "";
        const existingRetRes = await client.query(
          `SELECT id, quantity FROM sales_returns
           WHERE challan_id = $1 AND return_type = 'sales_linked' ${activeSrCond}
           ORDER BY id ASC FOR UPDATE`,
          [targetChallan.id],
        );
        let alreadyAllocated = 0;
        if (await hasReturnAllocationsTable(client)) {
          const existingAllocRes = await client.query(
            `SELECT id, allocated_qty FROM sales_return_allocations
             WHERE challan_id = $1
             ORDER BY id ASC FOR UPDATE`,
            [targetChallan.id],
          );
          alreadyAllocated = existingAllocRes.rows.reduce(
            (sum, r) => sum + Number(r.allocated_qty || 0),
            0,
          );
        }
        const alreadyReturned =
          existingRetRes.rows.reduce(
            (sum, r) => sum + Number(r.quantity || 0),
            0,
          ) + alreadyAllocated;
        const remainingReturnable = Math.max(
          0,
          Number(targetChallan.quantity || 0) - alreadyReturned,
        );
        if (qty > remainingReturnable) {
          const err = new Error(
            `Return quantity (${qty}) exceeds remaining returnable quantity (${remainingReturnable}) for challan ${targetChallan.challan_no}.`,
          );
          err.statusCode = 409;
          throw err;
        }

        batchIdentity =
          targetChallan.product_id && targetChallan.batch_id
            ? {
                productId: targetChallan.product_id,
                batchId: targetChallan.batch_id,
              }
            : await resolveBatchIdentity(finalProductName, finalBatchNo, client);
      } else {
        batchIdentity = await resolveBatchIdentity(
          finalProductName,
          finalBatchNo,
          client,
        );
      }

      const preReturnId = uid();

      await restoreStock(
        finalProductName,
        finalBatchNo,
        qty,
        restoreCategory,
        client,
        {
          sourceType: "sales_return",
          sourceId: preReturnId,
          idempotencyPrefix: `sales_return:${preReturnId}`,
          batchId: batchIdentity.batchId,
          productId: batchIdentity.productId,
          effectiveDate: receive_date || null,
          notes:
            resolvedReturnType === "sales_linked" && targetChallan
              ? `Sales return for ${targetChallan.challan_no} from ${finalClientName || "Client"}`
              : `Independent stock return from ${finalClientName || "Client"}`,
          actor: srActor,
        },
      );

      const result = await client.query(
        `INSERT INTO sales_returns
         (id, product_id, batch_id, sales_id, challan_id, challan_no, return_type, idempotency_key, client_name, client_phone, price_category, receive_date, product_name, quantity, batch_no, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         RETURNING *`,
        [
          preReturnId,
          batchIdentity.productId,
          batchIdentity.batchId,
          targetChallan ? targetChallan.sales_id || null : null,
          targetChallan ? targetChallan.id : null,
          targetChallan ? targetChallan.challan_no : challan_no || null,
          resolvedReturnType,
          idemKey,
          finalClientName,
          finalClientPhone,
          price_category,
          receive_date,
          finalProductName,
          qty,
          targetChallan ? targetChallan.batch_no || null : batch_no || null,
          notes || null,
        ],
      );

      return result.rows[0];
    });

    if (!wasDeduplicated) {
      await logAudit(req, {
        module: "sales_returns",
        action: "CREATE",
        entityType: "sales_return",
        entityId: createdReturn.id,
        entityName: `${createdReturn.client_name || ""} - ${createdReturn.product_name || ""}`.trim(),
        summary: `Created ${createdReturn.return_type} return: ${createdReturn.quantity} x ${createdReturn.product_name} from ${createdReturn.client_name}${createdReturn.challan_no ? ` (${createdReturn.challan_no})` : ""}`,
        newData: createdReturn,
      });
    }

    res.json(createdReturn);
  } catch (err) {
    return sendSalesReturnError(res, "POST /api/sales-returns", err);
  }
});

app.put("/api/sales-returns/:id", async (req, res) => {
  const { id } = req.params;
  const {
    client_name,
    client_phone,
    price_category,
    receive_date,
    product_id,
    product_name,
    quantity,
    batch_no,
    batch_id,
    notes,
    return_type,
    challan_id,
    sales_id,
    edit_idempotency_key,
  } = req.body;
  const newQty = Number(quantity);

  try {
    if (!isValidUuid(id)) {
      const err = new Error("Invalid sales return ID");
      err.statusCode = 400;
      throw err;
    }
    if (!Number.isInteger(newQty) || newQty <= 0) {
      const err = new Error("Return quantity must be a positive whole number");
      err.statusCode = 400;
      throw err;
    }
    if (product_id !== undefined && product_id !== null && String(product_id).trim() !== "" && !isValidUuid(String(product_id))) {
      const err = new Error("Invalid product_id");
      err.statusCode = 400;
      throw err;
    }
    if (challan_id !== undefined && challan_id !== null && String(challan_id).trim() !== "" && !isValidUuid(String(challan_id))) {
      const err = new Error("Invalid challan_id");
      err.statusCode = 400;
      throw err;
    }
    if (sales_id !== undefined && sales_id !== null && String(sales_id).trim() !== "" && !isValidUuid(String(sales_id))) {
      const err = new Error("Invalid sales_id");
      err.statusCode = 400;
      throw err;
    }
    if (batch_id !== undefined && batch_id !== null && String(batch_id).trim() !== "" && !isValidUuid(String(batch_id))) {
      const err = new Error("Invalid batch_id");
      err.statusCode = 400;
      throw err;
    }

    const cleanEditKey =
      typeof edit_idempotency_key === "string" && edit_idempotency_key.trim()
        ? edit_idempotency_key.trim()
        : null;

    const srEditActor = resolveActor(req);
    const updatedReturn = await db.withTransaction(async (client) => {
      // 0. Check idempotent replay for double-submit / retry protection
      if (cleanEditKey) {
        const replayCheck = await client.query(
          `SELECT 1 FROM stock_movements
           WHERE idempotency_key LIKE $1 AND source_id = $2
           LIMIT 1`,
          [`sales_return_edit:${cleanEditKey}:%`, String(id)],
        );
        if (replayCheck.rows.length > 0) {
          const currentRes = await client.query(
            "SELECT * FROM sales_returns WHERE id = $1",
            [id],
          );
          if (currentRes.rows.length > 0) {
            return {
              updated: currentRes.rows[0],
              oldReturn: currentRes.rows[0],
              idempotentReplay: true,
            };
          }
        }
      }

      // 0b. Discover referenced sales & challan rows and acquire locks in canonical order:
      // sales -> challans -> sales_returns -> sales_return_allocations -> batches
      const preMetaRes = await client.query(
        `SELECT id, challan_id, sales_id FROM sales_returns WHERE id = $1`,
        [id],
      );
      if (preMetaRes.rows.length === 0) {
        const err = new Error("Sales return not found");
        err.statusCode = 404;
        throw err;
      }
      const preMeta = preMetaRes.rows[0];
      const hasAllocTable = await hasReturnAllocationsTable(client);
      const allocMetaRows = hasAllocTable
        ? (
            await client.query(
              `SELECT challan_id, sales_id FROM sales_return_allocations WHERE sales_return_id = $1`,
              [id],
            )
          ).rows
        : [];

      const candidateChallanIds = Array.from(
        new Set(
          [
            preMeta.challan_id,
            challan_id && String(challan_id).trim() ? String(challan_id).trim() : null,
            ...allocMetaRows.map((r) => r.challan_id),
          ].filter((v) => v && isValidUuid(String(v))),
        ),
      );
      let chLookupRows = [];
      if (candidateChallanIds.length > 0) {
        chLookupRows = (
          await client.query(
            `SELECT id, sales_id FROM challans WHERE id = ANY($1::uuid[])`,
            [candidateChallanIds],
          )
        ).rows;
      }
      const reqSalesUuid =
        sales_id && String(sales_id).trim() && isValidUuid(String(sales_id).trim())
          ? String(sales_id).trim()
          : null;
      const candidateSalesIds = Array.from(
        new Set(
          [
            preMeta.sales_id,
            reqSalesUuid,
            ...allocMetaRows.map((r) => r.sales_id),
            ...chLookupRows.map((r) => r.sales_id),
          ]
            .filter((v) => v && isValidUuid(String(v)))
            .map(String),
        ),
      ).sort();

      if (candidateSalesIds.length > 0) {
        await client.query(
          `SELECT id FROM sales WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`,
          [candidateSalesIds],
        );
      }

      const challanLockIds = new Set(candidateChallanIds.map(String));
      if (reqSalesUuid) {
        const extraChRes = await client.query(
          `SELECT id FROM challans WHERE sales_id = $1::uuid`,
          [reqSalesUuid],
        );
        for (const r of extraChRes.rows) {
          if (r.id) challanLockIds.add(String(r.id));
        }
      }
      const sortedChallanIds = Array.from(challanLockIds).sort();
      if (sortedChallanIds.length > 0) {
        await client.query(
          `SELECT id FROM challans WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`,
          [sortedChallanIds],
        );
      }

      // 1. Fetch & lock existing return record
      const existingRes = await client.query(
        "SELECT * FROM sales_returns WHERE id = $1 FOR UPDATE",
        [id],
      );
      if (existingRes.rows.length === 0) {
        const err = new Error("Sales return not found");
        err.statusCode = 404;
        throw err;
      }
      const oldReturn = existingRes.rows[0];
      if (oldReturn.status === "Cancelled") {
        const err = new Error(
          "Cancelled sales return cannot be edited.",
        );
        err.statusCode = 409;
        throw err;
      }
      const oldQty = Number(oldReturn.quantity || 0);
      const oldProduct = oldReturn.product_name;
      const oldBatch = isBatchSpecified(oldReturn.batch_no)
        ? String(oldReturn.batch_no).trim()
        : null;

      // Enforce approved immutability rule: product & batch cannot be changed via Edit Return.
      const normProdCmp = (v) => String(v || "").trim().toLowerCase();
      const normBatchCmp = (v) =>
        v !== undefined && v !== null && String(v).trim() !== ""
          ? String(v).trim().toLowerCase()
          : "0";
      if (
        (product_id !== undefined &&
          product_id !== null &&
          String(product_id).trim() !== "" &&
          oldReturn.product_id &&
          String(product_id).trim() !== String(oldReturn.product_id)) ||
        (product_name !== undefined &&
          normProdCmp(product_name) !== "" &&
          normProdCmp(product_name) !== normProdCmp(oldProduct)) ||
        (batch_id !== undefined &&
          batch_id !== null &&
          String(batch_id).trim() !== "" &&
          oldReturn.batch_id &&
          String(batch_id).trim() !== String(oldReturn.batch_id)) ||
        (batch_no !== undefined &&
          normBatchCmp(batch_no) !== normBatchCmp(oldBatch))
      ) {
        const err = new Error(
          "Product and batch cannot be changed on an existing sales return. Cancel this return and create a new return instead.",
        );
        err.statusCode = 409;
        throw err;
      }

      // Determine existing classification and updated linking state
      const isLegacyUnallocated =
        !oldReturn.challan_id &&
        (!oldReturn.return_type ||
          oldReturn.return_type === "legacy_unallocated");

      const targetReturnType =
        return_type !== undefined
          ? return_type
          : challan_id || sales_id
            ? "sales_linked"
            : oldReturn.return_type || "independent";

      const targetChallanId =
        targetReturnType === "sales_linked"
          ? challan_id !== undefined
            ? challan_id
            : oldReturn.challan_id
          : null;
      const targetSalesId =
        targetReturnType === "sales_linked"
          ? sales_id !== undefined
            ? sales_id
            : oldReturn.sales_id
          : null;

      // Guard independent returns that already have allocations in sales_return_allocations
      let existingAllocRows = [];
      if (await hasReturnAllocationsTable(client)) {
        const allocRes = await client.query(
          `SELECT sra.*, c.is_cancelled AS challan_is_cancelled, c.challan_no
           FROM sales_return_allocations sra
           LEFT JOIN challans c ON c.id = sra.challan_id
           WHERE sra.sales_return_id = $1
           ORDER BY sra.id ASC FOR UPDATE OF sra`,
          [id],
        );
        existingAllocRows = allocRes.rows;
        if (existingAllocRows.length > 0) {
          const allocatedTotal = existingAllocRows.reduce(
            (sum, r) => sum + Number(r.allocated_qty || 0),
            0,
          );
          const anyAllocCancelled = existingAllocRows.some(
            (r) => Boolean(r.challan_is_cancelled),
          );
          const normReqBatch =
            batch_no !== undefined
              ? String(batch_no || "0").trim().toLowerCase()
              : String(oldBatch || "0").trim().toLowerCase();
          const normReqProd =
            product_name !== undefined
              ? String(product_name).trim().toLowerCase()
              : String(oldProduct || "").trim().toLowerCase();

          if (targetReturnType !== "independent") {
            const err = new Error(
              `Cannot change return type because ${allocatedTotal} unit(s) of this return are already allocated to sales/challan(s).`,
            );
            err.statusCode = 409;
            throw err;
          }
          if (
            normReqProd !== String(oldProduct || "").trim().toLowerCase() ||
            normReqBatch !== String(oldBatch || "0").trim().toLowerCase()
          ) {
            const err = new Error(
              `Cannot change product or batch on a sales return that already has ${allocatedTotal} allocated unit(s).`,
            );
            err.statusCode = 409;
            throw err;
          }
          if (anyAllocCancelled && Number(newQty) !== Number(oldQty)) {
            const err = new Error(
              `Cannot modify return quantity (${oldQty} -> ${newQty}) because allocated challan(s) have already been cancelled.`,
            );
            err.statusCode = 409;
            throw err;
          }
          if (Number(newQty) < allocatedTotal) {
            const err = new Error(
              `Cannot reduce return quantity (${newQty}) below already allocated quantity (${allocatedTotal}).`,
            );
            err.statusCode = 409;
            throw err;
          }
        }
      }

      // Lock old challan if previously linked and forbid modifying/unlinking/reassigning once cancelled
      let oldChallanRecord = null;
      if (oldReturn.challan_id) {
        const oldChRes = await client.query(
          "SELECT * FROM challans WHERE id = $1 FOR UPDATE",
          [oldReturn.challan_id],
        );
        oldChallanRecord = oldChRes.rows[0] || null;
        const oldChCancelled = Boolean(
          oldChallanRecord &&
            (oldChallanRecord.is_cancelled ||
              oldChallanRecord.status === "Cancelled"),
        );
        if (
          oldChCancelled &&
          (targetReturnType !== "sales_linked" ||
            String(targetChallanId || "") !== String(oldReturn.challan_id) ||
            (sales_id !== undefined &&
              sales_id !== null &&
              String(sales_id) !== String(oldReturn.sales_id || "")) ||
            newQty !== oldQty ||
            (product_name !== undefined &&
              String(product_name).trim().toLowerCase() !==
                String(oldProduct || "").trim().toLowerCase()) ||
            (batch_no !== undefined &&
              String(batch_no || "0").trim().toLowerCase() !==
                String(oldBatch || "0").trim().toLowerCase()))
        ) {
          const err = new Error(
            `Cannot modify quantity, product/batch, or reassignment of a sales return already linked to cancelled challan ${oldChallanRecord.challan_no}.`,
          );
          err.statusCode = 409;
          throw err;
        }
      }

      let targetChallan = null;
      if (targetReturnType === "sales_linked") {
        if (targetChallanId) {
          const chRes = await client.query(
            "SELECT * FROM challans WHERE id = $1 FOR UPDATE",
            [targetChallanId],
          );
          if (chRes.rows.length === 0) {
            const err = new Error("Target linked challan not found.");
            err.statusCode = 404;
            throw err;
          }
          targetChallan = chRes.rows[0];
        } else if (targetSalesId) {
          const chRes = await client.query(
            "SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE ORDER BY created_at ASC, id ASC FOR UPDATE",
            [targetSalesId],
          );
          if (chRes.rows.length !== 1) {
            const err = new Error(
              "Please specify a single active challan_id for a sales-linked return.",
            );
            err.statusCode = 409;
            throw err;
          }
          targetChallan = chRes.rows[0];
        } else {
          const err = new Error(
            "Sales-linked return requires a valid challan_id.",
          );
          err.statusCode = 400;
          throw err;
        }

        let targetParentSale = null;
        if (targetChallan.sales_id) {
          const sRes = await client.query(
            "SELECT id, order_no, status FROM sales WHERE id = $1 FOR UPDATE",
            [targetChallan.sales_id],
          );
          targetParentSale = sRes.rows[0] || null;
        }

        const isTargetChallanCancelled = Boolean(
          targetChallan.is_cancelled ||
            targetChallan.status === "Cancelled" ||
            targetParentSale?.status === "Cancelled",
        );

        if (isTargetChallanCancelled) {
          const isResolvingLegacyToCancelled =
            isLegacyUnallocated && targetReturnType === "sales_linked";
          const isSameCancelledChallan =
            String(targetChallan.id) === String(oldReturn.challan_id || "");

          if (!isResolvingLegacyToCancelled && !isSameCancelledChallan) {
            const err = new Error(
              `Challan ${targetChallan.challan_no} is already cancelled.`,
            );
            err.statusCode = 409;
            throw err;
          }

          if (isResolvingLegacyToCancelled) {
            if (newQty !== oldQty) {
              const err = new Error(
                `Cannot change return quantity (${oldQty} -> ${newQty}) when linking a historical return to cancelled challan ${targetChallan.challan_no}.`,
              );
              err.statusCode = 409;
              throw err;
            }
            const sameClient =
              String(targetChallan.customer || "").trim().toLowerCase() ===
              String(oldReturn.client_name || "").trim().toLowerCase();
            const sameProd =
              String(targetChallan.product || "").trim().toLowerCase() ===
              String(oldProduct || "").trim().toLowerCase();
            const sameBatch =
              String(targetChallan.batch_no || "0").trim().toLowerCase() ===
              String(oldBatch || "0").trim().toLowerCase();
            if (!sameClient || !sameProd || !sameBatch) {
              const err = new Error(
                `Legacy return (${oldReturn.client_name} / ${oldProduct} / Batch ${oldBatch || "0"}) does not match cancelled challan ${targetChallan.challan_no} (${targetChallan.customer} / ${targetChallan.product} / Batch ${targetChallan.batch_no || "0"}).`,
              );
              err.statusCode = 400;
              throw err;
            }
          }
        }

        const activeSrCond = (await hasReturnCancellationColumns(client))
          ? "AND COALESCE(status, 'Active') != 'Cancelled'"
          : "";
        const otherRetRes = await client.query(
          `SELECT COALESCE(SUM(quantity), 0) AS qty
           FROM sales_returns
           WHERE challan_id = $1 AND return_type = 'sales_linked' AND id != $2 ${activeSrCond}`,
          [targetChallan.id, id],
        );
        if (
          normProdCmp(targetChallan.product) !== normProdCmp(oldProduct) ||
          normBatchCmp(targetChallan.batch_no) !== normBatchCmp(oldBatch)
        ) {
          const err = new Error(
            "Product and batch cannot be changed on an existing sales return. Cancel this return and create a new return instead.",
          );
          err.statusCode = 409;
          throw err;
        }
        let otherAllocated = 0;
        if (await hasReturnAllocationsTable(client)) {
          const otherAllocRes = await client.query(
            `SELECT COALESCE(SUM(allocated_qty), 0) AS qty
             FROM sales_return_allocations
             WHERE challan_id = $1`,
            [targetChallan.id],
          );
          otherAllocated = Number(otherAllocRes.rows[0]?.qty || 0);
        }
        const otherReturned =
          Number(otherRetRes.rows[0]?.qty || 0) + otherAllocated;
        const maxAllowed = Math.max(
          0,
          Number(targetChallan.quantity || 0) - otherReturned,
        );
        if (newQty > maxAllowed) {
          const err = new Error(
            `Return quantity (${newQty}) exceeds remaining returnable quantity (${maxAllowed}) for challan ${targetChallan.challan_no}.`,
          );
          err.statusCode = 409;
          throw err;
        }
      }

      const oldStockCategory = oldChallanRecord?.stock_category || "Available";
      const requestedBatchNo = targetChallan
        ? targetChallan.batch_no
        : batch_no !== undefined
          ? batch_no
          : oldReturn.batch_no;
      const requestedProduct = targetChallan
        ? targetChallan.product
        : product_name || oldProduct;
      const cleanReqBNo = String(requestedBatchNo || "0").trim() || "0";
      const newStockCategory = targetChallan?.stock_category || "Available";

      const isSameProdAndBatch =
        String(requestedProduct || "").trim().toLowerCase() ===
          String(oldProduct || "").trim().toLowerCase() &&
        cleanReqBNo.toLowerCase() ===
          String(oldBatch || "0").trim().toLowerCase();

      let finalProduct = requestedProduct;
      let finalBatchNo = requestedBatchNo;
      let cleanFinalBNo = cleanReqBNo;
      let batchIdentity;

      if (targetChallan && targetChallan.product_id && targetChallan.batch_id) {
        batchIdentity = {
          productId: targetChallan.product_id,
          batchId: targetChallan.batch_id,
        };
      } else if (!targetChallan && batch_id !== undefined && batch_id !== null && String(batch_id).trim() !== "") {
        const bRes = await client.query(
          `SELECT id, product_id, product_name, batch_number
           FROM batches WHERE id = $1 FOR UPDATE`,
          [String(batch_id).trim()],
        );
        if (bRes.rows.length === 0) {
          const err = new Error("Selected batch does not exist.");
          err.statusCode = 404;
          throw err;
        }
        const matchedBatch = bRes.rows[0];
        if (
          product_name !== undefined &&
          String(matchedBatch.product_name || "").trim().toLowerCase() !==
            String(product_name || "").trim().toLowerCase()
        ) {
          const err = new Error(
            `Selected batch does not belong to product "${product_name}".`,
          );
          err.statusCode = 400;
          throw err;
        }
        finalProduct = matchedBatch.product_name;
        finalBatchNo = matchedBatch.batch_number || "0";
        cleanFinalBNo = String(finalBatchNo).trim() || "0";
        batchIdentity = {
          productId: matchedBatch.product_id,
          batchId: matchedBatch.id,
        };
      } else if (!targetChallan && isSameProdAndBatch && oldReturn.batch_id) {
        batchIdentity = {
          productId: oldReturn.product_id,
          batchId: oldReturn.batch_id,
        };
      } else if (!targetChallan && !isSameProdAndBatch) {
        const matchingBatches = (
          await client.query(
            `SELECT id, product_id, product_name, batch_number
             FROM batches
             WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))
               AND LOWER(TRIM(COALESCE(NULLIF(batch_number, ''), '0'))) = LOWER(TRIM($2))
             ORDER BY id ASC`,
            [finalProduct, cleanFinalBNo],
          )
        ).rows;
        if (matchingBatches.length === 0) {
          const err = new Error(
            `Target product "${finalProduct}" / Batch "${cleanFinalBNo}" does not exist. Select an existing product and batch.`,
          );
          err.statusCode = 400;
          throw err;
        }
        if (matchingBatches.length > 1) {
          const err = new Error(
            `Multiple batches found for "${finalProduct}" / Batch "${cleanFinalBNo}". Please select the exact batch from suggestions.`,
          );
          err.statusCode = 409;
          throw err;
        }
        batchIdentity = {
          productId: matchingBatches[0].product_id,
          batchId: matchingBatches[0].id,
        };
      } else {
        batchIdentity = await resolveBatchIdentity(finalProduct, cleanFinalBNo, client);
      }

      const normDateOnly = (val) => {
        if (!val) return "";
        if (val instanceof Date && !Number.isNaN(val.getTime())) {
          return val.toISOString().slice(0, 10);
        }
        return String(val).trim().slice(0, 10);
      };
      const finalReceiveDate = receive_date || oldReturn.receive_date;
      const dateChanged =
        normDateOnly(finalReceiveDate) !== normDateOnly(oldReturn.receive_date);

      const isPhysicalChange =
        Number(newQty) !== Number(oldQty) ||
        String(finalProduct || "").trim().toLowerCase() !==
          String(oldProduct || "").trim().toLowerCase() ||
        cleanFinalBNo.toLowerCase() !==
          String(oldBatch || "0").trim().toLowerCase() ||
        String(newStockCategory || "Available").trim().toLowerCase() !==
          String(oldStockCategory || "Available").trim().toLowerCase();

      const baseMovRes = await client.query(
        `SELECT 1 FROM stock_movements
         WHERE source_type = 'sales_return' AND source_id = $1
         LIMIT 1`,
        [String(id)],
      );
      const hasBaseReturnMovement = baseMovRes.rows.length > 0;
      const requiresStockAdjustment =
        isPhysicalChange || (dateChanged && hasBaseReturnMovement);

      const revertNotes = dateChanged
        ? `Reverted sales return ${id} before edit (moved to ${normDateOnly(finalReceiveDate)}, Qty: ${newQty})`
        : `Reverted sales return ${id} before edit (updated Qty: ${newQty})`;

      // 2 & 3. Adjust stock ONLY if physical qty/product/batch/category changed or post-cutover date changed
      if (requiresStockAdjustment) {
        if (oldQty > 0) {
          await deductStock(oldProduct, oldBatch, oldQty, oldStockCategory, client, {
            sourceType: "sales_return_edit_revert",
            sourceId: id,
            idempotencyPrefix: cleanEditKey
              ? `sales_return_edit:${cleanEditKey}:rev`
              : null,
            batchId: oldReturn.batch_id,
            productId: oldReturn.product_id,
            effectiveDate: oldReturn.receive_date || null,
            notes: revertNotes,
            actor: srEditActor,
          });
        }

        if (newQty > 0) {
          await restoreStock(
            finalProduct,
            cleanFinalBNo,
            newQty,
            newStockCategory,
            client,
            {
              sourceType: "sales_return_edit_add",
              sourceId: id,
              idempotencyPrefix: cleanEditKey
                ? `sales_return_edit:${cleanEditKey}:add`
                : null,
              batchId: batchIdentity.batchId,
              productId: batchIdentity.productId,
              effectiveDate: finalReceiveDate || null,
              notes: `Updated sales return ${id}`,
              actor: srEditActor,
            },
          );
        }
      }

      // 4. Update the sales_returns table
      const result = await client.query(
        `UPDATE sales_returns
         SET product_id = $1, batch_id = $2, sales_id = $3, challan_id = $4, challan_no = $5, return_type = $6,
             client_name = $7, client_phone = $8, price_category = $9, receive_date = $10,
             product_name = $11, quantity = $12, batch_no = $13, notes = $14
         WHERE id = $15
         RETURNING *`,
        [
          batchIdentity.productId,
          batchIdentity.batchId,
          targetChallan ? targetChallan.sales_id || null : null,
          targetChallan ? targetChallan.id : null,
          targetChallan ? targetChallan.challan_no : null,
          targetReturnType,
          client_name || oldReturn.client_name,
          client_phone !== undefined ? client_phone : oldReturn.client_phone,
          price_category || oldReturn.price_category,
          finalReceiveDate,
          finalProduct,
          newQty,
          finalBatchNo || null,
          notes !== undefined ? notes : oldReturn.notes,
          id,
        ],
      );

      if (requiresStockAdjustment) {
        await resolveNegativeStock(finalProduct, client, {
          sourceId: id,
          actor: srEditActor,
        });
      }

      return { updated: result.rows[0], oldReturn, idempotentReplay: false };
    });

    if (!updatedReturn.idempotentReplay) {
      await logAudit(req, {
        module: "sales_returns",
        action: "UPDATE",
        entityType: "sales_return",
        entityId: updatedReturn.updated.id,
        entityName: `${updatedReturn.updated.client_name || ""} - ${updatedReturn.updated.product_name || ""}`.trim(),
        summary: `Updated sales return: ${updatedReturn.updated.quantity} x ${updatedReturn.updated.product_name} from ${updatedReturn.updated.client_name}`,
        oldData: updatedReturn.oldReturn,
        newData: updatedReturn.updated,
      });
    }

    res.json(updatedReturn.updated);
  } catch (err) {
    return sendSalesReturnError(res, "PUT /api/sales-returns/:id", err);
  }
});

app.delete("/api/sales-returns/:id", async (req, res) => {
  const { id } = req.params;
  try {
    if (!isValidUuid(id)) {
      const err = new Error("Invalid sales return ID");
      err.statusCode = 400;
      throw err;
    }
    const srDelActor = resolveActor(req);
    let deletedReturn = null;
    await db.withTransaction(async (client) => {
      const existingRes = await client.query(
        "SELECT * FROM sales_returns WHERE id = $1 FOR UPDATE",
        [id],
      );
      if (existingRes.rows.length === 0) {
        const err = new Error("Sales return not found");
        err.statusCode = 404;
        throw err;
      }
      const oldReturn = existingRes.rows[0];
      deletedReturn = oldReturn;

      if (oldReturn.status === "Cancelled") {
        const err = new Error(
          "Cancelled sales returns cannot be hard-deleted; cancellation history must be preserved.",
        );
        err.statusCode = 409;
        throw err;
      }

      if (await hasReturnAllocationsTable(client)) {
        const allocCheck = await client.query(
          `SELECT COUNT(*)::int AS alloc_count, COALESCE(SUM(allocated_qty), 0)::int AS allocated_total
           FROM sales_return_allocations
           WHERE sales_return_id = $1`,
          [id],
        );
        const allocCount = Number(allocCheck.rows[0]?.alloc_count || 0);
        const allocatedTotal = Number(allocCheck.rows[0]?.allocated_total || 0);
        if (allocatedTotal > 0 || allocCount > 0) {
          const err = new Error(
            `Cannot hard-delete sales return because ${allocatedTotal} unit(s) have allocation history.`,
          );
          err.statusCode = 409;
          throw err;
        }
      }

      const movHistoryCheck = await client.query(
        `SELECT 1 FROM stock_movements
         WHERE source_id = $1
           AND source_type IN ('sales_return', 'sales_return_edit_add', 'sales_return_edit_revert', 'sales_return_cancel_revert', 'sales_return_delete_revert')
         LIMIT 1`,
        [String(id)],
      );
      if (movHistoryCheck.rows.length > 0) {
        const err = new Error(
          "Cannot hard-delete a sales return that has stock movement history. Use Cancel Return to reverse stock safely while keeping audit history.",
        );
        err.statusCode = 409;
        throw err;
      }

      let revertStockCategory = "Available";
      if (oldReturn.challan_id) {
        const chRes = await client.query(
          "SELECT id, challan_no, is_cancelled, status, stock_category FROM challans WHERE id = $1 FOR UPDATE",
          [oldReturn.challan_id],
        );
        const linkedCh = chRes.rows[0];
        if (linkedCh && (linkedCh.is_cancelled || linkedCh.status === "Cancelled")) {
          const err = new Error(
            `Cannot delete a sales return whose linked challan (${linkedCh.challan_no}) is already cancelled.`,
          );
          err.statusCode = 409;
          throw err;
        }
        if (linkedCh?.stock_category) {
          revertStockCategory = linkedCh.stock_category;
        }
      }

      const oldQty = Number(oldReturn.quantity || 0);
      const oldProduct = oldReturn.product_name;
      const oldBatch = isBatchSpecified(oldReturn.batch_no)
        ? String(oldReturn.batch_no).trim()
        : null;

      // Deduct physical balance only when no movement/allocation history existed (legacy pre-cutover cleanup)
      if (oldQty > 0) {
        await deductStock(oldProduct, oldBatch, oldQty, revertStockCategory, client, {
          skipMovement: true,
        });
      }

      await client.query("DELETE FROM sales_returns WHERE id = $1", [id]);
      await resolveNegativeStock(oldProduct, client, { sourceId: id, actor: srDelActor, skipMovement: true });
    });
    if (deletedReturn) {
      await logAudit(req, {
        module: "sales_returns",
        action: "DELETE",
        entityType: "sales_return",
        entityId: id,
        entityName: `${deletedReturn.client_name || ""} - ${deletedReturn.product_name || ""}`.trim(),
        summary: `Deleted sales return: ${deletedReturn.quantity} x ${deletedReturn.product_name} from ${deletedReturn.client_name}`,
        oldData: deletedReturn,
      });
    }
    res.json({ success: true });
  } catch (err) {
    return sendSalesReturnError(res, "DELETE /api/sales-returns/:id", err);
  }
});

function sendSalesReturnError(res, routeLabel, err) {
  if (err && (err.code === "40P01" || err.code === "40001")) {
    return res.status(409).json({
      error: "Concurrent update conflict detected; please retry.",
      code: err.code,
    });
  }
  if (!err?.statusCode || err.statusCode >= 500) {
    console.error(`${routeLabel} error:`, err);
  }
  return res.status(err?.statusCode || 500).json({ error: err?.message || "Unexpected error" });
}

function parseStrictIsoDateOnly(val) {
  if (val === undefined || val === null || String(val).trim() === "") {
    return null;
  }
  const s = String(val).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() + 1 !== mo ||
    dt.getUTCDate() !== d
  ) {
    return false;
  }
  return s;
}

app.post("/api/sales-returns/:id/cancel", async (req, res) => {
  const { id } = req.params;
  const { cancelDate, cancel_date, notes, reason, cancel_notes } = req.body || {};

  try {
    if (!isValidUuid(id)) {
      const err = new Error("Invalid sales return ID");
      err.statusCode = 400;
      throw err;
    }

    const rawCancelDate = cancelDate !== undefined ? cancelDate : cancel_date;
    const parsedCancelDate = parseStrictIsoDateOnly(rawCancelDate);
    if (parsedCancelDate === false) {
      const err = new Error("Invalid cancellation date; expected YYYY-MM-DD.");
      err.statusCode = 400;
      throw err;
    }
    const effectiveCancelDate = parsedCancelDate || getIstDateString();
    const cleanCancelNotes =
      String(cancel_notes ?? notes ?? reason ?? "").trim() || null;

    const srCancelActor = resolveActor(req);

    const txResult = await db.withTransaction(async (client) => {
      if (!(await hasReturnCancellationColumns(client))) {
        const err = new Error(
          "Sales return cancellation schema (Milestone 5) is not initialized yet.",
        );
        err.statusCode = 409;
        throw err;
      }

      // 1. Discover related sales & challan IDs non-locking to enforce canonical lock order:
      //    sales -> challans -> sales_returns -> sales_return_allocations -> batches
      const preMetaRes = await client.query(
        `SELECT id, challan_id, sales_id FROM sales_returns WHERE id = $1`,
        [id],
      );
      if (preMetaRes.rows.length === 0) {
        const err = new Error("Sales return not found");
        err.statusCode = 404;
        throw err;
      }
      const preMeta = preMetaRes.rows[0];
      const hasAllocTable = await hasReturnAllocationsTable(client);
      const allocPreRows = hasAllocTable
        ? (
            await client.query(
              `SELECT challan_id, sales_id FROM sales_return_allocations WHERE sales_return_id = $1`,
              [id],
            )
          ).rows
        : [];

      const candChallanIds = Array.from(
        new Set(
          [preMeta.challan_id, ...allocPreRows.map((r) => r.challan_id)]
            .filter((v) => v && isValidUuid(String(v)))
            .map(String),
        ),
      );
      const chPreRows =
        candChallanIds.length > 0
          ? (
              await client.query(
                `SELECT id, sales_id FROM challans WHERE id = ANY($1::uuid[])`,
                [candChallanIds],
              )
            ).rows
          : [];
      const candSalesIds = Array.from(
        new Set(
          [
            preMeta.sales_id,
            ...allocPreRows.map((r) => r.sales_id),
            ...chPreRows.map((r) => r.sales_id),
          ]
            .filter((v) => v && isValidUuid(String(v)))
            .map(String),
        ),
      ).sort();

      if (candSalesIds.length > 0) {
        await client.query(
          `SELECT id FROM sales WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`,
          [candSalesIds],
        );
      }
      if (candChallanIds.length > 0) {
        await client.query(
          `SELECT id FROM challans WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`,
          [candChallanIds.sort()],
        );
      }

      // 2. Lock return row & recheck cancellation state idempotently
      const retRes = await client.query(
        `SELECT * FROM sales_returns WHERE id = $1 FOR UPDATE`,
        [id],
      );
      if (retRes.rows.length === 0) {
        const err = new Error("Sales return not found");
        err.statusCode = 404;
        throw err;
      }
      const oldReturn = retRes.rows[0];
      if (oldReturn.status === "Cancelled") {
        return {
          alreadyCancelled: true,
          salesReturn: oldReturn,
          reversedQty: 0,
        };
      }

      // 3. Reject if idempotency prefix already exists in stock_movements (defensive guard)
      const cancelIdemRes = await client.query(
        `SELECT 1 FROM stock_movements WHERE idempotency_key LIKE $1 LIMIT 1`,
        [`sales_return_cancel:${id}:%`],
      );
      if (cancelIdemRes.rows.length > 0) {
        const err = new Error(
          `Conflicting cancellation stock movement already exists for return ${id}.`,
        );
        err.statusCode = 409;
        throw err;
      }

      // 4. Reject if any allocation records exist on this return (both independent and linked)
      if (hasAllocTable) {
        const allocRows = (
          await client.query(
            `SELECT id, challan_no, allocated_qty
             FROM sales_return_allocations
             WHERE sales_return_id = $1
             ORDER BY id ASC FOR UPDATE`,
            [id],
          )
        ).rows;
        if (allocRows.length > 0) {
          const allocTotal = allocRows.reduce(
            (s, r) => s + Number(r.allocated_qty || 0),
            0,
          );
          const chList = allocRows.map((r) => r.challan_no).join(", ");
          const msg =
            oldReturn.return_type === "sales_linked"
              ? `Cannot cancel linked sales return because unexpected allocation record(s) exist (${chList}).`
              : `Cannot cancel sales return because ${allocTotal} unit(s) are already allocated to challan(s): ${chList}.`;
          const err = new Error(msg);
          err.statusCode = 409;
          throw err;
        }
      }

      // 5. Linked return safeguards against cancelled challan/sale
      let linkedChallan = null;
      if (oldReturn.challan_id || oldReturn.return_type === "sales_linked") {
        if (!oldReturn.challan_id) {
          const err = new Error(
            "Cannot safely cancel a sales-linked return with no challan_id association.",
          );
          err.statusCode = 409;
          throw err;
        }
        const chRes = await client.query(
          `SELECT * FROM challans WHERE id = $1 FOR UPDATE`,
          [oldReturn.challan_id],
        );
        if (chRes.rows.length === 0) {
          const err = new Error("Associated delivery challan not found.");
          err.statusCode = 409;
          throw err;
        }
        linkedChallan = chRes.rows[0];
        if (linkedChallan.is_cancelled || linkedChallan.status === "Cancelled") {
          const err = new Error(
            `Cannot cancel sales return because linked challan ${linkedChallan.challan_no} is already cancelled.`,
          );
          err.statusCode = 409;
          throw err;
        }
        if (linkedChallan.sales_id) {
          const sRes = await client.query(
            `SELECT id, order_no, status FROM sales WHERE id = $1 FOR UPDATE`,
            [linkedChallan.sales_id],
          );
          if (sRes.rows[0]?.status === "Cancelled") {
            const err = new Error(
              `Cannot cancel sales return because parent sales order ${sRes.rows[0].order_no || linkedChallan.sales_id} is already cancelled.`,
            );
            err.statusCode = 409;
            throw err;
          }
        }
      }

      // 6. Inspect original sales_return IN movement & lock exact target batch
      const origMovRes = await client.query(
        `SELECT id, product_id, batch_id, stock_category, quantity
         FROM stock_movements
         WHERE source_type = 'sales_return' AND source_id = $1 AND movement_type = 'IN'
         ORDER BY created_at ASC, id ASC
         LIMIT 1`,
        [String(id)],
      );
      if (origMovRes.rows.length === 0) {
        const err = new Error(
          `Cannot safely cancel return ${id} because its original 'sales_return' stock movement is missing.`,
        );
        err.statusCode = 409;
        throw err;
      }
      const origMov = origMovRes.rows[0];
      const revertCategory =
        oldReturn.return_type === "sales_linked"
          ? origMov.stock_category
          : normalizeStockCategory(origMov.stock_category || "Available");

      if (!revertCategory) {
        const err = new Error(
          `Cannot safely cancel return ${id} because its historical stock category is missing.`,
        );
        err.statusCode = 409;
        throw err;
      }

      const targetBatchId = oldReturn.batch_id || origMov.batch_id;
      const targetProductId = oldReturn.product_id || origMov.product_id;
      if (!targetBatchId || !isValidUuid(String(targetBatchId))) {
        const err = new Error(
          `Cannot safely cancel return ${id} because batch identity is missing or invalid.`,
        );
        err.statusCode = 409;
        throw err;
      }

      const batchCheckRes = await client.query(
        `SELECT id, product_id, product_name, batch_number FROM batches WHERE id = $1 FOR UPDATE`,
        [targetBatchId],
      );
      if (batchCheckRes.rows.length === 0) {
        const err = new Error(
          `Cannot safely cancel return ${id} because target batch ${targetBatchId} was not found.`,
        );
        err.statusCode = 409;
        throw err;
      }

      const cancelQty = Number(oldReturn.quantity || 0);
      if (!Number.isInteger(cancelQty) || cancelQty <= 0) {
        const err = new Error("Return quantity is invalid for cancellation.");
        err.statusCode = 409;
        throw err;
      }

      const revertNote =
        oldReturn.return_type === "sales_linked" && linkedChallan
          ? `Cancelled sales return ${id} (${linkedChallan.challan_no}, Qty: ${cancelQty})${cleanCancelNotes ? ` - ${cleanCancelNotes}` : ""}`
          : `Cancelled independent sales return ${id} (Qty: ${cancelQty})${cleanCancelNotes ? ` - ${cleanCancelNotes}` : ""}`;

      // 7. Append compensating OUT movement (preserves original sales_return IN movement)
      await deductStock(
        oldReturn.product_name,
        oldReturn.batch_no,
        cancelQty,
        revertCategory,
        client,
        {
          sourceType: "sales_return_cancel_revert",
          sourceId: id,
          idempotencyPrefix: `sales_return_cancel:${id}`,
          batchId: targetBatchId,
          productId: targetProductId,
          effectiveDate: effectiveCancelDate,
          notes: revertNote,
          actor: srCancelActor,
        },
      );

      // 8. Mark return cancelled inside same transaction
      const updRes = await client.query(
        `UPDATE sales_returns
         SET status = 'Cancelled',
             cancelled_at = NOW(),
             cancelled_by = $1,
             cancel_notes = $2
         WHERE id = $3
         RETURNING *`,
        [srCancelActor?.username || srCancelActor?.userId || "System", cleanCancelNotes, id],
      );
      const updatedRow = updRes.rows[0];

      await resolveNegativeStock(oldReturn.product_name, client, {
        sourceId: id,
        actor: srCancelActor,
      });

      // 9. Write audit log inside the same DB transaction so audit failure rolls back cleanly
      await logAudit(req, {
        client,
        throwOnError: true,
        module: "sales_returns",
        action: "CANCEL",
        entityType: "sales_return",
        entityId: id,
        entityName: `${updatedRow.client_name || ""} - ${updatedRow.product_name || ""}`.trim(),
        summary: `Cancelled ${updatedRow.return_type} return: ${cancelQty} x ${updatedRow.product_name} from ${updatedRow.client_name}${updatedRow.challan_no ? ` (${updatedRow.challan_no})` : ""}`,
        oldData: oldReturn,
        newData: updatedRow,
      });

      return {
        alreadyCancelled: false,
        salesReturn: updatedRow,
        reversedQty: cancelQty,
      };
    });

    res.json({
      success: true,
      alreadyCancelled: txResult.alreadyCancelled,
      salesReturn: txResult.salesReturn,
      reversedQty: txResult.reversedQty,
    });
  } catch (err) {
    return sendSalesReturnError(res, "POST /api/sales-returns/:id/cancel", err);
  }
});

async function hasReturnCancellationColumns(client = db) {
  const res = await client.query(
    `SELECT COUNT(*)::int AS cnt
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = 'sales_returns'
       AND column_name IN ('status', 'cancelled_at', 'cancelled_by', 'cancel_notes')`,
  );
  return Number(res.rows[0]?.cnt || 0) === 4;
}

async function hasReturnAllocationsTable(client = db) {
  const res = await client.query(
    `SELECT to_regclass('public.sales_return_allocations') IS NOT NULL AS exists`,
  );
  return Boolean(res.rows[0]?.exists);
}

/**
 * Validates and creates an explicit allocation from an existing independent
 * sales return to an active CH or P challan belonging to a sales order.
 * NEVER creates stock movements or modifies batches.available_qty.
 */
async function allocateIndependentReturnToChallan(
  client,
  {
    salesReturnId,
    salesId = null,
    orderNo = null,
    challanId,
    allocatedQty,
    idempotencyKey = null,
    notes = null,
  },
  actor = null,
) {
  if (!(await hasReturnAllocationsTable(client))) {
    const err = new Error(
      "Return allocation schema (Milestone 4: sales_return_allocations) is not initialized yet.",
    );
    err.statusCode = 409;
    throw err;
  }

  const qty = Number(allocatedQty);
  if (!Number.isInteger(qty) || qty <= 0) {
    const err = new Error("Allocation quantity must be a positive whole number.");
    err.statusCode = 400;
    throw err;
  }

  const cleanKey = idempotencyKey ? String(idempotencyKey).trim() : null;
  if (cleanKey) {
    const existingByKey = await client.query(
      "SELECT * FROM sales_return_allocations WHERE idempotency_key = $1",
      [cleanKey],
    );
    if (existingByKey.rows.length > 0) {
      return { alreadyAllocated: true, allocation: existingByKey.rows[0] };
    }
  }

  if (!challanId) {
    const err = new Error("Target challan_id is required for return allocation.");
    err.statusCode = 400;
    throw err;
  }

  // Canonical lock order: sales -> challans -> sales_returns -> sales_return_allocations
  // (matches handleCancelSalesOrder to prevent deadlocks under concurrent allocate vs cancel)
  const chMetaRes = await client.query(
    "SELECT id, sales_id FROM challans WHERE id = $1",
    [challanId],
  );
  if (chMetaRes.rows.length === 0) {
    const err = new Error("Target challan not found.");
    err.statusCode = 404;
    throw err;
  }
  const discoveredSalesId = chMetaRes.rows[0].sales_id;
  if (!discoveredSalesId) {
    const err = new Error("Target challan is not linked to a sales order.");
    err.statusCode = 409;
    throw err;
  }

  const saleRes = await client.query(
    "SELECT * FROM sales WHERE id = $1 FOR UPDATE",
    [discoveredSalesId],
  );
  if (saleRes.rows.length === 0) {
    const err = new Error("Original sales order not found for target challan.");
    err.statusCode = 404;
    throw err;
  }
  const sale = saleRes.rows[0];

  const chRes = await client.query(
    "SELECT * FROM challans WHERE id = $1 FOR UPDATE",
    [challanId],
  );
  if (chRes.rows.length === 0) {
    const err = new Error("Target challan not found.");
    err.statusCode = 404;
    throw err;
  }
  const challan = chRes.rows[0];

  // Lock return row and existing allocations after sales & challans
  const retRes = await client.query(
    "SELECT * FROM sales_returns WHERE id = $1 FOR UPDATE",
    [salesReturnId],
  );
  if (retRes.rows.length === 0) {
    const err = new Error("Sales return not found.");
    err.statusCode = 404;
    throw err;
  }
  const retRow = retRes.rows[0];
  if (retRow.status === "Cancelled") {
    const err = new Error(
      `Sales return ${salesReturnId} is cancelled and cannot be allocated.`,
    );
    err.statusCode = 409;
    throw err;
  }

  if (
    retRow.return_type !== "independent" ||
    retRow.sales_id !== null ||
    retRow.challan_id !== null
  ) {
    const err = new Error(
      `Sales return ${salesReturnId} is classified as "${retRow.return_type || "legacy"}" and is not eligible for independent return allocation.`,
    );
    err.statusCode = 409;
    throw err;
  }

  const retAllocRes = await client.query(
    "SELECT * FROM sales_return_allocations WHERE sales_return_id = $1 ORDER BY created_at ASC, id ASC FOR UPDATE",
    [salesReturnId],
  );
  const alreadyAllocatedFromReturn = retAllocRes.rows.reduce(
    (sum, r) => sum + Number(r.allocated_qty || 0),
    0,
  );
  const remainingUnallocatedReturn = Math.max(
    0,
    Number(retRow.quantity || 0) - alreadyAllocatedFromReturn,
  );
  if (remainingUnallocatedReturn <= 0 || qty > remainingUnallocatedReturn) {
    const err = new Error(
      `Allocation quantity (${qty}) exceeds remaining unallocated return quantity (${remainingUnallocatedReturn}).`,
    );
    err.statusCode = 409;
    throw err;
  }

  if (salesId && String(challan.sales_id) !== String(salesId)) {
    const err = new Error(
      `Challan ${challan.challan_no} does not belong to selected sales record (${salesId}).`,
    );
    err.statusCode = 400;
    throw err;
  }
  if (orderNo && String(sale.order_no || "") !== String(orderNo)) {
    const err = new Error(
      `Challan ${challan.challan_no} belongs to order "${sale.order_no || ""}", not "${orderNo}".`,
    );
    err.statusCode = 400;
    throw err;
  }
  if (challan.is_cancelled || challan.status === "Cancelled" || sale.status === "Cancelled") {
    const err = new Error(
      `Cannot allocate independent return to cancelled challan/order (${challan.challan_no}).`,
    );
    err.statusCode = 409;
    throw err;
  }

  // 4. Reject duplicate allocation of this return to the same challan
  if (retAllocRes.rows.some((r) => String(r.challan_id) === String(challan.id))) {
    const err = new Error(
      `Sales return ${salesReturnId} already has an allocation to challan ${challan.challan_no}.`,
    );
    err.statusCode = 409;
    throw err;
  }

  // 5. Strict exact product and batch verification (never fuzzy)
  const normProd = (v) => String(v || "").trim().toLowerCase();
  const normBatch = (v) =>
    v !== undefined && v !== null && String(v).trim() !== ""
      ? String(v).trim().toLowerCase()
      : "0";

  if (
    (retRow.product_id && challan.product_id && String(retRow.product_id) !== String(challan.product_id)) ||
    normProd(retRow.product_name) !== normProd(challan.product)
  ) {
    const err = new Error(
      `Product mismatch: return is for "${retRow.product_name}" while challan ${challan.challan_no} is for "${challan.product}".`,
    );
    err.statusCode = 400;
    throw err;
  }

  if (
    (retRow.batch_id && challan.batch_id && String(retRow.batch_id) !== String(challan.batch_id)) ||
    normBatch(retRow.batch_no) !== normBatch(challan.batch_no)
  ) {
    const err = new Error(
      `Batch mismatch: return is for batch "${normBatch(retRow.batch_no)}" while challan ${challan.challan_no} is for batch "${normBatch(challan.batch_no)}".`,
    );
    err.statusCode = 400;
    throw err;
  }

  // 6. Verify remaining eligible sold quantity on target challan after existing linked returns & allocations
  const activeSrCond = (await hasReturnCancellationColumns(client))
    ? "AND COALESCE(status, 'Active') != 'Cancelled'"
    : "";
  const chLinkedRes = await client.query(
    `SELECT id, quantity FROM sales_returns
     WHERE challan_id = $1 AND return_type = 'sales_linked' ${activeSrCond}
     ORDER BY id ASC FOR UPDATE`,
    [challan.id],
  );
  const chAllocRes = await client.query(
    `SELECT id, allocated_qty FROM sales_return_allocations
     WHERE challan_id = $1
     ORDER BY id ASC FOR UPDATE`,
    [challan.id],
  );
  const linkedOnChallan = chLinkedRes.rows.reduce(
    (sum, r) => sum + Number(r.quantity || 0),
    0,
  );
  const allocOnChallan = chAllocRes.rows.reduce(
    (sum, r) => sum + Number(r.allocated_qty || 0),
    0,
  );
  const remainingEligibleOnChallan = Math.max(
    0,
    Number(challan.quantity || 0) - linkedOnChallan - allocOnChallan,
  );
  if (qty > remainingEligibleOnChallan) {
    const err = new Error(
      `Allocation quantity (${qty}) exceeds remaining eligible quantity (${remainingEligibleOnChallan}) for challan ${challan.challan_no}.`,
    );
    err.statusCode = 409;
    throw err;
  }

  const insRes = await client.query(
    `INSERT INTO sales_return_allocations
       (sales_return_id, sales_id, challan_id, challan_no, product_id, batch_id, allocated_qty, idempotency_key, notes, allocated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     RETURNING *`,
    [
      retRow.id,
      sale.id,
      challan.id,
      challan.challan_no,
      retRow.product_id || challan.product_id || null,
      retRow.batch_id || challan.batch_id || null,
      qty,
      cleanKey,
      notes ? String(notes).trim() : null,
      actor?.actorName || null,
    ],
  );

  return {
    alreadyAllocated: false,
    allocation: insRes.rows[0],
    orderNo: sale.order_no,
    challanNo: challan.challan_no,
    remainingIndependentQty: remainingUnallocatedReturn - qty,
  };
}

app.post("/api/sales-returns/:id/allocate", async (req, res) => {
  const { id } = req.params;
  const {
    sales_id,
    salesId,
    order_no,
    orderNo,
    challan_id,
    challanId,
    allocated_qty,
    allocatedQty,
    idempotency_key,
    idempotencyKey,
    notes,
  } = req.body || {};

  const actor = resolveActor(req);
  try {
    const result = await db.withTransaction((client) =>
      allocateIndependentReturnToChallan(
        client,
        {
          salesReturnId: id,
          salesId: sales_id || salesId || null,
          orderNo: order_no || orderNo || null,
          challanId: challan_id || challanId,
          allocatedQty: allocated_qty !== undefined ? allocated_qty : allocatedQty,
          idempotencyKey: idempotency_key || idempotencyKey || null,
          notes: notes !== undefined ? notes : null,
        },
        actor,
      ),
    );

    if (!result.alreadyAllocated) {
      await logAudit(req, {
        module: "sales_returns",
        action: "ALLOCATE",
        entityType: "sales_return_allocation",
        entityId: result.allocation.id,
        entityName: `${result.challanNo} (${result.allocation.allocated_qty} qty)`,
        summary: `Allocated ${result.allocation.allocated_qty} qty of independent return ${id} to order ${result.orderNo || result.allocation.sales_id} / challan ${result.challanNo}`,
        newData: result.allocation,
      });
    }

    res.json({ success: true, ...result });
  } catch (err) {
    return sendSalesReturnError(res, "POST /api/sales-returns/:id/allocate", err);
  }
});

// --- Challans ---
app.get("/api/challans", async (req, res) => {
  try {
    const result = await db.query(
      "SELECT * FROM challans ORDER BY created_at DESC, id DESC",
    );
    const challans = result.rows;

    const activeSrCond = (await hasReturnCancellationColumns(db))
      ? "AND COALESCE(status, 'Active') != 'Cancelled'"
      : "";
    const returnsRes = await db.query(
      `SELECT id, challan_id, sales_id, return_type, quantity FROM sales_returns WHERE return_type = 'sales_linked' ${activeSrCond}`,
    );

    const directReturnedByChallanId = new Map();
    const saleUnassignedBySalesId = new Map();
    for (const r of returnsRes.rows) {
      const q = Number(r.quantity || 0);
      if (r.challan_id) {
        directReturnedByChallanId.set(
          String(r.challan_id),
          (directReturnedByChallanId.get(String(r.challan_id)) || 0) + q,
        );
      } else if (r.sales_id) {
        saleUnassignedBySalesId.set(
          String(r.sales_id),
          (saleUnassignedBySalesId.get(String(r.sales_id)) || 0) + q,
        );
      }
    }

    if (await hasReturnAllocationsTable(db)) {
      const allocsRes = await db.query(
        "SELECT challan_id, allocated_qty FROM sales_return_allocations",
      );
      for (const a of allocsRes.rows) {
        const q = Number(a.allocated_qty || 0);
        if (a.challan_id && q > 0) {
          directReturnedByChallanId.set(
            String(a.challan_id),
            (directReturnedByChallanId.get(String(a.challan_id)) || 0) + q,
          );
        }
      }
    }

    const sortedChallans = [...challans].sort((a, b) => {
      const dateA = a.created_at ? new Date(a.created_at).getTime() : 0;
      const dateB = b.created_at ? new Date(b.created_at).getTime() : 0;
      if (dateA !== dateB) return dateA - dateB;
      return String(a.id || "").localeCompare(String(b.id || ""));
    });

    const consumedSaleReturns = new Map();
    for (const c of sortedChallans) {
      const directRet = directReturnedByChallanId.get(String(c.id)) || 0;
      if (c.is_cancelled) {
        const absorbed =
          Number(c.quantity || 0) - Number(c.restored_qty ?? c.quantity);
        c.returned_qty = Math.max(0, absorbed);
        const saleExtra = Math.max(0, absorbed - directRet);
        if (c.sales_id && saleExtra > 0) {
          consumedSaleReturns.set(
            String(c.sales_id),
            (consumedSaleReturns.get(String(c.sales_id)) || 0) + saleExtra,
          );
        }
      } else {
        const saleTotal = c.sales_id
          ? saleUnassignedBySalesId.get(String(c.sales_id)) || 0
          : 0;
        const saleConsumed = c.sales_id
          ? consumedSaleReturns.get(String(c.sales_id)) || 0
          : 0;
        const saleRemaining = Math.max(0, saleTotal - saleConsumed);
        const qtyCap = Number(c.quantity || 0);
        const takeSale = Math.min(Math.max(0, qtyCap - directRet), saleRemaining);
        if (c.sales_id && takeSale > 0) {
          consumedSaleReturns.set(String(c.sales_id), saleConsumed + takeSale);
        }
        c.returned_qty = Math.min(qtyCap, directRet + takeSale);
      }
    }

    res.json(challans);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/challans", async (req, res) => {
  const {
    sales_id,
    quantity,
    batch_no,
    notes,
    stock_category = "Available",
    status = "Pending",
  } = req.body;
  try {
    if (!sales_id) {
      const err = new Error("sales_id is required.");
      err.statusCode = 400;
      throw err;
    }

    if (
      typeof quantity !== "number" ||
      !Number.isFinite(quantity) ||
      !Number.isInteger(quantity) ||
      quantity <= 0
    ) {
      const err = new Error("Challan quantity must be a positive integer.");
      err.statusCode = 400;
      throw err;
    }
    const reqQty = quantity;

    const createdChallan = await db.withTransaction(async (client) => {
      // 1. Lock the parent Sale row so concurrent challan requests serialize safely
      const saleRes = await client.query(
        "SELECT * FROM sales WHERE id = $1 FOR UPDATE",
        [sales_id],
      );
      if (saleRes.rows.length === 0) {
        const err = new Error("Sale record not found");
        err.statusCode = 404;
        throw err;
      }
      const sale = saleRes.rows[0];

      if (sale.status === "Cancelled") {
        const err = new Error(
          "Cannot generate challan for a cancelled sales order.",
        );
        err.statusCode = 409;
        throw err;
      }

      // 2. Fetch and lock all challans for this sale
      const challansRes = await client.query(
        "SELECT id, challan_no, quantity, status, is_cancelled FROM challans WHERE sales_id = $1 ORDER BY id ASC FOR UPDATE",
        [sales_id],
      );
      const activeChallans = challansRes.rows.filter(
        (ch) => !ch.is_cancelled && ch.status !== "Cancelled",
      );

      // 3. Reject duplicate active pending P-xxxx challan for the same sale
      if (status === "Pending") {
        const hasActivePendingP = activeChallans.some(
          (ch) =>
            ch.challan_no &&
            ch.challan_no.startsWith("P-") &&
            ch.status === "Pending",
        );
        if (hasActivePendingP) {
          const err = new Error(
            "An active pending challan already exists for this sale.",
          );
          err.statusCode = 409;
          throw err;
        }
      }

      // 4. Compute remaining unhandled quantity without double-counting delivered or cancelled quantities
      const deliveredInActiveChallans = activeChallans
        .filter((ch) => ch.status === "Delivered")
        .reduce((sum, ch) => sum + Number(ch.quantity || 0), 0);
      const effectiveDeliveredQty = Math.max(
        Number(sale.delivered_qty || 0),
        deliveredInActiveChallans,
      );
      const cancelledQty = Math.max(0, Number(sale.cancelled_qty || 0));
      const activeNonDeliveredChallanQty = activeChallans
        .filter((ch) => ch.status !== "Delivered")
        .reduce((sum, ch) => sum + Number(ch.quantity || 0), 0);

      const remainingUnhandledQty = Math.max(
        0,
        Number(sale.ordered_qty || 0) -
          effectiveDeliveredQty -
          cancelledQty -
          activeNonDeliveredChallanQty,
      );

      if (remainingUnhandledQty <= 0) {
        const err = new Error(
          "No remaining pending quantity available for this sales order.",
        );
        err.statusCode = 409;
        throw err;
      }

      if (reqQty > remainingUnhandledQty) {
        const err = new Error(
          `Requested quantity (${reqQty}) exceeds remaining unhandled quantity (${remainingUnhandledQty}).`,
        );
        err.statusCode = 409;
        throw err;
      }

      // Generate challan number: CH-xxxx for immediate, P-xxxx for pending
      let challanNo;
      if (status === "Pending") {
        const existingCH = activeChallans.find(
          (ch) =>
            ch.challan_no &&
            (ch.challan_no.startsWith("CH-") || ch.challan_no.startsWith("CH")),
        );
        if (existingCH) {
          const candidate = existingCH.challan_no.replace(/^CH-?/, "P-");
          const candidateExists = await client.query(
            "SELECT 1 FROM challans WHERE challan_no = $1 AND is_cancelled = FALSE",
            [candidate],
          );
          if (candidateExists.rows.length === 0) {
            challanNo = candidate;
          } else {
            challanNo = await getNextChallanNumber("P-", client);
          }
        } else {
          challanNo = await getNextChallanNumber("P-", client);
        }
      } else {
        challanNo = await getNextChallanNumber("CH-", client);
      }

      const effectiveBatchNo = batch_no || sale.batch_no || "0";
      const batchIdentity =
        !batch_no && sale.batch_id
          ? { productId: sale.product_id || null, batchId: sale.batch_id }
          : await resolveBatchIdentity(sale.product, effectiveBatchNo, client);

      const result = await client.query(
        `INSERT INTO challans 
        (product_id, batch_id, challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, stock_category, is_printed, is_built, is_cancelled) 
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CURRENT_DATE, $11, $12, FALSE, FALSE, FALSE) RETURNING *`,
        [
          batchIdentity.productId || sale.product_id || null,
          batchIdentity.batchId || sale.batch_id || null,
          challanNo,
          sales_id,
          sale.customer,
          sale.client_phone,
          sale.product,
          effectiveBatchNo,
          reqQty,
          status,
          notes,
          stock_category,
        ],
      );

      return result.rows[0];
    });

    await logAudit(req, {
      module: "challans",
      action: "CREATE",
      entityType: "challan",
      entityId: createdChallan.id,
      entityName: `${createdChallan.challan_no || ""} - ${createdChallan.customer || ""} (${createdChallan.product || ""})`.trim(),
      summary: `Created challan ${createdChallan.challan_no}: ${createdChallan.quantity} x ${createdChallan.product} for ${createdChallan.customer}`,
      newData: createdChallan,
    });

    res.json(createdChallan);
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("PUT /api/orders/group error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.put("/api/challans/deliver/:id", async (req, res) => {
  const { id } = req.params;
  try {
    const result = await db.withTransaction(async (client) => {
      // Discover parent sale first so we lock sales -> challans in canonical order
      const chMetaRes = await client.query(
        "SELECT id, sales_id FROM challans WHERE id = $1",
        [id],
      );
      if (chMetaRes.rows.length === 0) {
        const err = new Error("Challan not found");
        err.statusCode = 404;
        throw err;
      }

      let sale = null;
      if (chMetaRes.rows[0].sales_id) {
        const saleRes = await client.query(
          "SELECT * FROM sales WHERE id = $1 FOR UPDATE",
          [chMetaRes.rows[0].sales_id],
        );
        if (saleRes.rows.length === 0) {
          const err = new Error("Associated Sale record not found.");
          err.statusCode = 404;
          throw err;
        }
        sale = saleRes.rows[0];
      }

      // Fetch & lock Challan
      const challanRes = await client.query(
        "SELECT * FROM challans WHERE id = $1 FOR UPDATE",
        [id],
      );
      if (challanRes.rows.length === 0) {
        const err = new Error("Challan not found");
        err.statusCode = 404;
        throw err;
      }
      const challan = challanRes.rows[0];

      if (challan.is_cancelled || challan.status === "Cancelled") {
        const err = new Error("Cannot deliver a cancelled challan.");
        err.statusCode = 409;
        throw err;
      }

      if (challan.status === "Delivered") {
        const err = new Error("Challan is already delivered.");
        err.statusCode = 409;
        throw err;
      }

      if (challan.status !== "Pending" && challan.status !== "Confirmed") {
        const err = new Error("Challan is not in a deliverable state.");
        err.statusCode = 400;
        throw err;
      }

      if (!sale && challan.sales_id) {
        const saleRes = await client.query(
          "SELECT * FROM sales WHERE id = $1 FOR UPDATE",
          [challan.sales_id],
        );
        if (saleRes.rows.length === 0) {
          const err = new Error("Associated Sale record not found.");
          err.statusCode = 404;
          throw err;
        }
        sale = saleRes.rows[0];
      }
      if (!sale) {
        const err = new Error("Associated Sale record not found.");
        err.statusCode = 404;
        throw err;
      }
      if (sale.status === "Cancelled") {
        const err = new Error("Cannot deliver a challan for a cancelled sales order.");
        err.statusCode = 409;
        throw err;
      }

      const deliveryOutcome = await validateAndDeliverChallan(
        client,
        sale,
        challan,
      );
      return {
        success: true,
        challan,
        removedEmpty: deliveryOutcome.removedEmpty,
      };
    });

    if (result.challan && !result.removedEmpty) {
      await logAudit(req, {
        module: "challans",
        action: "DELIVER",
        entityType: "challan",
        entityId: id,
        entityName: `${result.challan.challan_no || ""} - ${result.challan.customer || ""} (${result.challan.product || ""})`.trim(),
        summary: `Delivered challan ${result.challan.challan_no}: ${result.challan.quantity} x ${result.challan.product} for ${result.challan.customer}`,
        oldData: { status: result.challan.status },
        newData: { status: "Delivered" },
      });
    }

    res.json({ success: true });
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("PUT /api/orders/group error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.put("/api/challans/:id", async (req, res) => {
  const { id } = req.params;
  const fields = { ...req.body };
  if (fields.stockCategory !== undefined) {
    fields.stock_category = fields.stockCategory;
    delete fields.stockCategory;
  }
  try {
    const existing = await db.query(
      "SELECT status, is_cancelled FROM challans WHERE id = $1",
      [id],
    );
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: "Challan not found" });
    }
    const challan = existing.rows[0];

    if (challan.status === "Delivered") {
      const hasOtherUpdates = Object.keys(fields).some(
        (k) =>
          k !== "is_printed" &&
          k !== "is_built" &&
          k !== "is_challan_generated" &&
          k !== "isPrinted" &&
          k !== "isBuilt" &&
          k !== "isChallanGenerated" &&
          k !== "bill_no" &&
          k !== "billNo",
      );
      if (hasOtherUpdates) {
        return res
          .status(400)
          .json({ error: "Delivered challans are read-only." });
      }
    }
    if (challan.is_cancelled || challan.status === "Cancelled") {
      return res
        .status(400)
        .json({ error: "Cancelled challans cannot be edited." });
    }

    const allowedUpdates = {};
    if (fields.quantity !== undefined)
      allowedUpdates.quantity = fields.quantity;
    if (fields.notes !== undefined) allowedUpdates.notes = fields.notes;
    if (fields.stock_category !== undefined)
      allowedUpdates.stock_category = fields.stock_category;
    if (fields.batch_no !== undefined)
      allowedUpdates.batch_no = fields.batch_no;
    if (fields.status !== undefined) allowedUpdates.status = fields.status;
    if (fields.is_printed !== undefined)
      allowedUpdates.is_printed = fields.is_printed;
    if (fields.is_built !== undefined)
      allowedUpdates.is_built = fields.is_built;
    if (fields.bill_no !== undefined) allowedUpdates.bill_no = fields.bill_no;
    if (fields.billNo !== undefined) allowedUpdates.bill_no = fields.billNo;
    if (fields.is_challan_generated !== undefined)
      allowedUpdates.is_challan_generated = fields.is_challan_generated;
    if (fields.is_order !== undefined || fields.isOrder !== undefined) {
      const isOrderVal = Boolean(
        fields.is_order !== undefined ? fields.is_order : fields.isOrder,
      );
      allowedUpdates.is_order = isOrderVal;
      if (challan.sales_id) {
        await db.query("UPDATE sales SET is_order = $1 WHERE id = $2", [
          isOrderVal,
          challan.sales_id,
        ]);
      }
    }

    if (Object.keys(allowedUpdates).length > 0) {
      const setClause = Object.keys(allowedUpdates)
        .map((key, i) => `"${key}" = $${i + 1}`)
        .join(", ");
      const values = Object.values(allowedUpdates);
      const result = await db.query(
        `UPDATE challans SET ${setClause} WHERE id = $${values.length + 1} RETURNING *`,
        [...values, id],
      );
      await logAudit(req, {
        module: "challans",
        action: "UPDATE",
        entityType: "challan",
        entityId: id,
        entityName: `${result.rows[0]?.challan_no || ""} - ${result.rows[0]?.customer || ""}`.trim(),
        summary: `Updated challan ${result.rows[0]?.challan_no || id}`,
        oldData: challan,
        newData: result.rows[0],
      });
      res.json(result.rows[0]);
    } else {
      res.json(challan);
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function handleOrderGroupUpdate(orderIdentifier, body, client, actor = null) {
  let { customer, client_name, client_phone, date, items = [] } = body;
  const finalCustomer = customer || client_name;

  let salesRes = await client.query(
    "SELECT * FROM sales WHERE order_no = $1 AND status != 'Cancelled' ORDER BY created_at ASC, id ASC FOR UPDATE",
    [orderIdentifier],
  );

  if (salesRes.rows.length === 0) {
    const pChallanRes = await client.query(
      "SELECT sales_id FROM challans WHERE challan_no = $1 AND is_cancelled = FALSE ORDER BY id ASC FOR UPDATE",
      [orderIdentifier],
    );
    const salesIds = Array.from(
      new Set(pChallanRes.rows.map((r) => r.sales_id).filter(Boolean)),
    );
    if (salesIds.length > 0) {
      salesRes = await client.query(
        "SELECT * FROM sales WHERE id = ANY($1::uuid[]) AND status != 'Cancelled' ORDER BY created_at ASC, id ASC FOR UPDATE",
        [salesIds],
      );
      if (salesRes.rows.length > 0 && salesRes.rows[0].order_no) {
        const fullOrderRes = await client.query(
          "SELECT * FROM sales WHERE order_no = $1 AND status != 'Cancelled' ORDER BY created_at ASC, id ASC FOR UPDATE",
          [salesRes.rows[0].order_no],
        );
        if (fullOrderRes.rows.length > 0) {
          salesRes = fullOrderRes;
        }
      }
    }
  }

  if (salesRes.rows.length === 0) {
    const isUuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        orderIdentifier,
      );
    if (isUuid) {
      const saleById = await client.query(
        "SELECT * FROM sales WHERE id = $1 FOR UPDATE",
        [orderIdentifier],
      );
      if (saleById.rows.length > 0 && saleById.rows[0].order_no) {
        salesRes = await client.query(
          "SELECT * FROM sales WHERE order_no = $1 AND status != 'Cancelled' ORDER BY created_at ASC, id ASC FOR UPDATE",
          [saleById.rows[0].order_no],
        );
        if (salesRes.rows.length === 0) salesRes = saleById;
      }
    }
  }

  if (salesRes.rows.length === 0) {
    salesRes = await client.query(
      "SELECT * FROM sales WHERE order_no = $1 ORDER BY created_at ASC, id ASC FOR UPDATE",
      [orderIdentifier],
    );
  }

  if (salesRes.rows.length === 0) {
    const err = new Error("Sales order not found");
    err.statusCode = 404;
    throw err;
  }

  const existingSales = salesRes.rows;
  const parentOrderNo = existingSales[0].order_no || orderIdentifier;
  const parentCategory = existingSales[0].category || "Regular";

  if (!items || !Array.isArray(items) || items.length === 0) {
    const err = new Error("At least one product item is required.");
    err.statusCode = 400;
    throw err;
  }

  const normalizedItems = normalizeOrderItems(items, parentCategory);
  if (normalizedItems.length === 0) {
    const err = new Error("At least one valid product item is required.");
    err.statusCode = 400;
    throw err;
  }

  const finalPhone =
    client_phone !== undefined
      ? client_phone
      : existingSales[0].client_phone || "";
  const finalDate =
    date || existingSales[0].order_date || getIstDateString();

  if (finalCustomer) {
    await client.query(
      "INSERT INTO clients (name, phone, price_category) VALUES ($1, $2, $3) ON CONFLICT (name) DO UPDATE SET phone = COALESCE(NULLIF(EXCLUDED.phone, ''), clients.phone), price_category = EXCLUDED.price_category",
      [finalCustomer, finalPhone, parentCategory],
    );
  }

  const salesIds = existingSales.map((s) => s.id);
  const allLinkedChallansRes = await client.query(
    "SELECT * FROM challans WHERE sales_id = ANY($1::uuid[]) AND is_cancelled = FALSE ORDER BY created_at ASC, id ASC FOR UPDATE",
    [salesIds],
  );
  const allLinkedChallans = allLinkedChallansRes.rows;

  const deliveredMap = new Map();
  for (const s of existingSales) {
    const deliveredChallans = allLinkedChallans.filter(
      (c) => c.sales_id === s.id && c.status === "Delivered",
    );
    const sumDelivered = deliveredChallans.reduce(
      (acc, c) => acc + Number(c.quantity || 0),
      0,
    );
    const actualDelivered = Math.max(
      sumDelivered,
      Number(s.delivered_qty || 0),
    );
    deliveredMap.set(s.id, actualDelivered);
  }

  const normBatchToken = (b) =>
    b !== undefined && b !== null && String(b).trim() !== ""
      ? String(b).trim().toLowerCase()
      : "0";

  const rawOriginalSalesIds = Array.isArray(body.originalSalesIds)
    ? body.originalSalesIds.map((v) => String(v)).filter(Boolean)
    : [];
  const rawRemovedSalesIds = Array.isArray(body.removedSalesIds)
    ? body.removedSalesIds.map((v) => String(v)).filter(Boolean)
    : [];

  const hasOriginalSalesIds = Array.isArray(body.originalSalesIds);
  const originalSalesIdSet = new Set(rawOriginalSalesIds);
  const removedSalesIdSet = new Set(rawRemovedSalesIds);

  if (hasOriginalSalesIds && rawOriginalSalesIds.length !== originalSalesIdSet.size) {
    const err = new Error(
      `Duplicate IDs detected in originalSalesIds for order ${parentOrderNo}. Please refresh and try again.`,
    );
    err.statusCode = 409;
    throw err;
  }
  if (rawRemovedSalesIds.length !== removedSalesIdSet.size) {
    const err = new Error(
      `Duplicate IDs detected in removedSalesIds for order ${parentOrderNo}. Please refresh and try again.`,
    );
    err.statusCode = 409;
    throw err;
  }

  // Match each incoming item to an existing sale strictly by ID first,
  // then by verified (product, normalized batch) identity (never by product name alone).
  const matchedSaleByItemIndex = new Map();
  const extraMergedSalesByItemIndex = new Map();
  const matchedSaleIds = new Set();
  const keptSalesIds = new Set();

  for (let idx = 0; idx < normalizedItems.length; idx++) {
    const item = normalizedItems[idx];
    const prodName = (item.productName || item.product || "").trim();
    const rawBatch = item.batchNo !== undefined ? item.batchNo : item.batch_no;
    const targetBatchNorm = normBatchToken(rawBatch);

    let matchedSale = null;
    if (item.salesId) {
      matchedSale = existingSales.find((s) => s.id === item.salesId) || null;
      if (!matchedSale) {
        const err = new Error(
          `Order line reference (${item.salesId}) is stale or does not belong to order ${parentOrderNo}. Please refresh and try again.`,
        );
        err.statusCode = 409;
        throw err;
      }
    } else if (item.id) {
      matchedSale = existingSales.find((s) => s.id === item.id) || null;
      if (!matchedSale) {
        const linkedCh = allLinkedChallans.find((c) => c.id === item.id);
        if (linkedCh && linkedCh.sales_id) {
          matchedSale =
            existingSales.find((s) => s.id === linkedCh.sales_id) || null;
        }
      }
      if (!matchedSale) {
        const err = new Error(
          `Order line reference (${item.id}) is stale or does not belong to order ${parentOrderNo}. Please refresh and try again.`,
        );
        err.statusCode = 409;
        throw err;
      }
    } else {
      const targetStockCat = (
        item.stockCategory ||
        item.stock_category ||
        "Available"
      )
        .trim()
        .toLowerCase();
      matchedSale =
        existingSales.find(
          (s) =>
            !keptSalesIds.has(s.id) &&
            (s.product || "").trim().toLowerCase() === prodName.toLowerCase() &&
            normBatchToken(s.batch_no) === targetBatchNorm &&
            (s.stock_category || "Available").trim().toLowerCase() ===
              targetStockCat,
        ) || null;
    }

    if (matchedSale) {
      if (matchedSaleIds.has(matchedSale.id)) {
        const err = new Error(
          `Duplicate reference to order line "${matchedSale.product}" (Batch: ${matchedSale.batch_no || "0"}).`,
        );
        err.statusCode = 409;
        throw err;
      }
      matchedSaleByItemIndex.set(idx, matchedSale);
      matchedSaleIds.add(matchedSale.id);
      keptSalesIds.add(matchedSale.id);
    }

    if (Array.isArray(item.mergedSalesIds)) {
      const extras = [];
      for (const rawMId of item.mergedSalesIds) {
        const mId = rawMId ? String(rawMId) : "";
        if (!mId) continue;
        const mSale = existingSales.find((s) => String(s.id) === mId) || null;
        if (!mSale) {
          const err = new Error(
            `Merged order line reference (${mId}) is stale or does not belong to order ${parentOrderNo}. Please refresh and try again.`,
          );
          err.statusCode = 409;
          throw err;
        }
        if (matchedSale && String(mSale.id) === String(matchedSale.id)) {
          continue;
        }
        if (keptSalesIds.has(String(mSale.id))) {
          const err = new Error(
            `Duplicate merged order line reference (${mId}) on order ${parentOrderNo}.`,
          );
          err.statusCode = 409;
          throw err;
        }
        const mDelivered = deliveredMap.get(mSale.id) || 0;
        const mHasDeliveredCh = allLinkedChallans.some(
          (c) =>
            c.sales_id === mSale.id &&
            c.status === "Delivered" &&
            !c.is_cancelled,
        );
        if (mDelivered > 0 || mHasDeliveredCh) {
          const err = new Error(
            `Cannot merge duplicate line for "${mSale.product}" (Batch: ${mSale.batch_no || "0"}) because line ${mSale.id} already has delivered quantities.`,
          );
          err.statusCode = 409;
          throw err;
        }
        matchedSaleIds.add(mSale.id);
        keptSalesIds.add(String(mSale.id));
        extras.push(mSale);
      }
      if (extras.length > 0) {
        extraMergedSalesByItemIndex.set(idx, extras);
      }
    }
  }

  const isPChallanScoped =
    typeof orderIdentifier === "string" &&
    orderIdentifier.startsWith("P-");

  const scopedExistingSales = isPChallanScoped
    ? existingSales.filter((s) =>
        allLinkedChallans.some(
          (c) =>
            c.sales_id === s.id &&
            c.challan_no === orderIdentifier &&
            !c.is_cancelled,
        ),
      )
    : existingSales;

  // Validate explicit originalSalesIds contract when provided
  if (hasOriginalSalesIds) {
    for (const s of scopedExistingSales) {
      if (!originalSalesIdSet.has(String(s.id))) {
        const err = new Error(
          `Order ${parentOrderNo} has changed or the edit payload is incomplete (missing line "${s.product}"). Please refresh and try again.`,
        );
        err.statusCode = 409;
        throw err;
      }
    }
    const existingSaleIdSet = new Set(existingSales.map((s) => String(s.id)));
    for (const origId of originalSalesIdSet) {
      if (!existingSaleIdSet.has(origId)) {
        const err = new Error(
          `Order ${parentOrderNo} is stale (line ${origId} no longer exists). Please refresh and try again.`,
        );
        err.statusCode = 409;
        throw err;
      }
    }
  } else {
    // Reject callers that omit originalSalesIds when attempting to add or remove lines
    if (removedSalesIdSet.size > 0) {
      const err = new Error(
        `Order ${parentOrderNo} update contract requires originalSalesIds when removing lines.`,
      );
      err.statusCode = 409;
      throw err;
    }
    for (let idx = 0; idx < normalizedItems.length; idx++) {
      if (!matchedSaleByItemIndex.has(idx)) {
        const err = new Error(
          `Order ${parentOrderNo} update contract requires originalSalesIds when adding new lines.`,
        );
        err.statusCode = 409;
        throw err;
      }
    }
  }

  // Validate removedSalesIds consistency
  const existingSaleIdSet = new Set(existingSales.map((s) => String(s.id)));
  for (const remId of removedSalesIdSet) {
    if (!existingSaleIdSet.has(remId)) {
      const err = new Error(
        `Cannot remove line ${remId} because it no longer exists on order ${parentOrderNo}. Please refresh and try again.`,
      );
      err.statusCode = 409;
      throw err;
    }
    if (keptSalesIds.has(remId)) {
      const err = new Error(
        `Inconsistent update payload: line ${remId} cannot be both kept and removed.`,
      );
      err.statusCode = 409;
      throw err;
    }
  }

  // Validate quantities and product changes for matched items
  for (let idx = 0; idx < normalizedItems.length; idx++) {
    const item = normalizedItems[idx];
    const prodName = (item.productName || item.product || "").trim();
    const matchedSale = matchedSaleByItemIndex.get(idx);

    if (matchedSale) {
      const deliveredQty = deliveredMap.get(matchedSale.id) || 0;
      const newQty = Number(item.quantity || 0);
      if (!Number.isFinite(newQty) || !Number.isInteger(newQty) || newQty <= 0) {
        const err = new Error(
          `Quantity must be a positive integer for ${matchedSale.product}.`,
        );
        err.statusCode = 400;
        throw err;
      }
      if (newQty < deliveredQty) {
        const err = new Error(
          `Quantity cannot be reduced below the delivered quantity (${deliveredQty}) for ${matchedSale.product}.`,
        );
        err.statusCode = 400;
        throw err;
      }
      const activeSrCond = (await hasReturnCancellationColumns(client))
        ? "AND COALESCE(status, 'Active') != 'Cancelled'"
        : "";
      const linkedRetRes = await client.query(
        `SELECT COALESCE(SUM(quantity), 0) AS returned_qty
         FROM sales_returns
         WHERE sales_id = $1 AND return_type = 'sales_linked' ${activeSrCond}`,
        [matchedSale.id],
      );
      const linkedReturnedQty = Number(linkedRetRes.rows?.[0]?.returned_qty || 0);
      if (linkedReturnedQty > 0 && newQty < linkedReturnedQty) {
        const err = new Error(
          `Quantity cannot be reduced below the returned quantity (${linkedReturnedQty}) for ${matchedSale.product}.`,
        );
        err.statusCode = 409;
        throw err;
      }
      if (
        deliveredQty > 0 &&
        prodName.toLowerCase() !==
          (matchedSale.product || "").trim().toLowerCase()
      ) {
        const err = new Error(
          "Cannot change product name on a partially delivered item.",
        );
        err.statusCode = 400;
        throw err;
      }
    }
  }

  // Handle omitted items: require explicit removal; reject silent omissions with HTTP 409
  const updatedSales = [];
  const removedSalesDetails = [];

  for (const s of existingSales) {
    const isKept = keptSalesIds.has(s.id);
    if (!isKept) {
      if (isPChallanScoped && !scopedExistingSales.some((sc) => sc.id === s.id)) {
        // Sibling item outside this P- challan scope; preserve unchanged.
        updatedSales.push(s);
        continue;
      }

      if (!removedSalesIdSet.has(String(s.id))) {
        const err = new Error(
          `Incomplete order update: "${s.product}" (Batch: ${s.batch_no || "0"}) was omitted from the request without explicit removal. Refresh the order and try again.`,
        );
        err.statusCode = 409;
        throw err;
      }

      const deliveredQty = deliveredMap.get(s.id) || 0;
      const hasDeliveredChallan = allLinkedChallans.some(
        (c) => c.sales_id === s.id && c.status === "Delivered" && !c.is_cancelled,
      );
      if (deliveredQty > 0 || hasDeliveredChallan) {
        const err = new Error(
          `Cannot remove "${s.product}" (Batch: ${s.batch_no || "0"}) because ${deliveredQty} unit(s) have already been delivered.`,
        );
        err.statusCode = 409;
        throw err;
      }

      const oldCancelledQty = Number(s.cancelled_qty || 0);
      const oldQty = Math.max(0, Number(s.ordered_qty || 0) - oldCancelledQty);
      if (oldQty > 0) {
        await restoreStock(
          s.product,
          s.batch_no || "0",
          oldQty,
          s.stock_category || "Available",
          client,
          {
            sourceType: "order_group_remove_restore",
            sourceId: s.id,
            batchId: s.batch_id || null,
            productId: s.product_id || null,
            effectiveDate: finalDate,
            notes: `Order ${parentOrderNo} line removal`,
            actor,
          },
        );
        await resolveNegativeStock(s.product, client, {
          sourceId: s.id,
          effectiveDate: finalDate,
          actor,
        });
      }
      await client.query(
        "DELETE FROM challans WHERE sales_id = $1 AND status != 'Delivered'",
        [s.id],
      );
      await client.query("DELETE FROM sales WHERE id = $1", [s.id]);
      removedSalesDetails.push(s);
    }
  }

  // Determine group CH- and P- numbers
  const existingCH =
    allLinkedChallans.find(
      (c) =>
        (c.challan_no.startsWith("CH-") || c.challan_no.startsWith("CH")) &&
        !c.is_cancelled &&
        c.status !== "Delivered",
    ) ||
    allLinkedChallans.find(
      (c) =>
        (c.challan_no.startsWith("CH-") || c.challan_no.startsWith("CH")) &&
        !c.is_cancelled,
    );
  let chGroupNum = existingCH ? existingCH.challan_no : null;

  const existingP = allLinkedChallans.find(
    (c) => c.challan_no.startsWith("P-") && !c.is_cancelled,
  );
  let pGroupNum = existingP ? existingP.challan_no : null;
  if (!pGroupNum) {
    pGroupNum = chGroupNum ? chGroupNum.replace(/^CH-?/, "P-") : null;
  }

  // Determine status for new challans/sales when adding items to a confirmed order
  const isOrderConfirmed = existingSales.some(s => s.status === "Confirmed") ||
    allLinkedChallans.some(c => !c.is_cancelled && c.status === "Confirmed");
  const newChallanStatus = isOrderConfirmed ? "Confirmed" : "Pending";

  const runningStockMap = new Map();

  for (let idx = 0; idx < normalizedItems.length; idx++) {
    const item = normalizedItems[idx];
    const prodName = (item.productName || item.product || "").trim();
    if (!prodName) continue;

    const rawBatch =
      item.batchNo !== undefined ? item.batchNo : item.batch_no;
    const isSpecified = isBatchSpecified(rawBatch);
    const batchNo = isSpecified ? String(rawBatch).trim() : null;
    const stockCat =
      item.stockCategory || item.stock_category || "Available";
    const notes =
      item.notes !== undefined ? item.notes : item.remarks || "";
    const newRequestedQty = Number(item.quantity || 0);

    const matchedSale = matchedSaleByItemIndex.get(idx) || null;

    if (matchedSale) {
      const deliveredQty = deliveredMap.get(matchedSale.id) || 0;
      const oldOrderedQty = Number(matchedSale.ordered_qty || 0);
      const oldCancelledQty = Number(matchedSale.cancelled_qty || 0);
      const oldProduct = (matchedSale.product || "").trim();
      const productChanged = prodName.toLowerCase() !== oldProduct.toLowerCase();

      let updateCol = "available_qty";
      if (stockCat === "Damage") updateCol = "damage_qty";
      else if (stockCat === "Display") updateCol = "display_qty";

      const poolKey = `${prodName.trim().toLowerCase()}||${(batchNo || "0").trim().toLowerCase()}||${updateCol}`;

      // 1. Restore stock previously deducted for the undelivered, non-cancelled portion of this sale
      const oldUndeliveredQty = Math.max(
        0,
        oldOrderedQty - deliveredQty - oldCancelledQty,
      );
      if (oldUndeliveredQty > 0) {
        const oldStockCat = matchedSale.stock_category || stockCat;
        let oldUpdateCol = "available_qty";
        if (oldStockCat === "Damage") oldUpdateCol = "damage_qty";
        else if (oldStockCat === "Display") oldUpdateCol = "display_qty";
        const oldPoolKey = `${oldProduct.trim().toLowerCase()}||${(matchedSale.batch_no || "0").trim().toLowerCase()}||${oldUpdateCol}`;

        await restoreStock(
          oldProduct,
          matchedSale.batch_no || "0",
          oldUndeliveredQty,
          oldStockCat,
          client,
          {
            sourceType: "order_group_edit_restore",
            sourceId: matchedSale.id,
            batchId: matchedSale.batch_id || null,
            productId: matchedSale.product_id || null,
            effectiveDate: finalDate,
            notes: `Order ${parentOrderNo} group edit restore`,
            actor,
          },
        );
        if (productChanged) {
          await resolveNegativeStock(oldProduct, client, {
            sourceId: matchedSale.id,
            effectiveDate: finalDate,
            actor,
          });
        }
        if (runningStockMap.has(oldPoolKey)) {
          runningStockMap.set(oldPoolKey, runningStockMap.get(oldPoolKey) + oldUndeliveredQty);
        }
      }

      // 1b. If duplicate rows were consolidated into this line, restore and remove secondary rows first
      const extraMerged = extraMergedSalesByItemIndex.get(idx) || [];
      for (const extraSale of extraMerged) {
        const extraCancelledQty = Number(extraSale.cancelled_qty || 0);
        const extraOrderedQty = Math.max(
          0,
          Number(extraSale.ordered_qty || 0) - extraCancelledQty,
        );
        if (extraOrderedQty > 0) {
          const extraStockCat = extraSale.stock_category || stockCat;
          let extraUpdateCol = "available_qty";
          if (extraStockCat === "Damage") extraUpdateCol = "damage_qty";
          else if (extraStockCat === "Display") extraUpdateCol = "display_qty";
          const extraPoolKey = `${(extraSale.product || "").trim().toLowerCase()}||${(extraSale.batch_no || "0").trim().toLowerCase()}||${extraUpdateCol}`;

          await restoreStock(
            extraSale.product,
            extraSale.batch_no || "0",
            extraOrderedQty,
            extraStockCat,
            client,
            {
              sourceType: "order_group_merge_restore",
              sourceId: extraSale.id,
              batchId: extraSale.batch_id || null,
              productId: extraSale.product_id || null,
              effectiveDate: finalDate,
              notes: `Order ${parentOrderNo} duplicate line merge`,
              actor,
            },
          );
          await resolveNegativeStock(extraSale.product, client, {
            sourceId: extraSale.id,
            effectiveDate: finalDate,
            actor,
          });
          if (runningStockMap.has(extraPoolKey)) {
            runningStockMap.set(
              extraPoolKey,
              runningStockMap.get(extraPoolKey) + extraOrderedQty,
            );
          }
        }
        await client.query(
          "DELETE FROM challans WHERE sales_id = $1 AND status != 'Delivered'",
          [extraSale.id],
        );
        await client.query("DELETE FROM sales WHERE id = $1", [extraSale.id]);
      }

      // 2. Query available stock for the target product & batch
      let totalAvailable;
      if (runningStockMap.has(poolKey)) {
        totalAvailable = runningStockMap.get(poolKey);
      } else {
        let bQuery =
          `SELECT id, batch_number, "${updateCol}" FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))`;
        let bParams = [prodName];
        if (isSpecified) {
          bQuery += " AND LOWER(TRIM(batch_number)) = LOWER(TRIM($2))";
          bParams.push(batchNo);
        }
        bQuery += " ORDER BY date ASC, id ASC FOR UPDATE";

        const batchesResult = await client.query(bQuery, bParams);
        totalAvailable = batchesResult.rows.reduce(
          (sum, b) => sum + Number(b[updateCol] || 0),
          0,
        );
      }

      // 3. Compute fulfillable (CH-) and pending (P-) quantities based on available stock
      const effectiveCancelledQty = Math.min(
        oldCancelledQty,
        Math.max(0, newRequestedQty - deliveredQty),
      );
      const newPendingQty = Math.max(
        0,
        newRequestedQty - deliveredQty - effectiveCancelledQty,
      );
      const fulfillableQty = Math.min(newPendingQty, Math.max(0, totalAvailable));
      const pDraftQty = Math.max(0, newPendingQty - fulfillableQty);

      runningStockMap.set(poolKey, totalAvailable - newPendingQty);

      // 4. Deduct the new undelivered quantity from stock
      let actualBatchNo = batchNo;
      if (newPendingQty > 0) {
        actualBatchNo = await deductStock(
          prodName,
          batchNo,
          newPendingQty,
          stockCat,
          client,
          {
            sourceType: "order_group_edit_deduct",
            sourceId: matchedSale.id,
            effectiveDate: finalDate,
            notes: `Order ${parentOrderNo} group edit deduction`,
            actor,
          },
        );
      }
      await resolveNegativeStock(prodName, client, {
        sourceId: matchedSale.id,
        effectiveDate: finalDate,
        actor,
      });

      // 5. Update Sale record
      let newStatus = matchedSale.status === "Confirmed" ? "Confirmed" : "Pending";
      if (newPendingQty === 0 && deliveredQty > 0) {
        newStatus = "Delivered";
      } else if (newPendingQty === 0 && effectiveCancelledQty > 0) {
        newStatus = "Cancelled";
      } else if (deliveredQty > 0 || (pDraftQty > 0 && fulfillableQty > 0)) {
        newStatus = "Partial";
      }

      const rate = Number(matchedSale.rate || 0);
      const totalPrice = newRequestedQty * rate;
      const effectiveBatchNo =
        actualBatchNo || batchNo || matchedSale.batch_no || null;
      const batchIdentity = await resolveBatchIdentity(
        prodName,
        effectiveBatchNo || "0",
        client,
      );
      const resolvedProductId =
        batchIdentity.productId || matchedSale.product_id || null;
      const resolvedBatchId =
        batchIdentity.batchId ||
        (!productChanged &&
        normBatchToken(effectiveBatchNo) === normBatchToken(matchedSale.batch_no)
          ? matchedSale.batch_id
          : null);

      const updateSaleRes = await client.query(
        `UPDATE sales SET 
          customer = $1, client_phone = $2, product = $3, 
          ordered_qty = $4, pending_qty = $5, cancelled_qty = $6, total_price = $7,
          batch_no = COALESCE($8, batch_no), stock_category = $9,
          remarks = $10, status = $11, order_date = $12,
          product_id = $13, batch_id = $14, updated_at = CURRENT_TIMESTAMP
         WHERE id = $15 RETURNING *`,
        [
          finalCustomer,
          finalPhone,
          prodName,
          newRequestedQty,
          newPendingQty,
          effectiveCancelledQty,
          totalPrice,
          effectiveBatchNo,
          stockCat,
          notes || matchedSale.remarks || "",
          newStatus,
          finalDate,
          resolvedProductId,
          resolvedBatchId,
          matchedSale.id,
        ],
      );
      updatedSales.push(updateSaleRes.rows[0]);

      // 6. Synchronize active CH- challan(s)
      const activeCHChallansForSale = await client.query(
        `SELECT * FROM challans 
         WHERE sales_id = $1 AND (challan_no LIKE 'CH-%' OR challan_no LIKE 'CH%') 
           AND is_cancelled = FALSE AND status != 'Delivered'
         ORDER BY created_at ASC, id ASC`,
        [matchedSale.id],
      );

      if (fulfillableQty > 0) {
        if (!chGroupNum) {
          chGroupNum = await getNextChallanNumber("CH-", client);
        }
        if (activeCHChallansForSale.rows.length > 0) {
          let remainingCH = fulfillableQty;
          for (let i = 0; i < activeCHChallansForSale.rows.length; i++) {
            const chRow = activeCHChallansForSale.rows[i];
            if (remainingCH > 0) {
              const allocate = (i === activeCHChallansForSale.rows.length - 1)
                ? remainingCH
                : Math.min(remainingCH, Number(chRow.quantity || 0));
              await client.query(
                `UPDATE challans SET customer = $1, client_phone = $2, product = $3, 
                 batch_no = COALESCE($4, batch_no), quantity = $5, stock_category = $6, 
                 notes = $7, product_id = $8, batch_id = $9, updated_at = CURRENT_TIMESTAMP WHERE id = $10`,
                [
                  finalCustomer,
                  finalPhone,
                  prodName,
                  effectiveBatchNo || "0",
                  allocate,
                  stockCat,
                  notes || "",
                  resolvedProductId,
                  resolvedBatchId,
                  chRow.id,
                ],
              );
              remainingCH -= allocate;
            } else {
              await client.query("DELETE FROM challans WHERE id = $1", [chRow.id]);
            }
          }
        } else {
          await client.query(
            `INSERT INTO challans 
            (challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, stock_category, product_id, batch_id, is_printed, is_built, is_cancelled) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_DATE, $9, $10, $11, $12, FALSE, FALSE, FALSE)`,
            [
              chGroupNum,
              matchedSale.id,
              finalCustomer,
              finalPhone,
              prodName,
              effectiveBatchNo || "0",
              fulfillableQty,
              newChallanStatus,
              notes,
              stockCat,
              resolvedProductId,
              resolvedBatchId,
            ],
          );
        }
      } else {
        for (const chRow of activeCHChallansForSale.rows) {
          await client.query("DELETE FROM challans WHERE id = $1", [chRow.id]);
        }
      }

      // 7. Synchronize active P- draft challan(s)
      const existingDraftP = await client.query(
        `SELECT * FROM challans 
         WHERE sales_id = $1 AND challan_no LIKE 'P-%' 
           AND is_cancelled = FALSE AND status != 'Delivered' 
         ORDER BY created_at ASC, id ASC`,
        [matchedSale.id],
      );

      if (pDraftQty > 0) {
        if (!pGroupNum) {
          if (chGroupNum) {
            pGroupNum = chGroupNum.replace(/^CH-?/, "P-");
          } else {
            pGroupNum = await getNextChallanNumber("P-", client);
          }
        }
        if (existingDraftP.rows.length > 0) {
          const primaryP = existingDraftP.rows[0];
          const pStatus = "Pending";
          await client.query(
            `UPDATE challans SET 
              customer = $1, client_phone = $2, product = $3, 
              quantity = $4, notes = $5, stock_category = $6, 
              batch_no = COALESCE($7, batch_no), status = $8, product_id = $9, batch_id = $10, updated_at = CURRENT_TIMESTAMP 
             WHERE id = $11`,
            [
              finalCustomer,
              finalPhone,
              prodName,
              pDraftQty,
              notes,
              stockCat,
              effectiveBatchNo || "0",
              pStatus,
              resolvedProductId,
              resolvedBatchId,
              primaryP.id,
            ],
          );
          for (let d = 1; d < existingDraftP.rows.length; d++) {
            await client.query("DELETE FROM challans WHERE id = $1", [
              existingDraftP.rows[d].id,
            ]);
          }
        } else {
          const initialPStatus = "Pending";
          await client.query(
            `INSERT INTO challans 
            (challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, stock_category, product_id, batch_id, is_printed, is_built, is_cancelled) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_DATE, $9, $10, $11, $12, FALSE, FALSE, FALSE)`,
            [
              pGroupNum,
              matchedSale.id,
              finalCustomer,
              finalPhone,
              prodName,
              effectiveBatchNo || "0",
              pDraftQty,
              initialPStatus,
              notes,
              stockCat,
              resolvedProductId,
              resolvedBatchId,
            ],
          );
        }
      } else {
        for (const pRow of existingDraftP.rows) {
          await client.query("DELETE FROM challans WHERE id = $1", [pRow.id]);
        }
      }
    } else {
      // New item added (or re-added) to order: determine fulfillment from eligible available stock
      let updateCol = "available_qty";
      if (stockCat === "Damage") updateCol = "damage_qty";
      else if (stockCat === "Display") updateCol = "display_qty";

      const poolKey = `${prodName.trim().toLowerCase()}||${(batchNo || "0").trim().toLowerCase()}||${updateCol}`;

      let totalAvailable;
      if (runningStockMap.has(poolKey)) {
        totalAvailable = runningStockMap.get(poolKey);
      } else {
        let bQuery =
          "SELECT id, batch_number, available_qty, display_qty, damage_qty FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))";
        let bParams = [prodName];
        if (isSpecified) {
          bQuery += " AND LOWER(TRIM(batch_number)) = LOWER(TRIM($2))";
          bParams.push(batchNo);
        }
        bQuery += " ORDER BY date ASC, id ASC FOR UPDATE";

        const batchesResult = await client.query(bQuery, bParams);
        totalAvailable = batchesResult.rows.reduce(
          (sum, b) => sum + Number(b[updateCol] || 0),
          0,
        );
      }

      const fulfillableQty = Math.min(
        newRequestedQty,
        Math.max(0, totalAvailable),
      );
      const pendingRemaining = newRequestedQty - fulfillableQty;

      runningStockMap.set(poolKey, totalAvailable - newRequestedQty);

      const newSaleId = uid();

      // Deduct stock transactionally exactly once
      const actualBatchNo = await deductStock(
        prodName,
        batchNo,
        newRequestedQty,
        stockCat,
        client,
        {
          sourceType: "sale_create",
          sourceId: newSaleId,
          idempotencyPrefix: `sale_create:${newSaleId}`,
          effectiveDate: finalDate,
          notes: `Order ${parentOrderNo} new item`,
          actor,
        },
      );
      await resolveNegativeStock(prodName, client, {
        sourceId: newSaleId,
        effectiveDate: finalDate,
        actor,
      });

      const rate = Number(item.rate || 0);
      const GST = Number(item.GST || 0);
      const totalPrice = newRequestedQty * rate;

      let saleStatus = "Pending";
      if (pendingRemaining > 0 && fulfillableQty > 0) {
        saleStatus = "Partial";
      }

      const effectiveBatchNo = actualBatchNo || batchNo || null;
      const batchIdentity = await resolveBatchIdentity(
        prodName,
        effectiveBatchNo || "0",
        client,
      );

      const newSaleRes = await client.query(
        `INSERT INTO sales 
        (id, order_no, customer, client_phone, product, category, ordered_qty, delivered_qty, pending_qty, rate, "GST", total_price, order_date, value_category, batch_no, remarks, status, stock_category, damage_qty, product_id, batch_id, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9, $10, $11, $12, 'Standard', $13, $14, $15, $16, 0, $17, $18, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) RETURNING *`,
        [
          newSaleId,
          parentOrderNo,
          finalCustomer,
          finalPhone,
          prodName,
          parentCategory,
          newRequestedQty,
          newRequestedQty,
          rate,
          GST,
          totalPrice,
          finalDate,
          effectiveBatchNo,
          notes,
          saleStatus,
          stockCat,
          batchIdentity.productId,
          batchIdentity.batchId,
        ],
      );
      const newSale = newSaleRes.rows[0];
      updatedSales.push(newSale);

      // Case A & B: Allocate fulfillable stock to active CH- challan
      if (fulfillableQty > 0) {
        if (!chGroupNum) {
          chGroupNum = await getNextChallanNumber("CH-", client);
        }
        await client.query(
          `INSERT INTO challans 
          (challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, stock_category, product_id, batch_id, is_printed, is_built, is_cancelled) 
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_DATE, $9, $10, $11, $12, FALSE, FALSE, FALSE)`,
          [
            chGroupNum,
            newSale.id,
            finalCustomer,
            finalPhone,
            prodName,
            effectiveBatchNo || "0",
            fulfillableQty,
            newChallanStatus,
            notes,
            stockCat,
            batchIdentity.productId,
            batchIdentity.batchId,
          ],
        );
      }

      // Case B & C: Allocate unfulfilled remainder to P- pending challan
      if (pendingRemaining > 0) {
        if (!pGroupNum) {
          if (chGroupNum) {
            pGroupNum = chGroupNum.replace(/^CH-?/, "P-");
          } else {
            pGroupNum = await getNextChallanNumber("P-", client);
          }
        }
        await client.query(
          `INSERT INTO challans 
          (challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, stock_category, product_id, batch_id, is_printed, is_built, is_cancelled) 
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_DATE, $9, $10, $11, $12, FALSE, FALSE, FALSE)`,
          [
            pGroupNum,
            newSale.id,
            finalCustomer,
            finalPhone,
            prodName,
            effectiveBatchNo || "0",
            pendingRemaining,
            "Pending",
            notes,
            stockCat,
            batchIdentity.productId,
            batchIdentity.batchId,
          ],
        );
      }
    }
  }

  return {
    success: true,
    orderNo: parentOrderNo,
    items: updatedSales,
    oldSales: existingSales,
    removedSales: removedSalesDetails,
  };
}

app.put("/api/orders/group/:orderNo", async (req, res) => {
  const { orderNo } = req.params;
  try {
    const actor = resolveActor(req);
    const result = await db.withTransaction(async (client) => {
      return await handleOrderGroupUpdate(orderNo, req.body, client, actor);
    });
    await logAudit(req, {
      module: "sales",
      action: "UPDATE",
      entityType: "order_group",
      entityId: orderNo,
      entityName: `${orderNo} - ${req.body.customer || req.body.client_name || ""}`.trim(),
      summary: `Updated order group ${orderNo} for ${req.body.customer || req.body.client_name || "customer"} (${result.items.length} kept, ${result.removedSales.length} removed)`,
      oldData: result.oldSales,
      newData: {
        request: req.body,
        updatedItems: result.items,
        removedSales: result.removedSales,
      },
    });
    res.json({
      success: result.success,
      orderNo: result.orderNo,
      items: result.items,
    });
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("PUT /api/orders/group error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

function validateChallanGroupContract(
  existingItems,
  items,
  body,
  docLabel = "challan",
  salesResRows = [],
) {
  const normBatch = (b) =>
    b !== undefined && b !== null && String(b).trim() !== ""
      ? String(b).trim().toLowerCase()
      : "0";

  const rawOrigCh = Array.isArray(body?.originalChallanIds)
    ? body.originalChallanIds.map((v) => String(v)).filter(Boolean)
    : [];
  const rawRemCh = Array.isArray(body?.removedChallanIds)
    ? body.removedChallanIds.map((v) => String(v)).filter(Boolean)
    : [];
  const rawOrigSales = Array.isArray(body?.originalSalesIds)
    ? body.originalSalesIds.map((v) => String(v)).filter(Boolean)
    : [];
  const rawRemSales = Array.isArray(body?.removedSalesIds)
    ? body.removedSalesIds.map((v) => String(v)).filter(Boolean)
    : [];

  const hasOriginalChallanIds = Array.isArray(body?.originalChallanIds);
  const hasOriginalSalesIds = Array.isArray(body?.originalSalesIds);
  const originalChallanIdSet = new Set(rawOrigCh);
  const removedChallanIdSet = new Set(rawRemCh);
  const originalSalesIdSet = new Set(rawOrigSales);
  const removedSalesIdSet = new Set(rawRemSales);

  if (hasOriginalChallanIds && rawOrigCh.length !== originalChallanIdSet.size) {
    const err = new Error(
      `Duplicate IDs in originalChallanIds for ${docLabel}. Please refresh and try again.`,
    );
    err.statusCode = 409;
    throw err;
  }
  if (rawRemCh.length !== removedChallanIdSet.size) {
    const err = new Error(
      `Duplicate IDs in removedChallanIds for ${docLabel}. Please refresh and try again.`,
    );
    err.statusCode = 409;
    throw err;
  }
  if (hasOriginalSalesIds && rawOrigSales.length !== originalSalesIdSet.size) {
    const err = new Error(
      `Duplicate IDs in originalSalesIds for ${docLabel}. Please refresh and try again.`,
    );
    err.statusCode = 409;
    throw err;
  }
  if (rawRemSales.length !== removedSalesIdSet.size) {
    const err = new Error(
      `Duplicate IDs in removedSalesIds for ${docLabel}. Please refresh and try again.`,
    );
    err.statusCode = 409;
    throw err;
  }

  const existingIdSet = new Set(
    existingItems.map((ei) => String(ei.id)).filter(Boolean),
  );
  const existingSaleIdSet = new Set(
    [
      ...salesResRows.map((s) => s.id),
      ...existingItems.map((ei) => ei.sales_id),
    ]
      .filter(Boolean)
      .map(String),
  );

  if (hasOriginalChallanIds) {
    for (const ei of existingItems) {
      if (!originalChallanIdSet.has(String(ei.id))) {
        const err = new Error(
          `Incomplete ${docLabel} update: missing line "${ei.product}" (Batch: ${ei.batch_no || "0"}). Please refresh and try again.`,
        );
        err.statusCode = 409;
        throw err;
      }
    }
    for (const origId of originalChallanIdSet) {
      if (!existingIdSet.has(origId)) {
        const err = new Error(
          `Stale ${docLabel} update: line ${origId} no longer exists. Please refresh and try again.`,
        );
        err.statusCode = 409;
        throw err;
      }
    }
  }

  if (hasOriginalSalesIds) {
    for (const ei of existingItems) {
      if (ei.sales_id && !originalSalesIdSet.has(String(ei.sales_id))) {
        const err = new Error(
          `Incomplete ${docLabel} update: missing sales line for "${ei.product}" (Batch: ${ei.batch_no || "0"}). Please refresh and try again.`,
        );
        err.statusCode = 409;
        throw err;
      }
    }
    for (const origSaleId of originalSalesIdSet) {
      if (!existingSaleIdSet.has(origSaleId)) {
        const err = new Error(
          `Stale ${docLabel} update: sales line ${origSaleId} no longer exists. Please refresh and try again.`,
        );
        err.statusCode = 409;
        throw err;
      }
    }
  }

  // Validate unknown IDs in removed sets
  for (const remChId of removedChallanIdSet) {
    if (!existingIdSet.has(remChId)) {
      const err = new Error(
        `Cannot remove ${docLabel} line ${remChId} because it no longer exists. Please refresh and try again.`,
      );
      err.statusCode = 409;
      throw err;
    }
  }
  for (const remSaleId of removedSalesIdSet) {
    if (!existingSaleIdSet.has(remSaleId)) {
      const err = new Error(
        `Cannot remove sales line ${remSaleId} because it no longer exists. Please refresh and try again.`,
      );
      err.statusCode = 409;
      throw err;
    }
  }

  // Strictly match each incoming item to an existing row by ID first,
  // then unique (product, normalized batch) identity (never by array index).
  const matchedChallanByItemIndex = new Map();
  const matchedChallanIds = new Set();
  const inputItemIds = new Set();
  const inputSalesIds = new Set();

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    const prodName = (item.productName || item.product || "").trim();
    const targetBatchNorm = normBatch(
      item.batchNo !== undefined ? item.batchNo : item.batch_no,
    );

    let matchedEi = null;
    if (item.id) {
      const itemIdStr = String(item.id);
      matchedEi =
        existingItems.find((ei) => String(ei.id) === itemIdStr) || null;
      if (!matchedEi) {
        const err = new Error(
          `${docLabel} line reference (${itemIdStr}) is stale or does not belong to this ${docLabel}. Please refresh and try again.`,
        );
        err.statusCode = 409;
        throw err;
      }
      if (matchedChallanIds.has(String(matchedEi.id))) {
        const err = new Error(
          `Duplicate ${docLabel} line reference (${itemIdStr}).`,
        );
        err.statusCode = 409;
        throw err;
      }
    } else if (item.salesId) {
      const saleIdStr = String(item.salesId);
      if (existingSaleIdSet.size > 0 && !existingSaleIdSet.has(saleIdStr)) {
        const err = new Error(
          `Sales line reference (${saleIdStr}) is stale or does not belong to this ${docLabel}. Please refresh and try again.`,
        );
        err.statusCode = 409;
        throw err;
      }
      const candidates = existingItems.filter(
        (ei) =>
          !matchedChallanIds.has(String(ei.id)) &&
          String(ei.sales_id || "") === saleIdStr,
      );
      if (candidates.length === 1) {
        matchedEi = candidates[0];
      } else if (candidates.length > 1) {
        const exactCandidates = candidates.filter(
          (ei) =>
            (ei.product || "").trim().toLowerCase() ===
              prodName.toLowerCase() &&
            normBatch(ei.batch_no) === targetBatchNorm,
        );
        if (exactCandidates.length === 1) {
          matchedEi = exactCandidates[0];
        } else {
          const err = new Error(
            `Ambiguous ${docLabel} line match for sales ID ${saleIdStr}. Please refresh and try again.`,
          );
          err.statusCode = 409;
          throw err;
        }
      }
    } else {
      const candidates = existingItems.filter(
        (ei) =>
          !matchedChallanIds.has(String(ei.id)) &&
          (ei.product || "").trim().toLowerCase() ===
            prodName.toLowerCase() &&
          normBatch(ei.batch_no) === targetBatchNorm,
      );
      if (candidates.length === 1) {
        matchedEi = candidates[0];
      } else if (candidates.length > 1) {
        const err = new Error(
          `Ambiguous ${docLabel} line for "${prodName}" (Batch: ${targetBatchNorm}). Include line IDs and try again.`,
        );
        err.statusCode = 409;
        throw err;
      }
    }

    if (matchedEi) {
      matchedChallanByItemIndex.set(idx, matchedEi);
      matchedChallanIds.add(String(matchedEi.id));
      inputItemIds.add(String(matchedEi.id));
      if (matchedEi.sales_id) inputSalesIds.add(String(matchedEi.sales_id));
    }

    if (item.id) inputItemIds.add(String(item.id));
    if (Array.isArray(item.mergedIds)) {
      for (const mId of item.mergedIds) {
        if (!mId) continue;
        const mIdStr = String(mId);
        if (!existingIdSet.has(mIdStr)) {
          const err = new Error(
            `Merged ${docLabel} line reference (${mIdStr}) is stale or unknown.`,
          );
          err.statusCode = 409;
          throw err;
        }
        inputItemIds.add(mIdStr);
        matchedChallanIds.add(mIdStr);
      }
    }
    if (item.salesId) inputSalesIds.add(String(item.salesId));
    if (Array.isArray(item.mergedSalesIds)) {
      for (const mSaleId of item.mergedSalesIds) {
        if (!mSaleId) continue;
        const mSaleStr = String(mSaleId);
        if (existingSaleIdSet.size > 0 && !existingSaleIdSet.has(mSaleStr)) {
          const err = new Error(
            `Merged sales line reference (${mSaleStr}) is stale or unknown.`,
          );
          err.statusCode = 409;
          throw err;
        }
        inputSalesIds.add(mSaleStr);
      }
    }
  }

  for (const remChId of removedChallanIdSet) {
    if (inputItemIds.has(remChId)) {
      const err = new Error(
        `Conflicting ${docLabel} update: line ${remChId} cannot be both kept and removed.`,
      );
      err.statusCode = 409;
      throw err;
    }
  }
  for (const remSaleId of removedSalesIdSet) {
    if (inputSalesIds.has(remSaleId)) {
      const err = new Error(
        `Conflicting ${docLabel} update: sales line ${remSaleId} cannot be both kept and removed.`,
      );
      err.statusCode = 409;
      throw err;
    }
  }

  if (!hasOriginalChallanIds) {
    if (removedChallanIdSet.size > 0 || removedSalesIdSet.size > 0) {
      const err = new Error(
        `${docLabel} update contract requires originalChallanIds when removing lines.`,
      );
      err.statusCode = 409;
      throw err;
    }
    for (let idx = 0; idx < items.length; idx++) {
      if (!matchedChallanByItemIndex.has(idx)) {
        const err = new Error(
          `${docLabel} update contract requires originalChallanIds when adding lines.`,
        );
        err.statusCode = 409;
        throw err;
      }
    }
  }

  for (const ei of existingItems) {
    const isKept =
      (ei.id && inputItemIds.has(String(ei.id))) ||
      (ei.sales_id && inputSalesIds.has(String(ei.sales_id)));

    if (!isKept) {
      const isExplicitlyRemoved =
        (ei.id && removedChallanIdSet.has(String(ei.id))) ||
        (ei.sales_id && removedSalesIdSet.has(String(ei.sales_id)));
      if (!isExplicitlyRemoved) {
        const err = new Error(
          `Incomplete ${docLabel} update: "${ei.product}" (Batch: ${ei.batch_no || "0"}) was omitted without explicit removal. Refresh and try again.`,
        );
        err.statusCode = 409;
        throw err;
      }
    }
  }

  return {
    removedChallanIdSet,
    removedSalesIdSet,
    matchedChallanByItemIndex,
    inputItemIds,
    inputSalesIds,
  };
}

app.put("/api/challans/group/:challanNumber", async (req, res) => {
  let { challanNumber } = req.params;
  let { customer, client_name, client_phone, date, items = [] } = req.body;
  const finalCustomer = customer || client_name;
  const actor = resolveActor(req);
  try {
    const result = await db.withTransaction(async (client) => {
      // If challanNumber is an orderNo (ORD-), route to dedicated order update logic
      if (challanNumber.startsWith("ORD-")) {
        return await handleOrderGroupUpdate(challanNumber, req.body, client, actor);
      }

      let existingRes = await client.query(
        "SELECT * FROM challans WHERE challan_no = $1 ORDER BY created_at ASC, id ASC FOR UPDATE",
        [challanNumber],
      );
      let existingItems = existingRes.rows;
      let salesResRows = [];

      // If challanNumber is a P- challan (Pending OR Confirmed), route to order update logic
      // Previously only Pending P- challans were routed here, causing confirmed P- challans
      // to fall through to the main challan group logic which created duplicate challan records.
      if (challanNumber.startsWith("P-")) {
        return await handleOrderGroupUpdate(challanNumber, req.body, client, actor);
      }

      if (existingItems.length > 0) {
        const salesIds = Array.from(
          new Set(existingItems.map((ei) => ei.sales_id).filter(Boolean)),
        );
        if (salesIds.length > 0) {
          const sRes = await client.query(
            "SELECT * FROM sales WHERE id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC FOR UPDATE",
            [salesIds],
          );
          salesResRows = sRes.rows;
        }
      } else {
        const salesRes = await client.query(
          "SELECT * FROM sales WHERE order_no = $1 ORDER BY created_at ASC, id ASC FOR UPDATE",
          [challanNumber],
        );
        if (salesRes.rows.length === 0) {
          const isUuid =
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
              challanNumber,
            );
          if (isUuid) {
            const saleByIdRes = await client.query(
              "SELECT * FROM sales WHERE id = $1 FOR UPDATE",
              [challanNumber],
            );
            if (saleByIdRes.rows.length > 0) {
              const ordNo = saleByIdRes.rows[0].order_no;
              const sRes = await client.query(
                "SELECT * FROM sales WHERE order_no = $1 ORDER BY created_at ASC, id ASC FOR UPDATE",
                [ordNo],
              );
              salesResRows =
                sRes.rows.length > 0 ? sRes.rows : saleByIdRes.rows;
            }
          }
          if (salesResRows.length === 0) {
            const err = new Error("Challan or Order not found");
            err.statusCode = 404;
            throw err;
          }
        } else {
          salesResRows = salesRes.rows;
        }

        const activeChallans = await client.query(
          "SELECT * FROM challans WHERE sales_id = ANY($1::uuid[]) AND is_cancelled = FALSE ORDER BY created_at ASC, id ASC FOR UPDATE",
          [salesResRows.map((s) => s.id)],
        );
        existingItems = activeChallans.rows;
      }

      if (
        challanNumber.startsWith("CH-") &&
        existingItems.some((item) => item.status === "Delivered")
      ) {
        const err = new Error("Delivered challans are read-only.");
        err.statusCode = 400;
        throw err;
      }

      if (!items || !Array.isArray(items) || items.length === 0) {
        const err = new Error("At least one product item is required.");
        err.statusCode = 400;
        throw err;
      }

      const parentSale = salesResRows.length > 0 ? salesResRows[0] : null;
      items = normalizeOrderItems(
        items,
        parentSale ? parentSale.category : "Regular",
      );

      if (items.length === 0) {
        const err = new Error("At least one valid product item is required.");
        err.statusCode = 400;
        throw err;
      }

      const parentOrderNo = parentSale
        ? parentSale.order_no
        : challanNumber.startsWith("ORD-")
          ? challanNumber
          : `ORD-${Date.now().toString(36).toUpperCase()}`;

      // Determine group prefix / numbers & target status
      let chGroupNum = null;
      let pGroupNum = null;
      let targetStatus = "Confirmed";

      const existingCH = existingItems.find(
        (c) =>
          (c.challan_no.startsWith("CH-") || c.challan_no.startsWith("CH")) &&
          c.status !== "Delivered" &&
          !c.is_cancelled,
      );
      if (existingCH) {
        chGroupNum = existingCH.challan_no;
        targetStatus = existingCH.status || "Confirmed";
      } else if (
        challanNumber.startsWith("CH-") ||
        challanNumber.startsWith("CH")
      ) {
        chGroupNum = challanNumber;
        targetStatus = "Confirmed";
      } else if (
        challanNumber.startsWith("P-") &&
        existingItems.some((c) => c.status === "Confirmed")
      ) {
        chGroupNum = challanNumber;
        targetStatus = "Confirmed";
      }

      // If chGroupNum is not yet found, check if the parent order or associated sales already have an active CH- delivery challan
      const salesIdsForOrder = Array.from(
        new Set(
          salesResRows
            .map((s) => s.id)
            .concat(existingItems.map((ei) => ei.sales_id))
            .filter(Boolean),
        ),
      );
      if (!chGroupNum) {
        const orderCHRes = await client.query(
          `SELECT challan_no, status FROM challans 
           WHERE (sales_id = ANY($1::uuid[]) OR ($2 <> '' AND sales_id IN (SELECT id FROM sales WHERE order_no = $2)))
             AND (challan_no LIKE 'CH-%' OR challan_no LIKE 'CH%') 
             AND is_cancelled = FALSE 
             AND status != 'Delivered' 
           ORDER BY created_at ASC, id ASC LIMIT 1`,
          [
            salesIdsForOrder.length > 0
              ? salesIdsForOrder
              : ["00000000-0000-0000-0000-000000000000"],
            parentOrderNo || "",
          ],
        );
        if (orderCHRes.rows.length > 0) {
          chGroupNum = orderCHRes.rows[0].challan_no;
          targetStatus = orderCHRes.rows[0].status || "Confirmed";
        } else if (challanNumber.startsWith("P-")) {
          chGroupNum = challanNumber.replace(/^P-?/, "CH-");
        }
      }

      const existingP = existingItems.find(
        (c) =>
          c.challan_no.startsWith("P-") &&
          c.status === "Pending" &&
          !c.is_cancelled,
      );
      if (existingP) {
        pGroupNum = existingP.challan_no;
      } else if (
        challanNumber.startsWith("P-") &&
        !existingItems.some((c) => c.status === "Confirmed")
      ) {
        pGroupNum = challanNumber;
      }

      if (!pGroupNum) {
        const orderPRes = await client.query(
          `SELECT challan_no FROM challans 
           WHERE (sales_id = ANY($1::uuid[]) OR ($2 <> '' AND sales_id IN (SELECT id FROM sales WHERE order_no = $2)))
             AND challan_no LIKE 'P-%' 
             AND is_cancelled = FALSE 
             AND status != 'Delivered' 
           ORDER BY created_at ASC, id ASC LIMIT 1`,
          [
            salesIdsForOrder.length > 0
              ? salesIdsForOrder
              : ["00000000-0000-0000-0000-000000000000"],
            parentOrderNo || "",
          ],
        );
        if (orderPRes.rows.length > 0) {
          pGroupNum = orderPRes.rows[0].challan_no;
        } else if (chGroupNum) {
          pGroupNum = chGroupNum.replace(/^CH-?/, "P-");
        } else if (challanNumber.startsWith("P-")) {
          pGroupNum = challanNumber;
        }
      }

      const {
        removedChallanIdSet,
        removedSalesIdSet,
        matchedChallanByItemIndex,
        inputItemIds: validatedInputItemIds,
        inputSalesIds: validatedInputSalesIds,
      } = validateChallanGroupContract(
        existingItems,
        items,
        req.body,
        "challan",
        salesResRows,
      );

      // Fetch delivered quantities across all linked challans BEFORE any stock mutation
      const deliveredQtyMap = new Map();
      const deliveredChallansBySaleId = new Map();
      if (salesResRows.length > 0) {
        const delAllRes = await client.query(
          "SELECT * FROM challans WHERE sales_id = ANY($1::uuid[]) AND status = 'Delivered' AND is_cancelled = FALSE",
          [salesResRows.map((s) => s.id)],
        );
        for (const s of salesResRows) {
          const delRows = delAllRes.rows.filter((c) => c.sales_id === s.id);
          deliveredChallansBySaleId.set(s.id, delRows);
          const sumDel = delRows.reduce(
            (sum, c) => sum + Number(c.quantity || 0),
            0,
          );
          deliveredQtyMap.set(
            s.id,
            Math.max(sumDel, Number(s.delivered_qty || 0)),
          );
        }
      }

      // Pre-validate every kept and removed line BEFORE any stock mutation
      for (const ei of existingItems) {
        const isKept =
          (ei.id && validatedInputItemIds.has(String(ei.id))) ||
          (ei.sales_id && validatedInputSalesIds.has(String(ei.sales_id)));
        if (!isKept && ei.sales_id) {
          const delRows = deliveredChallansBySaleId.get(ei.sales_id) || [];
          const delQty = deliveredQtyMap.get(ei.sales_id) || 0;
          if (delRows.length > 0 || delQty > 0) {
            const err = new Error(
              `Cannot remove "${ei.product}" because ${delQty || delRows.length} delivered unit(s)/challan(s) already exist.`,
            );
            err.statusCode = 409;
            throw err;
          }
        }
      }

      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx];
        const targetProdName = (item.productName || item.product || "").trim();
        const newRequestedQty = Number(item.quantity || 0);
        const matchedEi = matchedChallanByItemIndex.get(idx) || null;
        const saleId = item.salesId || matchedEi?.sales_id || null;
        const saleRecord = saleId
          ? salesResRows.find((s) => s.id === saleId) || null
          : null;
        if (saleRecord) {
          const deliveredQty = deliveredQtyMap.get(saleRecord.id) || 0;
          if (deliveredQty > 0) {
            if (newRequestedQty < deliveredQty) {
              const err = new Error(
                `Quantity cannot be reduced below the delivered quantity (${deliveredQty}).`,
              );
              err.statusCode = 400;
              throw err;
            }
            if (
              targetProdName.toLowerCase() !==
              (saleRecord.product || "").trim().toLowerCase()
            ) {
              const err = new Error(
                "Cannot change product name on a partially delivered sale.",
              );
              err.statusCode = 400;
              throw err;
            }
          }
        }
      }

      // 1. Restore ONLY undelivered, non-cancelled stock for existing items upfront
      const restoredSalesIds = new Set();
      for (const ei of existingItems) {
        if (ei.sales_id && !restoredSalesIds.has(ei.sales_id)) {
          restoredSalesIds.add(ei.sales_id);
          const sale = salesResRows.find((s) => s.id === ei.sales_id);
          const deliveredQty = sale ? deliveredQtyMap.get(sale.id) || 0 : 0;
          const oldCancelledQty = sale ? Number(sale.cancelled_qty || 0) : 0;
          const oldUndeliveredQty = sale
            ? Math.max(0, Number(sale.ordered_qty || 0) - deliveredQty - oldCancelledQty)
            : 0;
          if (sale && oldUndeliveredQty > 0) {
            await restoreStock(
              sale.product,
              sale.batch_no || "0",
              oldUndeliveredQty,
              sale.stock_category || "Available",
              client,
              {
                sourceType: "challan_group_edit_restore",
                sourceId: sale.id,
                batchId: sale.batch_id || null,
                productId: sale.product_id || null,
                effectiveDate: date || sale.order_date || new Date().toISOString().slice(0, 10),
                notes: `Challan ${challanNumber} group edit restore`,
                actor,
              },
            );
          }
        } else if (
          !ei.sales_id &&
          ei.status !== "Delivered" &&
          Number(ei.quantity || 0) > 0
        ) {
          await restoreStock(
            ei.product,
            ei.batch_no || "0",
            Number(ei.quantity),
            ei.stock_category || "Available",
            client,
            {
              sourceType: "challan_group_edit_restore",
              sourceId: ei.id,
              batchId: ei.batch_id || null,
              productId: ei.product_id || null,
              effectiveDate: date || new Date().toISOString().slice(0, 10),
              notes: `Challan ${challanNumber} orphan row restore`,
              actor,
            },
          );
        }
      }

      // 2. Handle deletion of removed items from group
      const handledRemovedSalesIds = new Set();

      for (const ei of existingItems) {
        const isKept =
          (ei.id && validatedInputItemIds.has(String(ei.id))) ||
          (ei.sales_id && validatedInputSalesIds.has(String(ei.sales_id)));

        if (!isKept) {
          if (ei.sales_id && !handledRemovedSalesIds.has(ei.sales_id)) {
            handledRemovedSalesIds.add(ei.sales_id);
            const sale = salesResRows.find((s) => s.id === ei.sales_id);
            const targetProd = (sale?.product || ei.product || "").trim();

            if (
              sale &&
              (sale.order_no === parentOrderNo ||
                challanNumber.startsWith("P-") ||
                challanNumber.startsWith("CH-") ||
                challanNumber.startsWith("CH") ||
                challanNumber.startsWith("ORD-"))
            ) {
              const deliveredChallans =
                deliveredChallansBySaleId.get(ei.sales_id) || [];
              if (
                deliveredChallans.length > 0 &&
                (removedSalesIdSet.has(String(ei.sales_id)) ||
                  removedChallanIdSet.has(String(ei.id)))
              ) {
                const err = new Error(
                  `Cannot remove "${targetProd}" because it has already-delivered challans.`,
                );
                err.statusCode = 409;
                throw err;
              }

              // Delete all non-delivered challans for this product/sale in this order
              await client.query(
                "DELETE FROM challans WHERE sales_id = $1 AND LOWER(TRIM(product)) = LOWER(TRIM($2)) AND status != 'Delivered'",
                [ei.sales_id, targetProd],
              );

              if (deliveredChallans.length === 0) {
                await client.query("DELETE FROM challans WHERE sales_id = $1", [
                  ei.sales_id,
                ]);
                await client.query("DELETE FROM sales WHERE id = $1", [
                  ei.sales_id,
                ]);
              }
            } else {
              await client.query("DELETE FROM challans WHERE id = $1", [ei.id]);
            }
          } else if (!ei.sales_id) {
            await client.query("DELETE FROM challans WHERE id = $1", [ei.id]);
          }
        }
      }

      const challanRunningStockMap = new Map();

      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx];
        const targetProdName = (item.productName || item.product || "").trim();
        if (!targetProdName) continue;

        const matchedEi = matchedChallanByItemIndex.get(idx) || null;
        let salesId = item.salesId || matchedEi?.sales_id || null;
        if (!salesId && item.id) {
          const foundEi = existingItems.find((ei) => ei.id === item.id);
          if (foundEi) salesId = foundEi.sales_id;
          else {
            const foundSale = salesResRows.find((s) => s.id === item.id);
            if (foundSale) salesId = foundSale.id;
          }
        }

        const stockCategory =
          item.stockCategory || item.stock_category || "Available";
        const rawBatchNo =
          item.batchNo !== undefined ? item.batchNo : item.batch_no;
        const isSpecified = isBatchSpecified(rawBatchNo);
        const batchNo = isSpecified ? String(rawBatchNo).trim() : null;
        const notes =
          item.notes !== undefined
            ? item.notes
            : item.remarks !== undefined
              ? item.remarks
              : "";
        const newRequestedQty = Number(item.quantity || 0);

        let saleRecord = null;
        let deliveredQty = 0;
        let rate = 0;

        if (salesId) {
          const saleRes = await client.query(
            "SELECT * FROM sales WHERE id = $1",
            [salesId],
          );
          if (saleRes.rows.length > 0) {
            saleRecord = saleRes.rows[0];
            deliveredQty =
              deliveredQtyMap.get(saleRecord.id) ??
              Number(saleRecord.delivered_qty || 0);
            rate = Number(saleRecord.rate || 0);

            if (deliveredQty > 0) {
              if (newRequestedQty < deliveredQty) {
                const err = new Error(
                  `Quantity cannot be reduced below the delivered quantity (${deliveredQty}).`,
                );
                err.statusCode = 400;
                throw err;
              }
              if (
                targetProdName.toLowerCase() !==
                (saleRecord.product || "").trim().toLowerCase()
              ) {
                const err = new Error(
                  "Cannot change product name on a partially delivered sale.",
                );
                err.statusCode = 400;
                throw err;
              }
            }
            const activeSrCondCh = (await hasReturnCancellationColumns(client))
              ? "AND COALESCE(status, 'Active') != 'Cancelled'"
              : "";
            const chRetRes = await client.query(
              `SELECT COALESCE(SUM(quantity), 0) AS returned_qty
               FROM sales_returns
               WHERE sales_id = $1 AND return_type = 'sales_linked' ${activeSrCondCh}`,
              [saleRecord.id],
            );
            const linkedReturnedQty = Number(chRetRes.rows?.[0]?.returned_qty || 0);
            if (linkedReturnedQty > 0 && newRequestedQty < linkedReturnedQty) {
              const err = new Error(
                `Quantity cannot be reduced below the returned quantity (${linkedReturnedQty}).`,
              );
              err.statusCode = 409;
              throw err;
            }
          }
        }

        let stockCol = "available_qty";
        if (stockCategory === "Damage") stockCol = "damage_qty";
        else if (stockCategory === "Display") stockCol = "display_qty";

        const chPoolKey = `${targetProdName.trim().toLowerCase()}||${(batchNo || "0").trim().toLowerCase()}||${stockCol}`;
        let tempAvail;
        if (challanRunningStockMap.has(chPoolKey)) {
          tempAvail = challanRunningStockMap.get(chPoolKey);
        } else {
          let bQuery = `SELECT "${stockCol}" FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))`;
          const bParams = [targetProdName];
          if (isSpecified) {
            bQuery += " AND LOWER(TRIM(batch_number)) = LOWER(TRIM($2))";
            bParams.push(batchNo);
          }
          const currentBatches = await client.query(bQuery, bParams);
          tempAvail = currentBatches.rows.reduce(
            (acc, r) => acc + Number(r[stockCol] || 0),
            0,
          );
        }

        const cancelledQtyForSale = saleRecord
          ? Number(saleRecord.cancelled_qty || 0)
          : 0;
        const effectiveCancelledQtyForSale = Math.min(
          cancelledQtyForSale,
          Math.max(0, newRequestedQty - deliveredQty),
        );
        const remainingToDistribute = Math.max(
          0,
          newRequestedQty - deliveredQty - effectiveCancelledQtyForSale,
        );
        const fulfillableQty = Math.min(
          remainingToDistribute,
          Math.max(0, tempAvail),
        );
        const pDraftQty = Math.max(0, remainingToDistribute - fulfillableQty);

        challanRunningStockMap.set(
          chPoolKey,
          tempAvail - remainingToDistribute,
        );

        const targetMovementSaleId = salesId || uid();

        // Deduct ONLY the undelivered/remaining stock (never re-deduct already-delivered quantities)
        let actualBatchNo = null;
        if (remainingToDistribute > 0) {
          actualBatchNo = await deductStock(
            targetProdName,
            batchNo,
            remainingToDistribute,
            stockCategory,
            client,
            {
              sourceType: saleRecord ? "challan_group_edit_deduct" : "sale_create",
              sourceId: targetMovementSaleId,
              idempotencyPrefix: saleRecord ? null : `sale_create:${targetMovementSaleId}`,
              effectiveDate: date || new Date().toISOString().slice(0, 10),
              notes: `Challan ${challanNumber} group edit deduction`,
              actor,
            },
          );
          await resolveNegativeStock(targetProdName, client, {
            sourceId: targetMovementSaleId,
            effectiveDate: date || new Date().toISOString().slice(0, 10),
            actor,
          });
        }

        const effectiveChBatchNo =
          actualBatchNo ||
          batchNo ||
          (deliveredQty > 0 ? saleRecord?.batch_no : null) ||
          null;
        const chBatchIdentity = await resolveBatchIdentity(
          targetProdName,
          effectiveChBatchNo || "0",
          client,
        );

        // Create or Update Sales Record
        if (!salesId || !saleRecord) {
          const newSaleRes = await client.query(
            `INSERT INTO sales 
            (id, order_no, customer, client_phone, product, category, ordered_qty, delivered_qty, pending_qty, rate, "GST", total_price, order_date, value_category, batch_no, remarks, status, stock_category, damage_qty, product_id, batch_id, created_at, updated_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $7, 0, 0, 0, $8, 'Standard', $9, $10, 'Pending', $11, 0, $12, $13, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) RETURNING *`,
            [
              targetMovementSaleId,
              parentOrderNo,
              finalCustomer,
              client_phone || (parentSale ? parentSale.client_phone : ""),
              targetProdName,
              parentSale ? parentSale.category : "Regular",
              newRequestedQty,
              date || new Date().toISOString().slice(0, 10),
              effectiveChBatchNo,
              notes || (parentSale ? parentSale.remarks : ""),
              stockCategory,
              chBatchIdentity.productId,
              chBatchIdentity.batchId,
            ],
          );
          salesId = newSaleRes.rows[0].id;
          saleRecord = newSaleRes.rows[0];
        } else {
          const newPendingQtyForSale = Math.max(
            0,
            newRequestedQty - deliveredQty - effectiveCancelledQtyForSale,
          );
          const newSaleStatus =
            newPendingQtyForSale > 0
              ? deliveredQty > 0
                ? "Partial"
                : "Pending"
              : deliveredQty > 0
                ? "Delivered"
                : effectiveCancelledQtyForSale > 0
                  ? "Cancelled"
                  : "Delivered";
          const shouldPreserveDeliveredBatch =
            deliveredQty > 0 && remainingToDistribute === 0;
          const saleBatchNo = shouldPreserveDeliveredBatch
            ? saleRecord.batch_no
            : effectiveChBatchNo;
          const saleBatchIdentity = shouldPreserveDeliveredBatch
            ? {
                productId: saleRecord.product_id || chBatchIdentity.productId,
                batchId: saleRecord.batch_id || chBatchIdentity.batchId,
              }
            : chBatchIdentity;
          let updateSalesQuery = `UPDATE sales SET customer = $1, client_phone = $2, product = $3, ordered_qty = $4, pending_qty = $5, cancelled_qty = $6, total_price = $7, batch_no = $8, stock_category = $9, remarks = $10, status = $11, product_id = COALESCE($12, product_id), batch_id = COALESCE($13, batch_id)`;
          let updateParams = [
            finalCustomer,
            client_phone || "",
            targetProdName,
            newRequestedQty,
            newPendingQtyForSale,
            effectiveCancelledQtyForSale,
            newRequestedQty * rate,
            saleBatchNo,
            stockCategory,
            notes || "",
            newSaleStatus,
            saleBatchIdentity.productId,
            saleBatchIdentity.batchId,
          ];
          if (date) {
            updateSalesQuery += `, order_date = $${updateParams.length + 1}`;
            updateParams.push(date);
          }
          updateSalesQuery += `, updated_at = CURRENT_TIMESTAMP WHERE id = $${updateParams.length + 1}`;
          updateParams.push(salesId);

          await client.query(updateSalesQuery, updateParams);
        }

        // Synchronize delivery challan for this sale
        if (fulfillableQty > 0 && !chGroupNum) {
          chGroupNum = await getNextChallanNumber("CH-", client);
        }

        const existingCHChallans = await client.query(
          `SELECT * FROM challans WHERE sales_id = $1 AND (challan_no = $2 OR challan_no LIKE 'CH-%' OR challan_no LIKE 'CH%') AND is_cancelled = FALSE AND status != 'Delivered' ORDER BY created_at ASC, id ASC`,
          [salesId, chGroupNum || ""],
        );

        if (fulfillableQty > 0) {
          if (existingCHChallans.rows.length > 0) {
            const primaryCH = existingCHChallans.rows[0];
            await client.query(
              `UPDATE challans SET challan_no = $1, customer = $2, client_phone = $3, product = $4, batch_no = $5, quantity = $6, notes = $7, stock_category = $8, status = $9, created_at = $10, product_id = COALESCE($11, product_id), batch_id = COALESCE($12, batch_id), updated_at = CURRENT_TIMESTAMP WHERE id = $13`,
              [
                chGroupNum,
                finalCustomer,
                client_phone || "",
                targetProdName,
                effectiveChBatchNo,
                fulfillableQty,
                notes,
                stockCategory,
                targetStatus,
                date || new Date().toISOString().slice(0, 10),
                chBatchIdentity.productId,
                chBatchIdentity.batchId,
                primaryCH.id,
              ],
            );
            for (let k = 1; k < existingCHChallans.rows.length; k++) {
              await client.query("DELETE FROM challans WHERE id = $1", [
                existingCHChallans.rows[k].id,
              ]);
            }
          } else {
            await client.query(
              `INSERT INTO challans
               (challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, is_cancelled, stock_category, product_id, batch_id, is_printed, is_built)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, FALSE, $11, $12, $13, FALSE, FALSE)`,
              [
                chGroupNum,
                salesId,
                finalCustomer,
                client_phone || "",
                targetProdName,
                effectiveChBatchNo,
                fulfillableQty,
                targetStatus,
                date || new Date().toISOString().slice(0, 10),
                notes,
                stockCategory,
                chBatchIdentity.productId,
                chBatchIdentity.batchId,
              ],
            );
          }
        } else {
          for (const ch of existingCHChallans.rows) {
            await client.query("DELETE FROM challans WHERE id = $1", [ch.id]);
          }
        }

        // Synchronize P- (draft pending) challan for this sale
        if (pDraftQty > 0 && !pGroupNum) {
          pGroupNum = chGroupNum
            ? chGroupNum.replace(/^CH-?/, "P-")
            : await getNextChallanNumber("P-", client);
        }

        if (pDraftQty > 0) {
          const existingPChallans = await client.query(
            `SELECT * FROM challans WHERE sales_id = $1 AND challan_no LIKE 'P-%' AND challan_no != $2 AND is_cancelled = FALSE AND status != 'Delivered' ORDER BY created_at ASC, id ASC`,
            [salesId, chGroupNum || ""],
          );

          if (existingPChallans.rows.length > 0) {
            const primaryP = existingPChallans.rows[0];
            await client.query(
              `UPDATE challans SET challan_no = $1, customer = $2, client_phone = $3, product = $4, batch_no = $5, quantity = $6, notes = $7, stock_category = $8, status = 'Pending', created_at = $9, product_id = COALESCE($10, product_id), batch_id = COALESCE($11, batch_id), updated_at = CURRENT_TIMESTAMP WHERE id = $12`,
              [
                pGroupNum,
                finalCustomer,
                client_phone || "",
                targetProdName,
                effectiveChBatchNo,
                pDraftQty,
                notes,
                stockCategory,
                date || new Date().toISOString().slice(0, 10),
                chBatchIdentity.productId,
                chBatchIdentity.batchId,
                primaryP.id,
              ],
            );
            for (let k = 1; k < existingPChallans.rows.length; k++) {
              await client.query("DELETE FROM challans WHERE id = $1", [
                existingPChallans.rows[k].id,
              ]);
            }
          } else {
            await client.query(
              `INSERT INTO challans
               (challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, is_cancelled, stock_category, product_id, batch_id, is_printed, is_built)
               VALUES ($1, $2, $3, $4, $5, $6, $7, 'Pending', $8, $9, FALSE, $10, $11, $12, FALSE, FALSE)`,
              [
                pGroupNum,
                salesId,
                finalCustomer,
                client_phone || "",
                targetProdName,
                effectiveChBatchNo,
                pDraftQty,
                date || new Date().toISOString().slice(0, 10),
                notes,
                stockCategory,
                chBatchIdentity.productId,
                chBatchIdentity.batchId,
              ],
            );
          }
        } else {
          // If pDraftQty is 0, delete ONLY active uncancelled P- challans for this sale (preserve historical cancelled rows)
          await client.query(
            `DELETE FROM challans WHERE sales_id = $1 AND challan_no LIKE 'P-%' AND challan_no != $2 AND status != 'Delivered' AND is_cancelled = FALSE`,
            [salesId, chGroupNum || ""],
          );
        }

        // Clean up any other active non-cancelled challans for this salesId not in [chGroupNum, pGroupNum]
        await client.query(
          `DELETE FROM challans WHERE sales_id = $1 AND challan_no NOT IN ($2, $3) AND status != 'Delivered' AND is_cancelled = FALSE`,
          [salesId, chGroupNum || "", pDraftQty > 0 ? pGroupNum || "" : ""],
        );
      }

      return { oldItems: existingItems };
    });

    await logAudit(req, {
      module: "challans",
      action: "UPDATE",
      entityType: "challan_group",
      entityId: challanNumber,
      entityName: `${challanNumber} - ${finalCustomer || ""}`.trim(),
      summary: `Updated challan group ${challanNumber} for ${finalCustomer || "customer"}`,
      oldData: result?.oldItems || result?.oldSales || null,
      newData: req.body,
    });

    res.json({ success: true });
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("PUT /api/challans/group error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

async function recomputeSaleStateAfterCancel(client, sId) {
  const saleRes = await client.query(
    "SELECT * FROM sales WHERE id = $1 FOR UPDATE",
    [sId],
  );
  if (saleRes.rows.length === 0) return null;
  const sale = saleRes.rows[0];
  const origOrdered = Number(sale.ordered_qty || 0);

  const chRes = await client.query(
    "SELECT quantity, status, is_cancelled FROM challans WHERE sales_id = $1 FOR UPDATE",
    [sId],
  );
  let actualDelivered = 0;
  let otherActiveQty = 0;
  let hasActiveConfirmed = false;
  for (const c of chRes.rows) {
    if (c.is_cancelled || c.status === "Cancelled") continue;
    const q = Number(c.quantity || 0);
    if (c.status === "Delivered") {
      actualDelivered += q;
    } else {
      otherActiveQty += q;
      if (c.status === "Confirmed") hasActiveConfirmed = true;
    }
  }

  const cancelledQty = Math.max(
    0,
    origOrdered - actualDelivered - otherActiveQty,
  );
  const pendingQty = Math.max(
    0,
    origOrdered - actualDelivered - cancelledQty,
  );

  let newStatus = "Cancelled";
  if (actualDelivered > 0 && pendingQty === 0 && cancelledQty === 0) {
    newStatus = "Delivered";
  } else if (actualDelivered > 0 && (pendingQty > 0 || cancelledQty > 0)) {
    newStatus = "Partial";
  } else if (pendingQty > 0) {
    newStatus =
      hasActiveConfirmed || sale.status === "Confirmed"
        ? "Confirmed"
        : "Pending";
  }

  await client.query(
    `UPDATE sales
     SET delivered_qty = $1,
         cancelled_qty = $2,
         pending_qty = $3,
         status = $4,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $5`,
    [actualDelivered, cancelledQty, pendingQty, newStatus, sId],
  );

  return {
    id: sId,
    orderedQty: origOrdered,
    deliveredQty: actualDelivered,
    cancelledQty,
    pendingQty,
    status: newStatus,
  };
}

function createCancelReturnTracker() {
  return {
    consumedBySaleId: new Map(),
    consumedByChallanId: new Set(),
  };
}

/**
 * Calculates exact stock restoration for cancelling or deleting a challan row:
 * - Blocks ambiguous pre-migration ('legacy_unallocated' / NULL) returns instead of guessing.
 * - Deducts sales-linked returns (across ALL statuses: Pending, Confirmed, Delivered).
 * - Never deducts independent stock returns or returns linked to a different challan/sale.
 */
async function computeChallanCancelRestoration(client, item, tracker = null) {
  const origQty = Math.max(0, Number(item.quantity || 0));
  if (origQty <= 0) {
    return { origQty: 0, linkedReturnedQty: 0, restoreQty: 0 };
  }

  const normBatch =
    item.batch_no && String(item.batch_no).trim()
      ? String(item.batch_no).trim()
      : "0";

  const hasCancelCols = await hasReturnCancellationColumns(client);
  const activeSrCond = hasCancelCols
    ? `AND COALESCE(status, 'Active') != 'Cancelled'`
    : ``;
  const activeSr2Cond = hasCancelCols
    ? `AND COALESCE(sr2.status, 'Active') != 'Cancelled'`
    : ``;
  const activeSrSubCond = hasCancelCols
    ? `AND COALESCE(sr.status, 'Active') != 'Cancelled'`
    : ``;

  // 1. Refuse ambiguous pre-migration unallocated returns matching customer/product/batch (do not guess)
  const legacyRes = await client.query(
    `SELECT id, quantity
     FROM sales_returns
     WHERE (return_type = 'legacy_unallocated' OR return_type IS NULL)
       AND sales_id IS NULL
       AND challan_id IS NULL
       ${activeSrCond}
       AND LOWER(TRIM(client_name)) = LOWER(TRIM($1))
       AND LOWER(TRIM(product_name)) = LOWER(TRIM($2))
       AND LOWER(TRIM(COALESCE(NULLIF(batch_no, ''), '0'))) = LOWER(TRIM($3))
     ORDER BY id ASC FOR UPDATE`,
    [item.customer || "", item.product || "", normBatch],
  );
  const legacyTotal = legacyRes.rows.reduce(
    (sum, r) => sum + Number(r.quantity || 0),
    0,
  );
  if (legacyTotal > 0) {
    const legacyAppliedRes = await client.query(
      `SELECT COALESCE(SUM(c.quantity - COALESCE(c.restored_qty, c.quantity)), 0) AS applied
       FROM challans c
       WHERE c.is_cancelled = TRUE
         AND LOWER(TRIM(c.customer)) = LOWER(TRIM($1))
         AND LOWER(TRIM(c.product)) = LOWER(TRIM($2))
         AND LOWER(TRIM(COALESCE(NULLIF(c.batch_no, ''), '0'))) = LOWER(TRIM($3))
         AND NOT EXISTS (
           SELECT 1 FROM sales_returns sr
           WHERE sr.challan_id = c.id AND sr.return_type = 'sales_linked' ${activeSrSubCond}
         )`,
      [item.customer || "", item.product || "", normBatch],
    );
    const legacyApplied = Number(legacyAppliedRes.rows[0]?.applied || 0);
    const unresolvedLegacy = Math.max(0, legacyTotal - legacyApplied);
    if (unresolvedLegacy > 0) {
      const err = new Error(
        `Unallocated historical sales return (${unresolvedLegacy} qty) exists for "${item.customer || "client"}" / "${item.product}" (Batch: ${normBatch}). Please link it to a specific challan or mark it as Independent before cancelling.`,
      );
      err.statusCode = 409;
      throw err;
    }
  }

  // 2. Direct challan-linked returns AND explicit independent return allocations (all statuses)
  const directRetRes = await client.query(
    `SELECT id, quantity
     FROM sales_returns
     WHERE challan_id = $1 AND return_type = 'sales_linked' ${activeSrCond}
     ORDER BY id ASC FOR UPDATE`,
    [item.id],
  );
  let directAllocated = 0;
  const hasAllocTable = await hasReturnAllocationsTable(client);
  if (hasAllocTable && !tracker?.consumedByChallanId?.has(String(item.id))) {
    const directAllocRes = await client.query(
      `SELECT id, allocated_qty
       FROM sales_return_allocations
       WHERE challan_id = $1
       ORDER BY id ASC FOR UPDATE`,
      [item.id],
    );
    directAllocated = directAllocRes.rows.reduce(
      (sum, r) => sum + Number(r.allocated_qty || 0),
      0,
    );
  }
  const directReturned = tracker?.consumedByChallanId?.has(String(item.id))
    ? 0
    : directRetRes.rows.reduce((sum, r) => sum + Number(r.quantity || 0), 0) +
      directAllocated;

  // 3. Sale-level linked returns (sales_id set, challan_id NULL) not yet absorbed by other cancelled challans of this sale
  let saleLevelToApply = 0;
  if (item.sales_id) {
    const saleLinkedRes = await client.query(
      `SELECT id, quantity
       FROM sales_returns
       WHERE sales_id = $1 AND challan_id IS NULL AND return_type = 'sales_linked' ${activeSrCond}
       ORDER BY id ASC FOR UPDATE`,
      [item.sales_id],
    );
    const saleLinkedTotal = saleLinkedRes.rows.reduce(
      (sum, r) => sum + Number(r.quantity || 0),
      0,
    );
    if (saleLinkedTotal > 0) {
      const allocSubquery = hasAllocTable
        ? ` + COALESCE((SELECT SUM(sra2.allocated_qty) FROM sales_return_allocations sra2 WHERE sra2.challan_id = c.id), 0)`
        : "";
      const alreadyAbsorbedRes = await client.query(
        `SELECT COALESCE(SUM(
           GREATEST(0,
             (c.quantity - COALESCE(c.restored_qty, c.quantity)) -
             (COALESCE((
               SELECT SUM(sr2.quantity)
               FROM sales_returns sr2
               WHERE sr2.challan_id = c.id AND sr2.return_type = 'sales_linked' ${activeSr2Cond}
             ), 0)${allocSubquery})
           )
         ), 0) AS applied
         FROM challans c
         WHERE c.sales_id = $1 AND c.is_cancelled = TRUE`,
        [item.sales_id],
      );
      const alreadyInDb = Number(alreadyAbsorbedRes.rows[0]?.applied || 0);
      const alreadyInTracker =
        tracker?.consumedBySaleId?.get(String(item.sales_id)) || 0;
      const saleLevelRemaining = Math.max(
        0,
        saleLinkedTotal - alreadyInDb - alreadyInTracker,
      );
      saleLevelToApply = Math.min(
        Math.max(0, origQty - directReturned),
        saleLevelRemaining,
      );
      if (tracker && saleLevelToApply > 0) {
        tracker.consumedBySaleId.set(
          String(item.sales_id),
          alreadyInTracker + saleLevelToApply,
        );
      }
    }
  }

  if (tracker) {
    tracker.consumedByChallanId.add(String(item.id));
  }

  const linkedReturnedQty = Math.min(origQty, directReturned + saleLevelToApply);
  const restoreQty = Math.max(0, origQty - linkedReturnedQty);
  return { origQty, linkedReturnedQty, restoreQty };
}

async function handleCancelChallanGroup(req, challanNumber, res) {
  const actor = resolveActor(req);
  try {
    let cancelledItems = [];
    let alreadyCancelled = false;
    await db.withTransaction(async (client) => {
      // Discover sales_ids first and lock sales -> challans in canonical order
      const preChRes = await client.query(
        "SELECT id, sales_id FROM challans WHERE challan_no = $1 ORDER BY created_at ASC, id ASC",
        [challanNumber],
      );
      if (preChRes.rows.length === 0) {
        const err = new Error("Challan not found");
        err.statusCode = 404;
        throw err;
      }
      const discoveredSalesIds = Array.from(
        new Set(preChRes.rows.map((it) => it.sales_id).filter(Boolean)),
      ).sort();
      if (discoveredSalesIds.length > 0) {
        await client.query(
          "SELECT id FROM sales WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE",
          [discoveredSalesIds],
        );
      }

      const existingRes = await client.query(
        "SELECT * FROM challans WHERE challan_no = $1 ORDER BY created_at ASC, id ASC FOR UPDATE",
        [challanNumber],
      );
      const existingItems = existingRes.rows;
      cancelledItems = existingItems;
      if (existingItems.length === 0) {
        const err = new Error("Challan not found");
        err.statusCode = 404;
        throw err;
      }

      if (
        existingItems.every(
          (item) => item.is_cancelled || item.status === "Cancelled",
        )
      ) {
        alreadyCancelled = true;
        return;
      }

      const affectedSalesIds = Array.from(
        new Set(existingItems.map((it) => it.sales_id).filter(Boolean)),
      ).sort();
      const missingSalesIds = affectedSalesIds.filter(
        (sid) => !discoveredSalesIds.includes(sid),
      );
      if (missingSalesIds.length > 0) {
        await client.query(
          "SELECT id FROM sales WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE",
          [missingSalesIds],
        );
      }

      const cancellationEffectiveDate = getIstDateString();
      const cancelTrack = createCancelReturnTracker();

      // 1. Restore stock ONLY for non-cancelled items in this challan, subtracting linked returns (all statuses)
      for (const item of existingItems) {
        if (!item.is_cancelled && item.status !== "Cancelled") {
          const stockCategory = item.stock_category || "Available";
          const { restoreQty } = await computeChallanCancelRestoration(
            client,
            item,
            cancelTrack,
          );

          if (restoreQty > 0) {
            await restoreStock(
              item.product,
              item.batch_no || "0",
              restoreQty,
              stockCategory,
              client,
              {
                sourceType: "challan_cancel_restore",
                sourceId: item.id,
                idempotencyPrefix: `challan_cancel:${item.id}`,
                batchId: item.batch_id || null,
                productId: item.product_id || null,
                effectiveDate: cancellationEffectiveDate,
                notes: `Cancelled challan ${challanNumber}`,
                actor,
              },
            );
          }

          await client.query(
            "UPDATE challans SET is_cancelled = TRUE, status = 'Cancelled', restored_qty = $1, cancelled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $2",
            [restoreQty, item.id],
          );
        }
      }

      // 2. Identify linked pending P- records safely for each sales item
      for (const sId of affectedSalesIds) {
        const existingIds = existingItems.map((it) => it.id);
        const otherDeliveryRes = await client.query(
          `SELECT id, challan_no, quantity FROM challans 
           WHERE sales_id = $1 
             AND id != ALL($2::uuid[]) 
             AND is_cancelled = FALSE 
             AND status != 'Delivered' 
             AND (challan_no LIKE 'CH-%' OR challan_no LIKE 'CH%' OR status = 'Confirmed')
           ORDER BY id ASC FOR UPDATE`,
          [sId, existingIds],
        );
        const hasOtherDeliveryChallans = otherDeliveryRes.rows.length > 0;

        // Determine which linked Pending P- draft challans should be cancelled:
        // Only auto-cancel Pending P- draft challans (never independently Confirmed P- challans).
        const pairedPNo =
          challanNumber.startsWith("CH-") || challanNumber.startsWith("CH")
            ? challanNumber.replace(/^CH-?/, "P-")
            : null;

        let linkedPendingQuery = `SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE AND challan_no LIKE 'P-%' AND status = 'Pending'`;
        const linkedPendingParams = [sId];

        if (hasOtherDeliveryChallans) {
          if (pairedPNo) {
            linkedPendingQuery += ` AND challan_no = $2`;
            linkedPendingParams.push(pairedPNo);
          } else {
            linkedPendingQuery += ` AND FALSE`;
          }
        }
        linkedPendingQuery += ` ORDER BY id ASC FOR UPDATE`;

        const linkedPendingRes = await client.query(
          linkedPendingQuery,
          linkedPendingParams,
        );

        for (const pItem of linkedPendingRes.rows) {
          if (!pItem.is_cancelled && pItem.status !== "Cancelled") {
            const pStockCat = pItem.stock_category || "Available";
            const { restoreQty: pRestoreQty } =
              await computeChallanCancelRestoration(client, pItem, cancelTrack);

            if (pRestoreQty > 0) {
              await restoreStock(
                pItem.product,
                pItem.batch_no || "0",
                pRestoreQty,
                pStockCat,
                client,
                {
                  sourceType: "challan_cancel_restore",
                  sourceId: pItem.id,
                  idempotencyPrefix: `challan_cancel:${pItem.id}`,
                  batchId: pItem.batch_id || null,
                  productId: pItem.product_id || null,
                  effectiveDate: cancellationEffectiveDate,
                  notes: `Cancelled linked draft ${pItem.challan_no} with ${challanNumber}`,
                  actor,
                },
              );
            }

            await client.query(
              "UPDATE challans SET is_cancelled = TRUE, status = 'Cancelled', restored_qty = $1, cancelled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $2",
              [pRestoreQty, pItem.id],
            );
          }
        }

        // 3. Recompute sale state WITHOUT resetting or shrinking sales.ordered_qty / total_price
        await recomputeSaleStateAfterCancel(client, sId);
      }
    });

    if (!alreadyCancelled) {
      await logAudit(req, {
        module: "challans",
        action: "CANCEL",
        entityType: "challan_group",
        entityId: challanNumber,
        entityName: `${challanNumber} - ${cancelledItems[0]?.customer || ""}`.trim(),
        summary: `Cancelled challan group ${challanNumber} (${cancelledItems.length} item(s))`,
        oldData: cancelledItems,
      });
    }

    res.json({ success: true, ...(alreadyCancelled ? { alreadyCancelled: true } : {}) });
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("PUT /api/challans/group/cancel error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
}

app.put("/api/challans/group/:challanNumber/cancel", async (req, res) => {
  await handleCancelChallanGroup(req, req.params.challanNumber, res);
});

app.put("/api/challans/cancel/:challanNumber", async (req, res) => {
  await handleCancelChallanGroup(req, req.params.challanNumber, res);
});

async function handleCancelSalesOrder(req, idOrOrderNo, res) {
  const actor = resolveActor(req);
  const rawKey = String(idOrOrderNo || "").trim();
  if (!rawKey) {
    return res.status(400).json({ error: "Sales order ID or order number is required." });
  }
  const isUuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      rawKey,
    );

  try {
    let alreadyCancelled = false;
    let resolvedOrderNo = rawKey;
    let beforeSales = [];
    let cancelledChallanDetails = [];
    let totalRestoredQty = 0;
    let updatedSales = [];

    await db.withTransaction(async (client) => {
      let targetSalesRes = await client.query(
        isUuid
          ? "SELECT * FROM sales WHERE id = $1 ORDER BY created_at ASC, id ASC FOR UPDATE"
          : "SELECT * FROM sales WHERE order_no = $1 ORDER BY created_at ASC, id ASC FOR UPDATE",
        [rawKey],
      );

      if (targetSalesRes.rows.length === 0) {
        const err = new Error("Sales order not found.");
        err.statusCode = 404;
        throw err;
      }

      const orderNo = targetSalesRes.rows[0].order_no || null;
      if (isUuid && orderNo) {
        targetSalesRes = await client.query(
          "SELECT * FROM sales WHERE order_no = $1 ORDER BY created_at ASC, id ASC FOR UPDATE",
          [orderNo],
        );
      }

      const salesRows = targetSalesRes.rows;
      beforeSales = salesRows;
      resolvedOrderNo = orderNo || salesRows[0].id;
      const salesIds = salesRows.map((s) => s.id);

      const challansRes = await client.query(
        "SELECT * FROM challans WHERE sales_id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC FOR UPDATE",
        [salesIds],
      );
      const challanRows = challansRes.rows;

      const hasActiveSales = salesRows.some((s) => s.status !== "Cancelled");
      const activeChallans = challanRows.filter(
        (c) => !c.is_cancelled && c.status !== "Cancelled",
      );

      if (!hasActiveSales && activeChallans.length === 0) {
        alreadyCancelled = true;
        updatedSales = salesRows;
        return;
      }

      // 0. If operator explicitly confirmed allocating independent return(s) in this cancellation,
      // validate & persist those allocations inside the SAME transaction before computing restoration.
      const requestedAllocations = Array.isArray(req.body?.allocations)
        ? req.body.allocations
        : [];
      const activeChallanMap = new Map(
        activeChallans.map((c) => [String(c.id), c]),
      );
      for (const allocReq of requestedAllocations) {
        const targetChId = allocReq.challanId || allocReq.challan_id;
        const targetCh = activeChallanMap.get(String(targetChId || ""));
        if (!targetCh) {
          const err = new Error(
            `Target challan (${targetChId || "missing"}) does not belong to active challans of order ${resolvedOrderNo}.`,
          );
          err.statusCode = 400;
          throw err;
        }
        await allocateIndependentReturnToChallan(
          client,
          {
            salesReturnId: allocReq.salesReturnId || allocReq.sales_return_id,
            salesId: targetCh.sales_id,
            orderNo: resolvedOrderNo,
            challanId: targetCh.id,
            allocatedQty:
              allocReq.allocatedQty !== undefined
                ? allocReq.allocatedQty
                : allocReq.allocated_qty,
            idempotencyKey:
              allocReq.idempotencyKey || allocReq.idempotency_key || null,
            notes: allocReq.notes || `Allocated during cancellation of ${resolvedOrderNo}`,
          },
          actor,
        );
      }

      // Compute active challan coverage per sale BEFORE cancelling them
      const activeChallanQtyBySale = new Map();
      for (const ch of activeChallans) {
        const sid = ch.sales_id ? String(ch.sales_id) : null;
        if (!sid) continue;
        activeChallanQtyBySale.set(
          sid,
          (activeChallanQtyBySale.get(sid) || 0) + Number(ch.quantity || 0),
        );
      }

      const cancellationEffectiveDate = getIstDateString();
      const cancelTrack = createCancelReturnTracker();

      // 1. Cancel ALL active CH and P challans across every status (Pending, Confirmed, Delivered)
      for (const item of activeChallans) {
        const stockCategory = item.stock_category || "Available";
        const { restoreQty, linkedReturnedQty } =
          await computeChallanCancelRestoration(client, item, cancelTrack);

        if (restoreQty > 0) {
          await restoreStock(
            item.product,
            item.batch_no || "0",
            restoreQty,
            stockCategory,
            client,
            {
              sourceType: "challan_cancel_restore",
              sourceId: item.id,
              idempotencyPrefix: `challan_cancel:${item.id}`,
              batchId: item.batch_id || null,
              productId: item.product_id || null,
              effectiveDate: cancellationEffectiveDate,
              notes: `Cancelled order ${resolvedOrderNo} (${item.challan_no || item.id})`,
              actor,
            },
          );
          totalRestoredQty += restoreQty;
        }

        await client.query(
          "UPDATE challans SET is_cancelled = TRUE, status = 'Cancelled', restored_qty = $1, cancelled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $2",
          [restoreQty, item.id],
        );

        cancelledChallanDetails.push({
          id: item.id,
          challanNo: item.challan_no,
          previousStatus: item.status,
          quantity: Number(item.quantity || 0),
          linkedReturnedQty,
          restoredQty: restoreQty,
        });
      }

      // 2. Restore any unchallaned active pending quantity on the sale row(s)
      for (const sale of salesRows) {
        if (sale.status === "Cancelled") continue;
        const activeCovered = activeChallanQtyBySale.get(String(sale.id)) || 0;
        const unchallanedActiveQty = Math.max(
          0,
          Number(sale.ordered_qty || 0) -
            Number(sale.cancelled_qty || 0) -
            activeCovered,
        );
        if (unchallanedActiveQty > 0) {
          const { restoreQty } = await computeChallanCancelRestoration(
            client,
            {
              id: sale.id,
              sales_id: sale.id,
              customer: sale.customer,
              product: sale.product,
              batch_no: sale.batch_no,
              quantity: unchallanedActiveQty,
            },
            cancelTrack,
          );
          if (restoreQty > 0) {
            await restoreStock(
              sale.product,
              sale.batch_no || "0",
              restoreQty,
              sale.stock_category || "Available",
              client,
              {
                sourceType: "pending_cancel_restore",
                sourceId: sale.id,
                idempotencyPrefix: `order_cancel:sale:${sale.id}`,
                batchId: sale.batch_id || null,
                productId: sale.product_id || null,
                effectiveDate: cancellationEffectiveDate,
                notes: `Cancelled unchallaned order ${resolvedOrderNo}`,
                actor,
              },
            );
            totalRestoredQty += restoreQty;
          }
        }
      }

      // 3. Recompute every sale row in the order so ordered_qty is preserved and status = 'Cancelled'
      for (const sId of salesIds) {
        await recomputeSaleStateAfterCancel(client, sId);
      }

      const finalSalesRes = await client.query(
        "SELECT * FROM sales WHERE id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC",
        [salesIds],
      );
      updatedSales = finalSalesRes.rows;
    });

    if (!alreadyCancelled) {
      await logAudit(req, {
        module: "sales",
        action: "CANCEL",
        entityType: "sales_order",
        entityId: resolvedOrderNo,
        entityName: `${resolvedOrderNo} - ${beforeSales[0]?.customer || ""}`.trim(),
        summary: `Cancelled sales order ${resolvedOrderNo} (${cancelledChallanDetails.length} challan(s), restored ${totalRestoredQty} qty)`,
        oldData: { sales: beforeSales, challans: cancelledChallanDetails },
        newData: { sales: updatedSales, totalRestoredQty },
      });
    }

    res.json({
      success: true,
      ...(alreadyCancelled ? { alreadyCancelled: true } : {}),
      orderNo: resolvedOrderNo,
      totalRestoredQty,
      cancelledChallans: cancelledChallanDetails,
      sales: updatedSales,
    });
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("PUT /api/sales/:id/cancel error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
}

app.put("/api/sales/:id/cancel", async (req, res) => {
  await handleCancelSalesOrder(req, req.params.id, res);
});

app.put("/api/orders/group/:orderNo/cancel", async (req, res) => {
  await handleCancelSalesOrder(req, req.params.orderNo, res);
});

async function handleCancelSalesOrderPreview(req, idOrOrderNo, res) {
  const rawKey = String(idOrOrderNo || "").trim();
  if (!rawKey) {
    return res.status(400).json({ error: "Sales order ID or order number is required." });
  }
  const isUuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      rawKey,
    );

  try {
    const preview = await db.withTransaction(async (client) => {
      let targetSalesRes = await client.query(
        isUuid
          ? "SELECT * FROM sales WHERE id = $1 ORDER BY created_at ASC, id ASC"
          : "SELECT * FROM sales WHERE order_no = $1 ORDER BY created_at ASC, id ASC",
        [rawKey],
      );
      if (targetSalesRes.rows.length === 0) {
        const err = new Error("Sales order not found.");
        err.statusCode = 404;
        throw err;
      }
      const orderNo = targetSalesRes.rows[0].order_no || null;
      if (isUuid && orderNo) {
        targetSalesRes = await client.query(
          "SELECT * FROM sales WHERE order_no = $1 ORDER BY created_at ASC, id ASC",
          [orderNo],
        );
      }

      const salesRows = targetSalesRes.rows;
      const salesIds = salesRows.map((s) => s.id);
      const resolvedOrderNo = orderNo || salesRows[0].id;
      const hasAllocTable = await hasReturnAllocationsTable(client);

      const chRes = await client.query(
        "SELECT * FROM challans WHERE sales_id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC",
        [salesIds],
      );
      const allChallans = chRes.rows;
      const activeChallans = allChallans.filter(
        (c) => !c.is_cancelled && c.status !== "Cancelled",
      );
      const activeChallanIds = activeChallans.map((c) => c.id);

      const activeSrCondPrev = (await hasReturnCancellationColumns(client))
        ? "AND COALESCE(sr.status, 'Active') != 'Cancelled'"
        : "";
      const linkedRetRes = await client.query(
        `SELECT sr.*, c.challan_no AS linked_challan_no
         FROM sales_returns sr
         LEFT JOIN challans c ON c.id = sr.challan_id
         WHERE sr.return_type = 'sales_linked'
           ${activeSrCondPrev}
           AND (sr.sales_id = ANY($1::uuid[]) OR ($2::uuid[] <> '{}'::uuid[] AND sr.challan_id = ANY($2::uuid[])))
         ORDER BY sr.receive_date ASC, sr.created_at ASC`,
        [salesIds, activeChallanIds],
      );

      let allocRows = [];
      if (hasAllocTable && (salesIds.length > 0 || activeChallanIds.length > 0)) {
        const allocRes = await client.query(
          `SELECT sra.*, sr.receive_date, sr.product_name, sr.batch_no, sr.client_name, sr.quantity AS return_total_qty
           FROM sales_return_allocations sra
           JOIN sales_returns sr ON sr.id = sra.sales_return_id
           WHERE sra.sales_id = ANY($1::uuid[])
              OR ($2::uuid[] <> '{}'::uuid[] AND sra.challan_id = ANY($2::uuid[]))
           ORDER BY sra.created_at ASC, sra.id ASC`,
          [salesIds, activeChallanIds],
        );
        allocRows = allocRes.rows;
      }

      const normProd = (v) => String(v || "").trim().toLowerCase();
      const normBatch = (v) =>
        v !== undefined && v !== null && String(v).trim() !== ""
          ? String(v).trim().toLowerCase()
          : "0";

      const challanDetails = activeChallans.map((c) => {
        const directLinked = linkedRetRes.rows
          .filter((r) => String(r.challan_id || "") === String(c.id))
          .reduce((s, r) => s + Number(r.quantity || 0), 0);
        const directAlloc = allocRows
          .filter((a) => String(a.challan_id) === String(c.id))
          .reduce((s, a) => s + Number(a.allocated_qty || 0), 0);
        const qty = Number(c.quantity || 0);
        return {
          id: c.id,
          salesId: c.sales_id,
          challanNo: c.challan_no,
          product: c.product,
          productId: c.product_id || null,
          batchNo: c.batch_no || "0",
          batchId: c.batch_id || null,
          quantity: qty,
          status: c.status,
          stockCategory: c.stock_category || "Available",
          alreadyLinkedQty: directLinked,
          alreadyAllocatedQty: directAlloc,
          remainingEligibleQty: Math.max(0, qty - directLinked - directAlloc),
        };
      });

      const activeChallanQtyBySale = new Map();
      for (const ch of activeChallans) {
        const sid = String(ch.sales_id || "");
        if (!sid) continue;
        activeChallanQtyBySale.set(
          sid,
          (activeChallanQtyBySale.get(sid) || 0) + Number(ch.quantity || 0),
        );
      }
      const unchallanedPendingQty = salesRows.reduce((sum, s) => {
        if (s.status === "Cancelled") return sum;
        const covered = activeChallanQtyBySale.get(String(s.id)) || 0;
        return (
          sum +
          Math.max(
            0,
            Number(s.ordered_qty || 0) - Number(s.cancelled_qty || 0) - covered,
          )
        );
      }, 0);

      // Compute exact candidate independent returns matching any active challan by exact product & batch
      const candidateIndependentReturns = [];
      if (challanDetails.some((c) => c.remainingEligibleQty > 0)) {
        const indepRes = await client.query(
          hasAllocTable
            ? `SELECT sr.*,
                 COALESCE(a.allocated_qty, 0)::int AS allocated_qty,
                 GREATEST(0, COALESCE(sr.quantity, 0) - COALESCE(a.allocated_qty, 0))::int AS remaining_independent_qty
               FROM sales_returns sr
               LEFT JOIN (
                 SELECT sales_return_id, COALESCE(SUM(allocated_qty), 0)::int AS allocated_qty
                 FROM sales_return_allocations
                 GROUP BY sales_return_id
               ) a ON a.sales_return_id = sr.id
               WHERE sr.return_type = 'independent'
                 AND sr.sales_id IS NULL
                 AND sr.challan_id IS NULL
                 ${activeSrCondPrev}
                 AND GREATEST(0, COALESCE(sr.quantity, 0) - COALESCE(a.allocated_qty, 0)) > 0
               ORDER BY sr.receive_date DESC, sr.created_at DESC`
            : `SELECT sr.*,
                 0::int AS allocated_qty,
                 COALESCE(sr.quantity, 0)::int AS remaining_independent_qty
               FROM sales_returns sr
               WHERE sr.return_type = 'independent'
                 AND sr.sales_id IS NULL
                 AND sr.challan_id IS NULL
                 ${activeSrCondPrev}
                 AND COALESCE(sr.quantity, 0) > 0
               ORDER BY sr.receive_date DESC, sr.created_at DESC`,
        );

        const orderClients = new Set(
          salesRows.map((s) => String(s.customer || "").trim().toLowerCase()),
        );
        for (const ret of indepRes.rows) {
          const matchingChallans = challanDetails.filter((ch) => {
            if (ch.remainingEligibleQty <= 0) return false;
            const prodOk =
              ret.product_id && ch.productId
                ? String(ret.product_id) === String(ch.productId)
                : normProd(ret.product_name) === normProd(ch.product);
            const batchOk =
              ret.batch_id && ch.batchId
                ? String(ret.batch_id) === String(ch.batchId)
                : normBatch(ret.batch_no) === normBatch(ch.batchNo);
            return prodOk && batchOk;
          });
          if (matchingChallans.length > 0) {
            candidateIndependentReturns.push({
              id: ret.id,
              clientName: ret.client_name,
              clientPhone: ret.client_phone,
              receiveDate: ret.receive_date,
              productName: ret.product_name,
              productId: ret.product_id || null,
              batchNo: ret.batch_no || "0",
              batchId: ret.batch_id || null,
              totalQuantity: Number(ret.quantity || 0),
              allocatedQty: Number(ret.allocated_qty || 0),
              remainingIndependentQty: Number(ret.remaining_independent_qty || 0),
              notes: ret.notes || "",
              clientMatches: orderClients.has(
                String(ret.client_name || "").trim().toLowerCase(),
              ),
              matchingChallans: matchingChallans.map((mc) => ({
                challanId: mc.id,
                challanNo: mc.challanNo,
                status: mc.status,
                remainingEligibleQty: mc.remainingEligibleQty,
              })),
            });
          }
        }
      }

      const existingReturns = [
        ...linkedRetRes.rows.map((r) => ({
          id: r.id,
          source: "sales_linked",
          receiveDate: r.receive_date,
          clientName: r.client_name,
          productName: r.product_name,
          batchNo: r.batch_no || "0",
          quantity: Number(r.quantity || 0),
          challanId: r.challan_id,
          challanNo: r.linked_challan_no || r.challan_no || null,
        })),
        ...allocRows.map((a) => ({
          id: a.id,
          salesReturnId: a.sales_return_id,
          source: "allocated_independent",
          receiveDate: a.receive_date,
          clientName: a.client_name,
          productName: a.product_name,
          batchNo: a.batch_no || "0",
          quantity: Number(a.allocated_qty || 0),
          challanId: a.challan_id,
          challanNo: a.challan_no,
        })),
      ];

      // Exact backend calculation matching computeChallanCancelRestoration
      const cancelTrack = createCancelReturnTracker();
      let existingLinkedAndAllocatedQty = 0;
      let outstandingRestoreWithoutNewAlloc = 0;
      for (const ch of activeChallans) {
        const calc = await computeChallanCancelRestoration(client, ch, cancelTrack);
        existingLinkedAndAllocatedQty += calc.linkedReturnedQty;
        outstandingRestoreWithoutNewAlloc += calc.restoreQty;
      }
      for (const sale of salesRows) {
        if (sale.status === "Cancelled") continue;
        const activeCovered = activeChallanQtyBySale.get(String(sale.id)) || 0;
        const unchallaned = Math.max(
          0,
          Number(sale.ordered_qty || 0) -
            Number(sale.cancelled_qty || 0) -
            activeCovered,
        );
        if (unchallaned > 0) {
          const calc = await computeChallanCancelRestoration(
            client,
            {
              id: sale.id,
              sales_id: sale.id,
              customer: sale.customer,
              product: sale.product,
              batch_no: sale.batch_no,
              quantity: unchallaned,
            },
            cancelTrack,
          );
          existingLinkedAndAllocatedQty += calc.linkedReturnedQty;
          outstandingRestoreWithoutNewAlloc += calc.restoreQty;
        }
      }

      const totalActiveChallanQty = challanDetails.reduce(
        (sum, c) => sum + c.quantity,
        0,
      );

      return {
        orderNo: resolvedOrderNo,
        customer: salesRows[0]?.customer || "",
        orderedQty: salesRows.reduce((s, r) => s + Number(r.ordered_qty || 0), 0),
        deliveredQty: salesRows.reduce((s, r) => s + Number(r.delivered_qty || 0), 0),
        pendingQty: salesRows.reduce((s, r) => s + Number(r.pending_qty || 0), 0),
        cancelledQty: salesRows.reduce((s, r) => s + Number(r.cancelled_qty || 0), 0),
        unchallanedPendingQty,
        allocationSupported: hasAllocTable,
        challans: challanDetails,
        existingReturns,
        candidateIndependentReturns,
        calculation: {
          totalActiveOrderQty: totalActiveChallanQty + unchallanedPendingQty,
          totalActiveChallanQty,
          unchallanedPendingQty,
          existingLinkedAndAllocatedQty,
          outstandingRestoreWithoutNewAlloc,
        },
      };
    });

    res.json(preview);
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("GET /api/sales/:id/cancel-preview error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
}

app.get("/api/sales/:id/cancel-preview", async (req, res) => {
  await handleCancelSalesOrderPreview(req, req.params.id, res);
});

app.get("/api/orders/group/:orderNo/cancel-preview", async (req, res) => {
  await handleCancelSalesOrderPreview(req, req.params.orderNo, res);
});

// Cancel a pending delivery group (from the Pending Deliveries page)
app.put("/api/pending-orders/group/:groupKey/cancel", async (req, res) => {
  const { groupKey } = req.params;
  const actor = resolveActor(req);
  try {
    let alreadyCancelled = false;
    await db.withTransaction(async (client) => {
      // 1. Discover sales_ids for P- challan first so sales are locked BEFORE challans
      const prePendingRes = await client.query(
        "SELECT id, sales_id FROM challans WHERE challan_no = $1 ORDER BY created_at ASC, id ASC",
        [groupKey],
      );
      if (prePendingRes.rows.length > 0) {
        const discoveredSalesIds = Array.from(
          new Set(prePendingRes.rows.map((r) => r.sales_id).filter(Boolean)),
        ).sort();
        if (discoveredSalesIds.length > 0) {
          await client.query(
            "SELECT id FROM sales WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE",
            [discoveredSalesIds],
          );
        }
      }

      const pChallanRes = await client.query(
        "SELECT * FROM challans WHERE challan_no = $1 ORDER BY created_at ASC, id ASC FOR UPDATE",
        [groupKey],
      );

      if (pChallanRes.rows.length > 0) {
        const activeNonDelivered = pChallanRes.rows.filter(
          (item) =>
            !item.is_cancelled &&
            item.status !== "Cancelled" &&
            item.status !== "Delivered",
        );
        if (activeNonDelivered.length === 0) {
          const hasDelivered = pChallanRes.rows.some(
            (item) => !item.is_cancelled && item.status === "Delivered",
          );
          if (hasDelivered) {
            const err = new Error(
              `Challan ${groupKey} has already been delivered; use Cancel Order instead.`,
            );
            err.statusCode = 409;
            throw err;
          }
          alreadyCancelled = true;
          return;
        }

        const affectedSalesIds = Array.from(
          new Set(pChallanRes.rows.map((r) => r.sales_id).filter(Boolean)),
        ).sort();

        const pendingCancelDate = getIstDateString();
        const pendingTrack = createCancelReturnTracker();

        for (const item of pChallanRes.rows) {
          if (
            item.is_cancelled ||
            item.status === "Cancelled" ||
            item.status === "Delivered"
          ) {
            continue;
          }
          const stockCategory = item.stock_category || "Available";
          const { restoreQty } = await computeChallanCancelRestoration(
            client,
            item,
            pendingTrack,
          );
          if (restoreQty > 0) {
            await restoreStock(
              item.product,
              item.batch_no || "0",
              restoreQty,
              stockCategory,
              client,
              {
                sourceType: "pending_cancel_restore",
                sourceId: item.id,
                idempotencyPrefix: `pending_cancel:ch:${item.id}`,
                batchId: item.batch_id || null,
                productId: item.product_id || null,
                effectiveDate: pendingCancelDate,
                notes: `Cancelled pending challan ${groupKey}`,
                actor,
              },
            );
          }
          await client.query(
            "UPDATE challans SET is_cancelled = TRUE, status = 'Cancelled', restored_qty = $1, cancelled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $2",
            [restoreQty, item.id],
          );
        }

        for (const sId of affectedSalesIds) {
          await recomputeSaleStateAfterCancel(client, sId);
        }
        return;
      }

      // 2. If not found by challan_no, search sales by order_no or ID
      const salesRes = await client.query(
        "SELECT * FROM sales WHERE (order_no = $1 OR id::text = $1) ORDER BY created_at ASC, id ASC FOR UPDATE",
        [groupKey],
      );

      if (salesRes.rows.length === 0) {
        const err = new Error("Pending order not found.");
        err.statusCode = 404;
        throw err;
      }

      const activeSales = salesRes.rows.filter((s) => s.status !== "Cancelled");
      if (activeSales.length === 0) {
        alreadyCancelled = true;
        return;
      }

      const branch2CancelDate = getIstDateString();
      const branch2Track = createCancelReturnTracker();
      for (const sale of activeSales) {
        const allChForSaleRes = await client.query(
          "SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE ORDER BY created_at ASC, id ASC FOR UPDATE",
          [sale.id],
        );
        const pItems = allChForSaleRes.rows.filter(
          (c) => c.challan_no && c.challan_no.startsWith("P-") && c.status !== "Delivered",
        );
        const activeOtherQty = allChForSaleRes.rows
          .filter(
            (c) =>
              !(c.challan_no && c.challan_no.startsWith("P-")) &&
              c.status !== "Delivered",
          )
          .reduce((sum, c) => sum + Number(c.quantity || 0), 0);

        if (pItems.length > 0) {
          for (const pi of pItems) {
            const { restoreQty } = await computeChallanCancelRestoration(
              client,
              pi,
              branch2Track,
            );
            if (restoreQty > 0) {
              await restoreStock(
                pi.product,
                pi.batch_no || "0",
                restoreQty,
                pi.stock_category || "Available",
                client,
                {
                  sourceType: "pending_cancel_restore",
                  sourceId: pi.id,
                  idempotencyPrefix: `pending_cancel:ch:${pi.id}`,
                  batchId: pi.batch_id || null,
                  productId: pi.product_id || null,
                  effectiveDate: branch2CancelDate,
                  notes: `Cancelled pending order ${groupKey} draft ${pi.challan_no}`,
                  actor,
                },
              );
            }
            await client.query(
              "UPDATE challans SET is_cancelled = TRUE, status = 'Cancelled', restored_qty = $1, cancelled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $2",
              [restoreQty, pi.id],
            );
          }
        } else {
          // Only restore genuine unchallaned pending stock; subtract any linked returns
          const rawUnchallanedPending = Math.max(
            0,
            Number(sale.pending_qty || 0) - activeOtherQty,
          );
          const { restoreQty: unchallanedPendingQty } =
            await computeChallanCancelRestoration(
              client,
              {
                id: sale.id,
                sales_id: sale.id,
                customer: sale.customer,
                product: sale.product,
                batch_no: sale.batch_no,
                quantity: rawUnchallanedPending,
              },
              branch2Track,
            );
          if (unchallanedPendingQty > 0) {
            await restoreStock(
              sale.product,
              sale.batch_no || "0",
              unchallanedPendingQty,
              sale.stock_category || "Available",
              client,
              {
                sourceType: "pending_cancel_restore",
                sourceId: sale.id,
                idempotencyPrefix: `pending_cancel:sale:${sale.id}`,
                batchId: sale.batch_id || null,
                productId: sale.product_id || null,
                effectiveDate: branch2CancelDate,
                notes: `Cancelled unchallaned pending order ${groupKey}`,
                actor,
              },
            );
          }
        }

        await recomputeSaleStateAfterCancel(client, sale.id);
      }
    });

    if (!alreadyCancelled) {
      await logAudit(req, {
        module: "challans",
        action: "CANCEL",
        entityType: "pending_order_group",
        entityId: groupKey,
        entityName: groupKey,
        summary: `Cancelled pending delivery group ${groupKey}`,
      });
    }

    res.json({ success: true, ...(alreadyCancelled ? { alreadyCancelled: true } : {}) });
  } catch (err) {
    console.error("PUT /api/pending-orders/group/:groupKey/cancel error:", err);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// Update an already-delivered order by replacing products and adjusting stock directly
app.put("/api/delivered-orders/group/:challanNumber", async (req, res) => {
  const { challanNumber } = req.params;
  const actor = resolveActor(req);
  const {
    customer,
    client_name,
    client_phone,
    date,
    items = [],
    reopenPending = false,
    preserveOrderedQty = false,
    narration,
    notes: bodyNotes,
    remarks: bodyRemarks,
  } = req.body;
  const finalCustomer = customer || client_name;

  try {
    const deliveredResult = await db.withTransaction(async (client) => {
      let existingRes = await client.query(
        "SELECT * FROM challans WHERE LOWER(TRIM(challan_no)) = LOWER(TRIM($1)) AND is_cancelled = FALSE ORDER BY created_at ASC, id ASC FOR UPDATE",
        [challanNumber],
      );
      let existingItems = existingRes.rows;
      let salesResRows = [];

      if (existingItems.length > 0) {
        const salesIds = Array.from(
          new Set(existingItems.map((ei) => ei.sales_id).filter(Boolean)),
        );
        if (salesIds.length > 0) {
          const sRes = await client.query(
            "SELECT * FROM sales WHERE id = ANY($1::uuid[]) ORDER BY created_at ASC, id ASC FOR UPDATE",
            [salesIds],
          );
          salesResRows = sRes.rows;
        }
      } else {
        const salesRes = await client.query(
          "SELECT * FROM sales WHERE order_no = $1 ORDER BY created_at ASC, id ASC FOR UPDATE",
          [challanNumber],
        );
        if (salesRes.rows.length === 0) {
          const err = new Error("Delivered Order / Challan not found.");
          err.statusCode = 404;
          throw err;
        }
        salesResRows = salesRes.rows;
        const chRes = await client.query(
          "SELECT * FROM challans WHERE sales_id = ANY($1::uuid[]) AND is_cancelled = FALSE ORDER BY created_at ASC, id ASC FOR UPDATE",
          [salesResRows.map((s) => s.id)],
        );
        existingItems = chRes.rows;
      }

      if (!items || !Array.isArray(items) || items.length === 0) {
        const err = new Error("At least one product item is required.");
        err.statusCode = 400;
        throw err;
      }

      for (const item of items) {
        const pName = (item.productName || item.product || "").trim();
        const q = Number(item.quantity || 0);
        if (!pName) {
          const err = new Error("Product name is required for all items.");
          err.statusCode = 400;
          throw err;
        }
        if (isNaN(q) || q <= 0) {
          const err = new Error(
            `Quantity must be greater than 0 for "${pName}".`,
          );
          err.statusCode = 400;
          throw err;
        }
      }

      const parentOrderNo =
        salesResRows.find((s) => s.order_no)?.order_no ||
        existingItems.find((ei) => ei.challan_no)?.challan_no;

      const normBatchDelivered = (b) =>
        b !== undefined && b !== null && String(b).trim() !== ""
          ? String(b).trim().toLowerCase()
          : "0";

      const {
        matchedChallanByItemIndex,
        inputItemIds: delKeptItemIds,
        inputSalesIds: delKeptSalesIds,
      } = validateChallanGroupContract(
        existingItems,
        items,
        req.body,
        "delivered challan",
        salesResRows,
      );

      // 1b. Reject any attempt to remove or reduce Delivered challan quantities BEFORE stock mutation
      for (const ei of existingItems) {
        const isKept =
          (ei.id && delKeptItemIds.has(String(ei.id))) ||
          (ei.sales_id && delKeptSalesIds.has(String(ei.sales_id)));
        if (!isKept && ei.status === "Delivered") {
          const err = new Error(
            `Cannot remove "${ei.product}" (Batch: ${ei.batch_no || "0"}) from delivered challan ${challanNumber} because it has already been delivered.`,
          );
          err.statusCode = 409;
          throw err;
        }
      }

      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx];
        const matchedEi = matchedChallanByItemIndex.get(idx) || null;
        if (matchedEi && matchedEi.status === "Delivered") {
          const oldQty = Number(matchedEi.quantity || 0);
          const newQty = Number(item.quantity || 0);
          if (newQty < oldQty) {
            const err = new Error(
              `Cannot reduce delivered quantity (${oldQty} -> ${newQty}) for "${matchedEi.product}" (Batch: ${matchedEi.batch_no || "0"}).`,
            );
            err.statusCode = 409;
            throw err;
          }
        }
      }

      // 2. Validate batch availability for all items BEFORE any stock/database mutation
      for (const item of items) {
        const targetProdName = (item.productName || item.product || "").trim();
        const stockCategory =
          item.stockCategory || item.stock_category || "Available";
        const rawBatchNo =
          item.batchNo !== undefined ? item.batchNo : item.batch_no;
        const isSpecified = isBatchSpecified(rawBatchNo);
        const batchNo = isSpecified ? String(rawBatchNo).trim() : null;

        let stockCol = "available_qty";
        if (stockCategory === "Damage") stockCol = "damage_qty";
        else if (stockCategory === "Display") stockCol = "display_qty";

        let bCheckQuery = `SELECT id, batch_number, "${stockCol}" FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))`;
        let bCheckParams = [targetProdName];
        if (isSpecified) {
          bCheckQuery += " AND LOWER(TRIM(batch_number)) = LOWER(TRIM($2))";
          bCheckParams.push(batchNo);
        }
        bCheckQuery += " ORDER BY date ASC, id ASC";

        const bRes = await client.query(bCheckQuery, bCheckParams);
        if (bRes.rows.length === 0) {
          const err = new Error(
            isSpecified
              ? `Batch "${batchNo}" does not exist for product "${targetProdName}".`
              : `No stock batches found for product "${targetProdName}".`,
          );
          err.statusCode = 400;
          throw err;
        }
      }

      // 2b. Delete only non-delivered rows if explicitly removed (Delivered removals already rejected above)
      for (const ei of existingItems) {
        const isKept =
          (ei.id && delKeptItemIds.has(String(ei.id))) ||
          (ei.sales_id && delKeptSalesIds.has(String(ei.sales_id)));
        if (!isKept && ei.id && ei.status !== "Delivered") {
          const qtyToRestore = Number(ei.quantity || 0);
          if (qtyToRestore > 0) {
            await restoreStock(
              ei.product,
              ei.batch_no || "0",
              qtyToRestore,
              ei.stock_category || "Available",
              client,
              {
                sourceType: "delivered_edit_remove_restore",
                sourceId: ei.sales_id || ei.id,
                batchId: ei.batch_id || null,
                productId: ei.product_id || null,
                effectiveDate: date || new Date().toISOString().slice(0, 10),
                notes: `Delivered challan ${challanNumber} non-delivered line removal`,
                actor,
              },
            );
          }
          await client.query("DELETE FROM challans WHERE id = $1", [ei.id]);
        }
      }

      // 3. Adjust stock cleanly (never restore delivered quantities unless product/batch/category changed)
      const affectedSalesIds = Array.from(
        new Set(
          existingItems
            .map((ei) => ei.sales_id)
            .concat(items.map((i) => i.salesId))
            .filter(Boolean),
        ),
      );
      const swappedAwaySaleIds = new Set();

      for (let idx = 0; idx < items.length; idx++) {
        const item = items[idx];
        const targetProdName = (item.productName || item.product || "").trim();
        const newRequestedQty = Number(item.quantity || 0);
        const stockCategory =
          item.stockCategory || item.stock_category || "Available";
        const rawBatchNo =
          item.batchNo !== undefined ? item.batchNo : item.batch_no;
        const isSpecified = isBatchSpecified(rawBatchNo);
        const batchNo = isSpecified ? String(rawBatchNo).trim() : null;
        const notes =
          item.notes !== undefined
            ? item.notes
            : item.narration !== undefined
              ? item.narration
              : item.remarks !== undefined
                ? item.remarks
                : narration !== undefined
                  ? narration
                  : bodyNotes !== undefined
                    ? bodyNotes
                    : bodyRemarks || "";

        const existingChallanItem =
          matchedChallanByItemIndex.get(idx) || null;
        const existingSaleItem = existingChallanItem?.sales_id
          ? salesResRows.find((s) => s.id === existingChallanItem.sales_id) ||
            null
          : item.salesId
            ? salesResRows.find((s) => s.id === item.salesId) || null
            : null;

        let actualBatchNo = batchNo;
        let swapPreCreatedSaleId = null;
        let newDeliveredChallanId = null;
        if (existingChallanItem) {
          const oldQty = Number(existingChallanItem.quantity || 0);
          const slotSaleSourceId =
            existingSaleItem?.id ||
            existingChallanItem.sales_id ||
            existingChallanItem.id;
          const sameProduct =
            (existingChallanItem.product || "").trim().toLowerCase() ===
            targetProdName.toLowerCase();
          const sameBatch =
            normBatchDelivered(existingChallanItem.batch_no) ===
            normBatchDelivered(batchNo || existingChallanItem.batch_no);
          const sameStockCategory =
            (existingChallanItem.stock_category || "Available")
              .trim()
              .toLowerCase() === stockCategory.trim().toLowerCase();

          if (sameProduct && sameBatch && sameStockCategory) {
            // Unchanged slot: never restore delivered stock; deduct only incremental increase
            const qtyDelta = newRequestedQty - oldQty;
            if (qtyDelta > 0) {
              actualBatchNo = await deductStock(
                targetProdName,
                batchNo || existingChallanItem.batch_no || "0",
                qtyDelta,
                stockCategory,
                client,
                {
                  sourceType: "delivered_edit_deduct",
                  sourceId: slotSaleSourceId,
                  effectiveDate: date || new Date().toISOString().slice(0, 10),
                  notes: `Delivered challan ${challanNumber} quantity increase`,
                  actor,
                },
              );
              await resolveNegativeStock(targetProdName, client, {
                sourceId: slotSaleSourceId,
                effectiveDate: date || new Date().toISOString().slice(0, 10),
                actor,
              });
            } else {
              actualBatchNo = existingChallanItem.batch_no || batchNo || null;
            }
          } else {
            // Explicit product/batch/category replacement on challan line
            if (oldQty > 0) {
              await restoreStock(
                existingChallanItem.product,
                existingChallanItem.batch_no || "0",
                oldQty,
                existingChallanItem.stock_category || "Available",
                client,
                {
                  sourceType: "delivered_edit_restore",
                  sourceId: slotSaleSourceId,
                  batchId: existingChallanItem.batch_id || null,
                  productId: existingChallanItem.product_id || null,
                  effectiveDate: date || new Date().toISOString().slice(0, 10),
                  notes: `Delivered challan ${challanNumber} line swap restore`,
                  actor,
                },
              );
              await resolveNegativeStock(existingChallanItem.product, client, {
                sourceId: slotSaleSourceId,
                effectiveDate: date || new Date().toISOString().slice(0, 10),
                actor,
              });
            }

            let deductSourceType = "delivered_edit_deduct";
            let deductSourceId = slotSaleSourceId;
            if (existingSaleItem && targetProdName !== existingSaleItem.product) {
              const otherChSwapRes = await client.query(
                "SELECT id FROM challans WHERE sales_id = $1 AND id != $2 AND is_cancelled = FALSE",
                [existingSaleItem.id, existingChallanItem.id || 0],
              );
              if (otherChSwapRes.rows.length > 0) {
                const targetSaleLookup = await client.query(
                  "SELECT id FROM sales WHERE order_no = $1 AND LOWER(TRIM(product)) = LOWER(TRIM($2))",
                  [parentOrderNo, targetProdName],
                );
                if (targetSaleLookup.rows.length > 0) {
                  deductSourceId = targetSaleLookup.rows[0].id;
                } else {
                  swapPreCreatedSaleId = uid();
                  deductSourceId = swapPreCreatedSaleId;
                  deductSourceType = "sale_create";
                }
              }
            }

            actualBatchNo = await deductStock(
              targetProdName,
              batchNo,
              newRequestedQty,
              stockCategory,
              client,
              {
                sourceType: deductSourceType,
                sourceId: deductSourceId,
                effectiveDate: date || new Date().toISOString().slice(0, 10),
                notes: `Delivered challan ${challanNumber} line swap deduction`,
                actor,
              },
            );
            await resolveNegativeStock(targetProdName, client, {
              sourceId: deductSourceId,
              effectiveDate: date || new Date().toISOString().slice(0, 10),
              actor,
            });
          }
        } else {
          // New line added to delivered challan
          newDeliveredChallanId = !item.salesId ? uid() : null;
          const newLineSourceId = item.salesId || newDeliveredChallanId;
          const newLineSourceType = item.salesId
            ? "delivered_edit_deduct"
            : "sale_create";
          actualBatchNo = await deductStock(
            targetProdName,
            batchNo,
            newRequestedQty,
            stockCategory,
            client,
            {
              sourceType: newLineSourceType,
              sourceId: newLineSourceId,
              effectiveDate: date || new Date().toISOString().slice(0, 10),
              notes: `Delivered challan ${challanNumber} new line`,
              actor,
            },
          );
          await resolveNegativeStock(targetProdName, client, {
            sourceId: newLineSourceId,
            effectiveDate: date || new Date().toISOString().slice(0, 10),
            actor,
          });
        }

        const effectiveDelBatchNo = actualBatchNo || batchNo || null;
        const delBatchIdentity = await resolveBatchIdentity(
          targetProdName,
          effectiveDelBatchNo || "0",
          client,
        );

        // Lookup category of new product
        const productLookup = await client.query(
          "SELECT category FROM products WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) LIMIT 1",
          [targetProdName],
        );
        const prodCategory =
          productLookup.rows.length > 0
            ? productLookup.rows[0].category
            : "Other";

        let isSharedSale = false;
        if (existingSaleItem) {
          const otherChRes = await client.query(
            "SELECT id FROM challans WHERE sales_id = $1 AND id != $2 AND is_cancelled = FALSE",
            [existingSaleItem.id, existingChallanItem?.id || 0],
          );
          isSharedSale = otherChRes.rows.length > 0;
        }

        if (
          existingSaleItem &&
          (!isSharedSale || targetProdName === existingSaleItem.product)
        ) {
          const shouldUpdateBatchOnSale =
            !isSharedSale ||
            existingSaleItem.batch_no === (actualBatchNo || batchNo || null);
          const updateBatchVal = shouldUpdateBatchOnSale
            ? actualBatchNo || batchNo || null
            : existingSaleItem.batch_no;
          const updateStockCatVal = shouldUpdateBatchOnSale
            ? stockCategory
            : existingSaleItem.stock_category;

          await client.query(
            `UPDATE sales SET 
               product = $1, 
               category = $2, 
               batch_no = $3, 
               stock_category = $4, 
               remarks = $5, 
               customer = COALESCE($6, customer), 
               client_phone = COALESCE($7, client_phone), 
               order_date = COALESCE($8, order_date),
               product_id = COALESCE($9, product_id),
               batch_id = COALESCE($10, batch_id),
               updated_at = CURRENT_TIMESTAMP 
             WHERE id = $11`,
            [
              targetProdName,
              prodCategory,
              updateBatchVal,
              updateStockCatVal,
              notes,
              finalCustomer,
              client_phone,
              date,
              delBatchIdentity.productId,
              delBatchIdentity.batchId,
              existingSaleItem.id,
            ],
          );
        } else if (
          existingSaleItem &&
          isSharedSale &&
          targetProdName !== existingSaleItem.product
        ) {
          // Product was swapped on a shared sale item: create or link to sale row for targetProdName
          swappedAwaySaleIds.add(existingSaleItem.id);

          const targetSaleRes = await client.query(
            "SELECT * FROM sales WHERE order_no = $1 AND LOWER(TRIM(product)) = LOWER(TRIM($2))",
            [parentOrderNo, targetProdName],
          );
          let targetSaleId = null;
          if (targetSaleRes.rows.length > 0) {
            targetSaleId = targetSaleRes.rows[0].id;
          } else {
            const newSaleId = swapPreCreatedSaleId || uid();
            const newSaleRes = await client.query(
              `INSERT INTO sales 
                 (id, order_no, customer, client_phone, product, category, ordered_qty, delivered_qty, pending_qty, rate, "GST", total_price, order_date, value_category, batch_no, remarks, status, stock_category, damage_qty, product_id, batch_id, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 0, $8, 0, $9, $10, 'Standard', $11, $12, 'Delivered', $13, 0, $14, $15, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) RETURNING id`,
              [
                newSaleId,
                parentOrderNo,
                finalCustomer,
                client_phone || existingSaleItem.client_phone || "",
                targetProdName,
                prodCategory,
                newRequestedQty,
                Number(existingSaleItem.rate || 0),
                newRequestedQty * Number(existingSaleItem.rate || 0),
                date || existingSaleItem.order_date || new Date().toISOString().slice(0, 10),
                effectiveDelBatchNo,
                notes,
                stockCategory,
                delBatchIdentity.productId,
                delBatchIdentity.batchId,
              ],
            );
            targetSaleId = newSaleRes.rows[0].id;
          }

          if (existingChallanItem) {
            existingChallanItem.sales_id = targetSaleId;
          }
          affectedSalesIds.push(targetSaleId);
        }

        if (existingChallanItem) {
          await client.query(
            `UPDATE challans SET 
               product = $1, 
               batch_no = $2, 
               quantity = $3, 
               stock_category = $4, 
               notes = $5, 
               customer = COALESCE($6, customer), 
               client_phone = COALESCE($7, client_phone), 
               sales_id = $8, 
               status = 'Delivered',
               product_id = COALESCE($9, product_id),
               batch_id = COALESCE($10, batch_id),
               updated_at = CURRENT_TIMESTAMP 
             WHERE id = $11`,
            [
              targetProdName,
              effectiveDelBatchNo,
              newRequestedQty,
              stockCategory,
              notes,
              finalCustomer,
              client_phone,
              existingChallanItem.sales_id,
              delBatchIdentity.productId,
              delBatchIdentity.batchId,
              existingChallanItem.id,
            ],
          );
        } else {
          // Newly added item to delivered challan group
          await client.query(
            `INSERT INTO challans
               (id, challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, stock_category, product_id, batch_id, is_printed, is_built, is_cancelled)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Delivered', $9, $10, $11, $12, $13, FALSE, FALSE, FALSE)`,
            [
              newDeliveredChallanId || uid(),
              challanNumber,
              item.salesId || null,
              finalCustomer,
              client_phone || "",
              targetProdName,
              effectiveDelBatchNo,
              newRequestedQty,
              date || new Date().toISOString().slice(0, 10),
              notes,
              stockCategory,
              delBatchIdentity.productId,
              delBatchIdentity.batchId,
            ],
          );
        }
      }

      // 4. Synchronize sales records (delivered_qty, pending_qty, ordered_qty, status, total_price)
      for (const sId of Array.from(new Set(affectedSalesIds))) {
        const saleRes = await client.query(
          "SELECT * FROM sales WHERE id = $1",
          [sId],
        );
        if (saleRes.rows.length === 0) continue;
        const sale = saleRes.rows[0];

        // Sum of delivered quantities from all non-cancelled delivered challans for this sale
        const delRes = await client.query(
          "SELECT COALESCE(SUM(quantity), 0) as del_sum FROM challans WHERE sales_id = $1 AND status = 'Delivered' AND is_cancelled = FALSE",
          [sId],
        );
        const actualDelivered = Number(delRes.rows[0].del_sum || 0);

        // Sum of pending quantities from all active (non-cancelled, non-delivered) challans for this sale
        const pendingChRes = await client.query(
          "SELECT COALESCE(SUM(quantity), 0) as pending_sum FROM challans WHERE sales_id = $1 AND status != 'Delivered' AND is_cancelled = FALSE",
          [sId],
        );
        const activePendingChallansQty = Number(
          pendingChRes.rows[0].pending_sum || 0,
        );

        const cancelledQty = Number(sale.cancelled_qty || 0);
        const shouldPreserveOrdered =
          preserveOrderedQty ||
          reopenPending ||
          cancelledQty > 0 ||
          items.some(
            (it) =>
              (it.salesId === sId || it.id === sId) &&
              (it.preserveOrderedQty || it.reopenPending),
          );

        let newOrderedQty;
        let newPendingQty;

        if (shouldPreserveOrdered) {
          const origOrdered = Number(sale.ordered_qty || 0);
          newOrderedQty = Math.max(
            origOrdered,
            actualDelivered + activePendingChallansQty + cancelledQty,
          );
          newPendingQty = Math.max(
            activePendingChallansQty,
            Math.max(0, newOrderedQty - actualDelivered - cancelledQty),
          );
        } else {
          // When editing delivered orders, the fulfilled order quantity is synchronized to actualDelivered plus any active pending drafts
          newOrderedQty = actualDelivered + activePendingChallansQty;
          newPendingQty = activePendingChallansQty;
        }

        let newStatus = "Pending";
        if (
          actualDelivered >= Math.max(0, newOrderedQty - cancelledQty) &&
          activePendingChallansQty === 0 &&
          actualDelivered > 0
        ) {
          newStatus = "Delivered";
        } else if (actualDelivered > 0) {
          newStatus = "Partial";
        } else if (newPendingQty === 0 && actualDelivered === 0) {
          newStatus = "Cancelled";
        }

        const rate = Number(sale.rate || 0);
        const totalPrice = newOrderedQty * rate;

        await client.query(
          `UPDATE sales SET 
             ordered_qty = $1, 
             delivered_qty = $2, 
             pending_qty = $3, 
             status = $4, 
             total_price = $5, 
             updated_at = CURRENT_TIMESTAMP 
           WHERE id = $6`,
          [newOrderedQty, actualDelivered, newPendingQty, newStatus, totalPrice, sId],
        );
      }

      return { oldItems: existingItems };
    });

    await logAudit(req, {
      module: "challans",
      action: "UPDATE",
      entityType: "delivered_order_group",
      entityId: challanNumber,
      entityName: `${challanNumber} - ${customer || ""}`.trim(),
      summary: `Updated delivered order group ${challanNumber} for ${customer || "customer"}`,
      oldData: deliveredResult?.oldItems || null,
      newData: req.body,
    });

    res.json({ success: true });
  } catch (err) {
    console.error("PUT /api/delivered-orders/group error:", err);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// Generate a single P-xxxx draft challan for an entire pending order group
app.post("/api/challans/group/generate-pending", async (req, res) => {
  const { orderNo, salesIds } = req.body;
  try {
    const result = await db.withTransaction(async (client) => {
      let salesRows = [];
      if (salesIds && Array.isArray(salesIds) && salesIds.length > 0) {
        const validIds = salesIds.filter((id) => Boolean(id));
        if (validIds.length > 0) {
          const salesRes = await client.query(
            "SELECT * FROM sales WHERE id = ANY($1::uuid[]) AND status != 'Cancelled' AND pending_qty > 0 ORDER BY id ASC FOR UPDATE",
            [validIds],
          );
          salesRows = salesRes.rows;
        }
      }

      if (salesRows.length === 0 && orderNo) {
        const salesRes = await client.query(
          "SELECT * FROM sales WHERE order_no = $1 AND status != 'Cancelled' AND pending_qty > 0 ORDER BY id ASC FOR UPDATE",
          [orderNo],
        );
        salesRows = salesRes.rows;
      }

      if (salesRows.length === 0) {
        const err = new Error("No pending sales found for this order.");
        err.statusCode = 404;
        throw err;
      }

      // Lock all challans for the matched sales rows to serialize concurrent generation
      const lockedChallansRes = await client.query(
        `SELECT * FROM challans WHERE sales_id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`,
        [salesRows.map((s) => s.id)],
      );
      const activeLockedChallans = lockedChallansRes.rows.filter(
        (ch) => !ch.is_cancelled && ch.status !== "Cancelled",
      );

      // Check if a P- draft challan already exists for any of these sales
      const existingPChallans = activeLockedChallans.filter(
        (ch) =>
          ch.challan_no &&
          ch.challan_no.startsWith("P-") &&
          ch.status === "Pending",
      );

      if (existingPChallans.length > 0) {
        return existingPChallans;
      }

      // Generate a single P- draft challan number for all pending items in this order
      const existingCH = await client.query(
        `SELECT challan_no FROM challans WHERE (sales_id = ANY($1::uuid[]) OR ($2 <> '' AND sales_id IN (SELECT id FROM sales WHERE order_no = $2))) AND (challan_no LIKE 'CH-%' OR challan_no LIKE 'CH%') AND is_cancelled = FALSE AND status != 'Delivered' ORDER BY id ASC LIMIT 1`,
        [salesRows.map((s) => s.id), orderNo || salesRows[0]?.order_no || ""],
      );
      let pGroupNum;
      if (existingCH.rows.length > 0) {
        const candidate = existingCH.rows[0].challan_no.replace(/^CH-?/, "P-");
        const candidateExists = await client.query(
          "SELECT 1 FROM challans WHERE challan_no = $1 AND is_cancelled = FALSE",
          [candidate],
        );
        if (candidateExists.rows.length === 0) {
          pGroupNum = candidate;
        } else {
          pGroupNum = await getNextChallanNumber("P-", client);
        }
      } else {
        pGroupNum = await getNextChallanNumber("P-", client);
      }
      const createdChallans = [];

      for (const sale of salesRows) {
        const saleActiveChallans = activeLockedChallans.filter(
          (ch) => ch.sales_id === sale.id,
        );
        const deliveredInActive = saleActiveChallans
          .filter((ch) => ch.status === "Delivered")
          .reduce((sum, ch) => sum + Number(ch.quantity || 0), 0);
        const effectiveDelivered = Math.max(
          Number(sale.delivered_qty || 0),
          deliveredInActive,
        );
        const derivedRemaining = Math.max(
          0,
          Number(sale.ordered_qty || 0) -
            effectiveDelivered -
            Math.max(0, Number(sale.cancelled_qty || 0)),
        );
        const authoritativePending =
          sale.pending_qty !== null && sale.pending_qty !== undefined
            ? Math.min(derivedRemaining, Math.max(0, Number(sale.pending_qty)))
            : derivedRemaining;
        const coveredQty = saleActiveChallans
          .filter((ch) => ch.status !== "Delivered")
          .reduce((sum, ch) => sum + Number(ch.quantity || 0), 0);
        const unhandledQty = Math.max(0, authoritativePending - coveredQty);

        if (unhandledQty > 0) {
          const fallbackIdentity = !sale.batch_id
            ? await resolveBatchIdentity(sale.product, sale.batch_no || "0", client)
            : { productId: sale.product_id || null, batchId: sale.batch_id };
          const insRes = await client.query(
            `INSERT INTO challans 
            (product_id, batch_id, challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, stock_category, is_printed, is_built, is_cancelled, is_order) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'Pending', CURRENT_DATE, $10, $11, FALSE, FALSE, FALSE, $12) RETURNING *`,
            [
              sale.product_id || fallbackIdentity.productId || null,
              sale.batch_id || fallbackIdentity.batchId || null,
              pGroupNum,
              sale.id,
              sale.customer,
              sale.client_phone || "",
              sale.product,
              sale.batch_no || "0",
              unhandledQty,
              sale.remarks || "",
              sale.stock_category || "Available",
              Boolean(sale.is_order),
            ],
          );
          createdChallans.push(insRes.rows[0]);
        }
      }

      if (createdChallans.length === 0) {
        const err = new Error(
          "No remaining pending quantity available for this sales order.",
        );
        err.statusCode = 409;
        throw err;
      }

      return createdChallans;
    });

    await logAudit(req, {
      module: "challans",
      action: "CREATE",
      entityType: "pending_challan_group",
      entityId: result[0]?.challan_no || orderNo || null,
      entityName: result[0] ? `${result[0].challan_no} - ${result[0].customer}` : orderNo || null,
      summary: `Generated pending challan ${result[0]?.challan_no || ""} for ${result[0]?.customer || orderNo || ""}`,
      newData: result,
    });

    res.json(result);
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("PUT /api/orders/group error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// Confirm an entire challan group (Pending → Confirmed, no stock deduction)
app.put("/api/challans/group/:challanNumber/confirm", async (req, res) => {
  const { challanNumber } = req.params;
  try {
    await db.withTransaction(async (client) => {
      const preChRes = await client.query(
        "SELECT id, sales_id FROM challans WHERE challan_no = $1 ORDER BY id ASC",
        [challanNumber],
      );
      if (preChRes.rows.length === 0) {
        const err = new Error("No confirmable challan items found.");
        err.statusCode = 404;
        throw err;
      }
      const salesIds = Array.from(
        new Set(preChRes.rows.map((c) => c.sales_id).filter(Boolean)),
      ).sort();
      if (salesIds.length > 0) {
        await client.query(
          "SELECT id FROM sales WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE",
          [salesIds],
        );
      }

      const challanRes = await client.query(
        "SELECT * FROM challans WHERE challan_no = $1 AND is_cancelled = FALSE AND status = 'Pending' ORDER BY id ASC FOR UPDATE",
        [challanNumber],
      );
      if (challanRes.rows.length === 0) {
        const err = new Error("No confirmable challan items found.");
        err.statusCode = 409;
        throw err;
      }
      // Update all items to Confirmed and refresh updated_at
      await client.query(
        "UPDATE challans SET status = 'Confirmed', updated_at = CURRENT_TIMESTAMP WHERE challan_no = $1 AND is_cancelled = FALSE AND status = 'Pending'",
        [challanNumber],
      );
      for (const sid of salesIds) {
        await client.query(
          "UPDATE sales SET status = CASE WHEN status = 'Pending' THEN 'Confirmed' ELSE status END, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
          [sid],
        );
      }
    });

    await logAudit(req, {
      module: "challans",
      action: "CONFIRM",
      entityType: "challan_group",
      entityId: challanNumber,
      entityName: challanNumber,
      summary: `Confirmed challan group ${challanNumber}`,
    });

    res.json({ success: true });
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("PUT /api/orders/group error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// Deliver an entire challan group — FIFO stock deduction for every item
app.put("/api/challans/group/:challanNumber/deliver", async (req, res) => {
  const { challanNumber } = req.params;
  const { deliveryDate, deliveredAt } = req.body || {};
  const effectiveDeliveredAt = deliveredAt ? new Date(deliveredAt) : new Date();
  const effectiveDeliveryDate = deliveryDate ? String(deliveryDate).slice(0, 10) : getIstDateString(effectiveDeliveredAt);

  try {
    await db.withTransaction(async (client) => {
      // Canonical lock order: lock sales (sorted) BEFORE challans (sorted)
      const preChRes = await client.query(
        "SELECT id, sales_id FROM challans WHERE challan_no = $1 ORDER BY created_at ASC, id ASC",
        [challanNumber],
      );
      if (preChRes.rows.length === 0) {
        const err = new Error("No deliverable challan items found.");
        err.statusCode = 404;
        throw err;
      }
      const discoveredSalesIds = Array.from(
        new Set(preChRes.rows.map((r) => r.sales_id).filter(Boolean)),
      ).sort();
      const lockedSalesMap = new Map();
      if (discoveredSalesIds.length > 0) {
        const lockedSalesRes = await client.query(
          "SELECT * FROM sales WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE",
          [discoveredSalesIds],
        );
        for (const s of lockedSalesRes.rows) {
          lockedSalesMap.set(String(s.id), s);
        }
      }

      const allChallanRes = await client.query(
        "SELECT * FROM challans WHERE challan_no = $1 ORDER BY created_at ASC, id ASC FOR UPDATE",
        [challanNumber],
      );
      if (allChallanRes.rows.length === 0) {
        const err = new Error("No deliverable challan items found.");
        err.statusCode = 404;
        throw err;
      }

      const deliverableRows = allChallanRes.rows.filter(
        (c) =>
          !c.is_cancelled &&
          c.status !== "Cancelled" &&
          c.status !== "Delivered",
      );
      if (deliverableRows.length === 0) {
        const hasAlreadyDelivered = allChallanRes.rows.some(
          (c) => !c.is_cancelled && c.status === "Delivered",
        );
        const err = new Error(
          hasAlreadyDelivered
            ? "Challan group is already delivered."
            : "Cannot deliver a cancelled challan.",
        );
        err.statusCode = 409;
        throw err;
      }

      for (const challan of deliverableRows) {
        if (challan.sales_id) {
          const freshSaleRes = await client.query(
            "SELECT * FROM sales WHERE id = $1 FOR UPDATE",
            [challan.sales_id],
          );
          const sale =
            freshSaleRes.rows[0] ||
            lockedSalesMap.get(String(challan.sales_id)) ||
            null;
          await validateAndDeliverChallan(client, sale, challan, {
            effectiveDeliveredAt,
            effectiveDeliveryDate,
          });
        } else {
          const quantityToDeliver = Number(challan.quantity || 0);
          if (quantityToDeliver <= 0) {
            await client.query("DELETE FROM challans WHERE id = $1", [
              challan.id,
            ]);
            continue;
          }
          await client.query(
            "UPDATE challans SET status = 'Delivered', batch_no = $1, delivered_at = $2, delivery_date = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $4",
            [challan.batch_no || "0", effectiveDeliveredAt, effectiveDeliveryDate, challan.id],
          );
        }
      }
    });

    await logAudit(req, {
      module: "challans",
      action: "DELIVER",
      entityType: "challan_group",
      entityId: challanNumber,
      entityName: challanNumber,
      summary: `Delivered challan group ${challanNumber} on ${effectiveDeliveryDate}`,
      newData: { deliveryDate: effectiveDeliveryDate },
    });

    res.json({ success: true, deliveryDate: effectiveDeliveryDate });
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("PUT /api/challans/group/deliver error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// Update bill_no for an entire challan group
app.put("/api/challans/group/:challanNumber/bill", async (req, res) => {
  const { challanNumber } = req.params;
  const { billNo, bill_no } = req.body;
  const finalBillNo = (billNo !== undefined ? billNo : bill_no) ?? null;
  try {
    await db.query("UPDATE challans SET bill_no = $1 WHERE challan_no = $2", [
      finalBillNo,
      challanNumber,
    ]);
    await logAudit(req, {
      module: "challans",
      action: "UPDATE",
      entityType: "challan_bill",
      entityId: challanNumber,
      entityName: challanNumber,
      summary: `Updated bill no for challan ${challanNumber} to ${finalBillNo || "(cleared)"}`,
      newData: { billNo: finalBillNo },
    });
    res.json({ success: true, billNo: finalBillNo });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete entire challan group by challanNo (safe – only after cancellation so stock movements are preserved)
app.delete("/api/challans/group/:challanNumber", async (req, res) => {
  const { challanNumber } = req.params;
  try {
    const existingRows = await db.withTransaction(async (client) => {
      const existing = await client.query(
        "SELECT * FROM challans WHERE challan_no = $1 ORDER BY id ASC FOR UPDATE",
        [challanNumber],
      );
      if (existing.rows.length === 0) {
        const err = new Error("Challan not found");
        err.statusCode = 404;
        throw err;
      }

      const hasDeliveredHistory = existing.rows.some(
        (r) =>
          r.status === "Delivered" ||
          r.delivered_at != null ||
          r.delivery_date != null,
      );
      if (hasDeliveredHistory) {
        const err = new Error(
          "Cannot delete a delivered challan or previously delivered order history; cancel the sales order instead.",
        );
        err.statusCode = 409;
        throw err;
      }

      const hasUncancelled = existing.rows.some(
        (r) => !r.is_cancelled && r.status !== "Cancelled",
      );
      if (hasUncancelled) {
        const err = new Error(
          "Cancel the challan before deleting so stock is properly restored.",
        );
        err.statusCode = 400;
        throw err;
      }

      const challanIds = existing.rows.map((r) => r.id);
      const returnLinkCheck = await client.query(
        "SELECT 1 FROM sales_returns WHERE challan_id = ANY($1::uuid[]) LIMIT 1",
        [challanIds],
      );
      let hasAllocRef = false;
      if (await hasReturnAllocationsTable(client)) {
        const allocRef = await client.query(
          "SELECT 1 FROM sales_return_allocations WHERE challan_id = ANY($1::uuid[]) LIMIT 1",
          [challanIds],
        );
        hasAllocRef = allocRef.rows.length > 0;
      }
      if (returnLinkCheck.rows.length > 0 || hasAllocRef) {
        const err = new Error(
          "Cannot delete challan because historical or allocated sales return records reference it.",
        );
        err.statusCode = 409;
        throw err;
      }

      // Delete only the requested cancelled draft challan group; never wipe sibling delivered/cancelled CH- history
      await client.query("DELETE FROM challans WHERE challan_no = $1", [
        challanNumber,
      ]);

      return existing.rows;
    });

    await logAudit(req, {
      module: "challans",
      action: "DELETE",
      entityType: "challan_group",
      entityId: challanNumber,
      entityName: `${challanNumber} - ${existingRows[0]?.customer || ""}`.trim(),
      summary: `Deleted cancelled challan group ${challanNumber} (${existingRows.length} item(s))`,
      oldData: existingRows,
    });
    res.json({ success: true });
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.delete("/api/challans/:id", async (req, res) => {
  const { id } = req.params;
  const actor = resolveActor(req);
  try {
    let deletedChallan = null;
    await db.withTransaction(async (client) => {
      const preChRes = await client.query(
        "SELECT id, sales_id FROM challans WHERE id = $1",
        [id],
      );
      if (preChRes.rows.length > 0 && preChRes.rows[0].sales_id) {
        await client.query(
          "SELECT id FROM sales WHERE id = $1 FOR UPDATE",
          [preChRes.rows[0].sales_id],
        );
      }

      const challanRes = await client.query(
        "SELECT * FROM challans WHERE id = $1 FOR UPDATE",
        [id],
      );

      if (challanRes.rows.length > 0) {
        const challan = challanRes.rows[0];
        deletedChallan = challan;

        if (
          challan.status === "Delivered" ||
          challan.delivered_at != null ||
          challan.delivery_date != null
        ) {
          const err = new Error(
            "Cannot delete a delivered challan; use order or challan cancellation instead to preserve delivery history.",
          );
          err.statusCode = 409;
          throw err;
        }

        const returnLinkCheck = await client.query(
          "SELECT 1 FROM sales_returns WHERE challan_id = $1 LIMIT 1",
          [id],
        );
        let hasAllocRef = false;
        if (await hasReturnAllocationsTable(client)) {
          const allocRef = await client.query(
            "SELECT 1 FROM sales_return_allocations WHERE challan_id = $1 LIMIT 1",
            [id],
          );
          hasAllocRef = allocRef.rows.length > 0;
        }
        if (returnLinkCheck.rows.length > 0 || hasAllocRef) {
          const err = new Error(
            "Cannot delete challan because linked or allocated sales return records reference it.",
          );
          err.statusCode = 409;
          throw err;
        }

        if (!challan.is_cancelled && challan.status !== "Cancelled") {
          const stockCategory = challan.stock_category || "Available";
          const { restoreQty } = await computeChallanCancelRestoration(
            client,
            challan,
          );

          if (restoreQty > 0) {
            await restoreStock(
              challan.product,
              challan.batch_no || "0",
              restoreQty,
              stockCategory,
              client,
              {
                sourceType: "challan_delete_restore",
                sourceId: challan.sales_id || challan.id,
                idempotencyPrefix: `challan_delete:${challan.id}`,
                batchId: challan.batch_id || null,
                productId: challan.product_id || null,
                effectiveDate: getIstDateString(),
                notes: `Deleted challan ${challan.challan_no || challan.id}`,
                actor,
              },
            );
          }

          await client.query("DELETE FROM challans WHERE id = $1", [id]);

          if (challan.sales_id) {
            await recomputeSaleStateAfterCancel(client, challan.sales_id);
          }
        } else {
          await client.query("DELETE FROM challans WHERE id = $1", [id]);
        }
      }
    });

    if (deletedChallan) {
      await logAudit(req, {
        module: "challans",
        action: "DELETE",
        entityType: "challan",
        entityId: id,
        entityName: `${deletedChallan.challan_no || ""} - ${deletedChallan.customer || ""} (${deletedChallan.product || ""})`.trim(),
        summary: `Deleted challan item ${deletedChallan.challan_no || ""}: ${deletedChallan.quantity} x ${deletedChallan.product}`,
        oldData: deletedChallan,
      });
    }

    res.json({ success: true });
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("DELETE /api/challans/:id error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

// --- Clients ---
app.get("/api/clients", async (req, res) => {
  try {
    const result = await db.query("SELECT * FROM clients ORDER BY name ASC");
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/clients", async (req, res) => {
  const { name, name_gujarati, nameGujarati, phone, price_category } = req.body;
  const nameTrimmed = name ? String(name).trim() : "";
  const nameGujaratiTrimmed =
    name_gujarati || nameGujarati
      ? String(name_gujarati || nameGujarati).trim()
      : null;
  const phoneTrimmed = phone ? String(phone).trim() : "";

  if (!nameTrimmed) {
    return res.status(400).json({ error: "Client name is required" });
  }

  try {
    // Check duplicate name
    const existingName = await db.query(
      "SELECT id, name FROM clients WHERE LOWER(TRIM(name)) = LOWER($1)",
      [nameTrimmed],
    );
    if (existingName.rows.length > 0) {
      return res
        .status(400)
        .json({ error: `Client "${nameTrimmed}" already exists in DB` });
    }

    // Check duplicate phone
    if (phoneTrimmed) {
      const existingPhone = await db.query(
        "SELECT id, name FROM clients WHERE TRIM(phone) = $1",
        [phoneTrimmed],
      );
      if (existingPhone.rows.length > 0) {
        return res.status(400).json({
          error: `Phone number "${phoneTrimmed}" is already registered to "${existingPhone.rows[0].name}"`,
        });
      }
    }

    const result = await db.query(
      "INSERT INTO clients (name, name_gujarati, phone, price_category) VALUES ($1, $2, $3, $4) RETURNING *",
      [
        nameTrimmed,
        nameGujaratiTrimmed,
        phoneTrimmed,
        price_category || "Regular",
      ],
    );
    await logAudit(req, {
      module: "clients",
      action: "CREATE",
      entityType: "client",
      entityId: result.rows[0].id,
      entityName: result.rows[0].name,
      summary: `Created client ${result.rows[0].name}`,
      newData: result.rows[0],
    });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/clients/bulk", async (req, res) => {
  const clients = req.body;
  if (!Array.isArray(clients) || clients.length === 0) {
    return res.status(400).json({ error: "No client data provided" });
  }
  try {
    const responsePayload = await db.withTransaction(async (client) => {
      // Fetch existing clients to check for duplicate names and phone numbers
      const existingDbClients = await client.query(
        "SELECT id, name, phone FROM clients",
      );

      const existingNames = new Map(); // nameLower -> row
      const existingPhones = new Map(); // phoneTrimmed -> row

      for (const row of existingDbClients.rows) {
        if (row.name) existingNames.set(row.name.trim().toLowerCase(), row);
        if (row.phone && row.phone.trim())
          existingPhones.set(row.phone.trim(), row);
      }

      const inserted = [];
      const skipped = [];

      for (const c of clients) {
        const nameTrimmed = c.name ? String(c.name).trim() : "";
        const phoneTrimmed = c.phone ? String(c.phone).trim() : "";
        const nameGujaratiTrimmed =
          c.name_gujarati || c.nameGujarati
            ? String(c.name_gujarati || c.nameGujarati).trim()
            : null;
        const nameLower = nameTrimmed.toLowerCase();

        if (!nameTrimmed) {
          skipped.push({ ...c, reason: "Missing client name" });
          continue;
        }

        const nameMatch = existingNames.get(nameLower);
        const phoneMatch = phoneTrimmed
          ? existingPhones.get(phoneTrimmed)
          : null;

        if (nameMatch && phoneMatch) {
          const phoneOwner = phoneMatch.name;
          const reason =
            phoneOwner.toLowerCase() !== nameLower
              ? `Name & Phone exist (Phone used by "${phoneOwner}")`
              : `Client "${nameTrimmed}" already exists in DB`;
          skipped.push({ ...c, reason });
          continue;
        }

        if (nameMatch) {
          skipped.push({
            ...c,
            reason: `Client name "${nameTrimmed}" already exists in DB`,
          });
          continue;
        }

        if (phoneMatch) {
          skipped.push({
            ...c,
            reason: `Phone number "${phoneTrimmed}" already belongs to "${phoneMatch.name}"`,
          });
          continue;
        }

        const result = await client.query(
          `INSERT INTO clients (name, name_gujarati, phone, price_category)
           VALUES ($1, $2, $3, $4)
           RETURNING *`,
          [
            nameTrimmed,
            nameGujaratiTrimmed,
            phoneTrimmed,
            c.price_category ? String(c.price_category).trim() : "Regular",
          ],
        );

        const newRow = result.rows[0];
        inserted.push(newRow);
        existingNames.set(nameLower, newRow);
        if (phoneTrimmed) {
          existingPhones.set(phoneTrimmed, newRow);
        }
      }

      return {
        success: true,
        count: inserted.length,
        skippedCount: skipped.length,
        clients: inserted,
        skipped,
      };
    });

    await logAudit(req, {
      module: "clients",
      action: "CREATE",
      entityType: "client_bulk",
      entityName: `${responsePayload.count} client(s)`,
      summary: `Bulk imported ${responsePayload.count} client(s) (${responsePayload.skippedCount} skipped)`,
      newData: { count: responsePayload.count, skippedCount: responsePayload.skippedCount },
    });

    res.json(responsePayload);
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("PUT /api/orders/group error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.put("/api/clients/:id", async (req, res) => {
  const { id } = req.params;
  const { name, name_gujarati, nameGujarati, phone, price_category } = req.body;
  const nameTrimmed = name ? String(name).trim() : "";
  const nameGujaratiRaw =
    name_gujarati !== undefined ? name_gujarati : nameGujarati;
  const nameGujaratiTrimmed =
    nameGujaratiRaw !== undefined
      ? nameGujaratiRaw
        ? String(nameGujaratiRaw).trim()
        : null
      : undefined;
  const phoneTrimmed = phone ? String(phone).trim() : "";

  try {
    if (nameTrimmed) {
      const existingName = await db.query(
        "SELECT id, name FROM clients WHERE LOWER(TRIM(name)) = LOWER($1) AND id != $2",
        [nameTrimmed, id],
      );
      if (existingName.rows.length > 0) {
        return res
          .status(400)
          .json({
            error: `Another client named "${nameTrimmed}" already exists`,
          });
      }
    }

    if (phoneTrimmed) {
      const existingPhone = await db.query(
        "SELECT id, name FROM clients WHERE TRIM(phone) = $1 AND id != $2",
        [phoneTrimmed, id],
      );
      if (existingPhone.rows.length > 0) {
        return res.status(400).json({
          error: `Phone number "${phoneTrimmed}" is already registered to "${existingPhone.rows[0].name}"`,
        });
      }
    }

    const existingClientRes = await db.query(
      "SELECT * FROM clients WHERE id = $1",
      [id],
    );
    const oldClient = existingClientRes.rows[0] || null;

    let result;
    if (nameGujaratiTrimmed !== undefined) {
      result = await db.query(
        "UPDATE clients SET name = $1, name_gujarati = $2, phone = $3, price_category = $4 WHERE id = $5 RETURNING *",
        [nameTrimmed, nameGujaratiTrimmed, phoneTrimmed, price_category, id],
      );
    } else {
      result = await db.query(
        "UPDATE clients SET name = $1, phone = $2, price_category = $3 WHERE id = $4 RETURNING *",
        [nameTrimmed, phoneTrimmed, price_category, id],
      );
    }
    if (result.rows[0]) {
      await logAudit(req, {
        module: "clients",
        action: "UPDATE",
        entityType: "client",
        entityId: id,
        entityName: result.rows[0].name,
        summary: `Updated client ${result.rows[0].name}`,
        oldData: oldClient,
        newData: result.rows[0],
      });
    }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/clients/:id", async (req, res) => {
  const { id } = req.params;
  try {
    const deletedRes = await db.query(
      "DELETE FROM clients WHERE id = $1 RETURNING *",
      [id],
    );
    if (deletedRes.rows[0]) {
      await logAudit(req, {
        module: "clients",
        action: "DELETE",
        entityType: "client",
        entityId: id,
        entityName: deletedRes.rows[0].name,
        summary: `Deleted client ${deletedRes.rows[0].name}`,
        oldData: deletedRes.rows[0],
      });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Users ---
app.get("/api/users", async (req, res) => {
  try {
    const result = await db.query("SELECT id, name, role, email FROM users");
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/users", async (req, res) => {
  const name = req.body?.name ? String(req.body.name).trim() : "";
  const email = req.body?.email ? String(req.body.email).trim() : "";
  const password = req.body?.password !== undefined && req.body?.password !== null ? String(req.body.password) : "";
  const role = req.body?.role === "Admin" || req.body?.role === "Staff" ? req.body.role : null;
  if (!name || !email || !password || !role) {
    return res.status(400).json({ error: "Name, email, password, and valid role (Admin/Staff) are required" });
  }
  try {
    const result = await db.query(
      "INSERT INTO users (name, role, email, password) VALUES ($1, $2, $3, $4) RETURNING id, name, role, email",
      [name, role, email, password],
    );
    await logAudit(req, {
      module: "users",
      action: "CREATE",
      entityType: "user",
      entityId: result.rows[0].id,
      entityName: result.rows[0].name || result.rows[0].email,
      summary: `Created user ${result.rows[0].name || result.rows[0].email} (${result.rows[0].role})`,
      newData: result.rows[0],
    });
    res.json(result.rows[0]);
  } catch (err) {
    if (err.code === "23505") {
      return res.status(409).json({ error: `User with email "${email}" already exists` });
    }
    res.status(500).json({ error: err.message });
  }
});

app.delete("/api/users/:id", async (req, res) => {
  const { id } = req.params;
  try {
    const deletedRes = await db.query(
      "DELETE FROM users WHERE id = $1 RETURNING id, name, role, email",
      [id],
    );
    if (deletedRes.rows[0]) {
      await logAudit(req, {
        module: "users",
        action: "DELETE",
        entityType: "user",
        entityId: id,
        entityName: deletedRes.rows[0].name || deletedRes.rows[0].email,
        summary: `Deleted user ${deletedRes.rows[0].name || deletedRes.rows[0].email}`,
        oldData: deletedRes.rows[0],
      });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Holds ---
app.get("/api/holds", async (req, res) => {
  try {
    const result = await db.query(
      "SELECT * FROM holds ORDER BY hold_date DESC",
    );
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

async function allocateHoldStock(
  productName,
  batchNo,
  quantityToHold,
  client = null,
  movementContext = null,
) {
  const q = client || db;
  const qty = Number(quantityToHold || 0);
  const cleanProduct = (productName || "").trim();
  const specified = isBatchSpecified(batchNo);
  const cleanBatch = specified ? String(batchNo).trim() : null;

  if (qty <= 0 || !cleanProduct) return { heldQty: 0, batchNo: cleanBatch };

  // 1. Query and lock matching batches
  let bQuery = `SELECT id, product_id, batch_number, available_qty, COALESCE(hold_qty, 0) AS hold_qty FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))`;
  let bParams = [cleanProduct];
  if (specified) {
    bQuery += " AND LOWER(TRIM(batch_number)) = LOWER(TRIM($2))";
    bParams.push(cleanBatch);
  }
  bQuery += " ORDER BY date ASC, id ASC FOR UPDATE";

  const batchesResult = await q.query(bQuery, bParams);

  if (batchesResult.rows.length === 0) {
    if (specified) {
      const err = new Error(
        `Batch "${cleanBatch}" does not exist for product "${cleanProduct}".`,
      );
      err.statusCode = 400;
      throw err;
    } else {
      const err = new Error(
        `No stock batches found for product "${cleanProduct}".`,
      );
      err.statusCode = 400;
      throw err;
    }
  }

  let remainingToHold = qty;
  let lastBatchNo = cleanBatch;

  // Allocate across batches with positive available_qty first (FIFO)
  for (const b of batchesResult.rows) {
    if (remainingToHold <= 0) break;
    const avail = Number(b.available_qty || 0);
    if (avail > 0) {
      const canHold = Math.min(remainingToHold, avail);
      const holdBefore = Number(b.hold_qty || 0);
      const holdAfter = holdBefore + canHold;
      await q.query(
        "UPDATE batches SET available_qty = available_qty - $1, hold_qty = COALESCE(hold_qty, 0) + $1 WHERE id = $2",
        [canHold, b.id],
      );
      b.hold_qty = holdAfter;
      b.available_qty = avail - canHold;
      if (movementContext) {
        await recordStockMovement(q, {
          movementType: "IN",
          sourceType: movementContext.sourceType || "hold_allocate",
          sourceId: movementContext.sourceId || null,
          idempotencyKey: movementContext.idempotencyPrefix
            ? `${movementContext.idempotencyPrefix}:${b.id}:in`
            : null,
          productId: b.product_id || null,
          batchId: b.id,
          stockCategory: "Hold",
          quantity: canHold,
          balanceBefore: holdBefore,
          balanceAfter: holdAfter,
          effectiveDate: movementContext.effectiveDate || null,
          notes: movementContext.notes || "Allocated stock to hold",
          actor: movementContext.actor || null,
        });
      }
      remainingToHold -= canHold;
      lastBatchNo = b.batch_number;
    }
  }

  // If remainingToHold > 0 (insufficient stock), deduct deficit into negative available_qty on designated batch without stealing
  if (remainingToHold > 0) {
    const designatedBatch = batchesResult.rows[0];
    const holdBefore = Number(designatedBatch.hold_qty || 0);
    const holdAfter = holdBefore + remainingToHold;
    await q.query(
      "UPDATE batches SET available_qty = available_qty - $1, hold_qty = COALESCE(hold_qty, 0) + $1 WHERE id = $2",
      [remainingToHold, designatedBatch.id],
    );
    if (movementContext) {
      await recordStockMovement(q, {
        movementType: "IN",
        sourceType: movementContext.sourceType || "hold_allocate",
        sourceId: movementContext.sourceId || null,
        idempotencyKey: movementContext.idempotencyPrefix
          ? `${movementContext.idempotencyPrefix}:${designatedBatch.id}:def`
          : null,
        productId: designatedBatch.product_id || null,
        batchId: designatedBatch.id,
        stockCategory: "Hold",
        quantity: remainingToHold,
        balanceBefore: holdBefore,
        balanceAfter: holdAfter,
        effectiveDate: movementContext.effectiveDate || null,
        notes: movementContext.notes || "Allocated stock to hold",
        actor: movementContext.actor || null,
      });
    }
    lastBatchNo = designatedBatch.batch_number;
    remainingToHold = 0;
  }

  return { heldQty: qty, batchNo: lastBatchNo || cleanBatch };
}

async function revertHoldStock(
  productName,
  batchNo,
  quantityToRevert,
  client = null,
  movementContext = null,
) {
  const q = client || db;
  const qty = Number(quantityToRevert || 0);
  const cleanProduct = (productName || "").trim();
  const specified = isBatchSpecified(batchNo);
  const cleanBatch = specified ? String(batchNo).trim() : null;

  if (qty <= 0 || !cleanProduct) return;

  // Revert hold_qty and restore available_qty on specific lots by ID in reverse order (LIFO)
  let hQuery =
    "SELECT id, product_id, batch_number, hold_qty FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))";
  let hParams = [cleanProduct];
  if (specified) {
    hQuery += " AND LOWER(TRIM(batch_number)) = LOWER(TRIM($2))";
    hParams.push(cleanBatch);
  }
  hQuery += " AND hold_qty > 0 ORDER BY date DESC, id DESC FOR UPDATE";

  const heldLots = await q.query(hQuery, hParams);
  let remToRevert = qty;

  for (const lot of heldLots.rows) {
    if (remToRevert <= 0) break;
    const inLot = Number(lot.hold_qty || 0);
    const canRevert = Math.min(remToRevert, inLot);
    if (canRevert > 0) {
      const holdAfter = Math.max(0, inLot - canRevert);
      await q.query(
        "UPDATE batches SET hold_qty = GREATEST(0, COALESCE(hold_qty, 0) - $1), available_qty = available_qty + $1 WHERE id = $2",
        [canRevert, lot.id],
      );
      if (movementContext) {
        await recordStockMovement(q, {
          movementType: "OUT",
          sourceType: movementContext.sourceType || "hold_revert",
          sourceId: movementContext.sourceId || null,
          idempotencyKey: movementContext.idempotencyPrefix
            ? `${movementContext.idempotencyPrefix}:${lot.id}`
            : null,
          productId: lot.product_id || null,
          batchId: lot.id,
          stockCategory: "Hold",
          quantity: canRevert,
          balanceBefore: inLot,
          balanceAfter: holdAfter,
          effectiveDate: movementContext.effectiveDate || null,
          notes: movementContext.notes || "Reverted hold stock",
          actor: movementContext.actor || null,
        });
      }
      remToRevert -= canRevert;
    }
  }

  // Legacy fallback if hold_qty was already 0 on lot rows: restore available_qty internally without writing an Available/Hold Daily Export addition
  if (remToRevert > 0) {
    await restoreStock(cleanProduct, cleanBatch, remToRevert, "Available", q, {
      ...(movementContext || {}),
      skipMovement: true,
    });
  }
}

app.post("/api/holds", async (req, res) => {
  const actor = resolveActor(req);
  const {
    client_name,
    client_phone,
    product_name,
    category,
    quantity,
    batch_no,
    hold_date,
  } = req.body;
  try {
    const rawBatchNo =
      batch_no !== undefined
        ? batch_no
        : req.body.batchNo !== undefined
          ? req.body.batchNo
          : null;
    const qtyVal = Number(quantity || 0);
    if (qtyVal <= 0 || isNaN(qtyVal)) {
      const err = new Error("Quantity must be greater than 0");
      err.statusCode = 400;
      throw err;
    }

    const effectiveHoldDate = hold_date || getIstDateString();
    const result = await db.withTransaction(async (client) => {
      const preHoldId = uid();
      const alloc = await allocateHoldStock(
        product_name,
        rawBatchNo,
        qtyVal,
        client,
        {
          sourceType: "hold_allocate",
          sourceId: preHoldId,
          effectiveDate: effectiveHoldDate,
          notes: `Hold for ${client_name || "client"}`,
          actor,
        },
      );
      const batchIdentity = await resolveBatchIdentity(
        product_name,
        alloc.batchNo || rawBatchNo,
        client,
      );

      const insertRes = await client.query(
        `INSERT INTO holds (id, product_id, batch_id, client_name, client_phone, product_name, category, quantity, batch_no, hold_date, held_qty, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'Active') RETURNING *`,
        [
          preHoldId,
          batchIdentity.productId,
          batchIdentity.batchId,
          client_name,
          client_phone,
          product_name,
          category || "Regular",
          qtyVal,
          alloc.batchNo || null,
          effectiveHoldDate,
          alloc.heldQty,
        ],
      );

      return insertRes.rows[0];
    });

    await logAudit(req, {
      module: "holds",
      action: "CREATE",
      entityType: "hold",
      entityId: result.id,
      entityName: `${result.client_name || ""} - ${result.product_name || ""}`.trim(),
      summary: `Created hold: ${result.quantity} x ${result.product_name} for ${result.client_name}`,
      newData: result,
    });

    res.json(result);
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("POST /api/holds error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.put("/api/holds/group", async (req, res) => {
  const actor = resolveActor(req);
  const { holdIds, clientName, clientPhone, category, holdDate, items } =
    req.body;
  try {
    const rawIds = Array.isArray(holdIds)
      ? holdIds
      : String(holdIds || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);

    if (rawIds.length === 0) {
      const err = new Error("Invalid or missing hold IDs");
      err.statusCode = 400;
      throw err;
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      const err = new Error("Hold items cannot be empty");
      err.statusCode = 400;
      throw err;
    }

    // Normalize duplicate items upfront before transactional changes
    const normalizedItems = normalizeOrderItems(items, category || "Regular");

    const result = await db.withTransaction(async (client) => {
      // 1. Fetch & lock existing holds by IDs
      const holdRes = await client.query(
        "SELECT * FROM holds WHERE id = ANY($1) FOR UPDATE",
        [rawIds],
      );

      if (holdRes.rows.length === 0) {
        const err = new Error(
          "No existing hold records found for the provided IDs",
        );
        err.statusCode = 404;
        throw err;
      }

      if (holdRes.rows.length !== rawIds.length) {
        const err = new Error("One or more hold records not found");
        err.statusCode = 404;
        throw err;
      }

      // Verify all hold rows belong to the same client/order group
      const firstCustomer = (holdRes.rows[0].client_name || "")
        .trim()
        .toLowerCase();
      const allSameCustomer = holdRes.rows.every(
        (h) => (h.client_name || "").trim().toLowerCase() === firstCustomer,
      );
      if (!allSameCustomer) {
        const err = new Error("Provided hold IDs belong to different clients");
        err.statusCode = 400;
        throw err;
      }

      const effectiveClientName = clientName || holdRes.rows[0].client_name;
      const effectiveClientPhone =
        clientPhone !== undefined ? clientPhone : holdRes.rows[0].client_phone;
      const effectiveCategory =
        category || holdRes.rows[0].category || "Regular";
      const effectiveHoldDate =
        holdDate ||
        holdRes.rows[0].hold_date ||
        getIstDateString();

      // 2. Revert existing hold quantities to batches
      for (const oldHold of holdRes.rows) {
        const qtyToRevert = Number(
          oldHold.held_qty !== null && oldHold.held_qty !== undefined
            ? oldHold.held_qty
            : oldHold.quantity || 0,
        );
        if (qtyToRevert > 0) {
          await revertHoldStock(
            oldHold.product_name,
            oldHold.batch_no,
            qtyToRevert,
            client,
            {
              sourceType: "hold_revert",
              sourceId: oldHold.id,
              batchId: oldHold.batch_id || null,
              productId: oldHold.product_id || null,
              effectiveDate: effectiveHoldDate,
              notes: `Hold group edit revert for ${effectiveClientName}`,
              actor,
            },
          );
        }
      }

      // 3. Delete old holds
      await client.query("DELETE FROM holds WHERE id = ANY($1)", [rawIds]);

      // 4. Allocate stock and insert new hold items
      const createdHolds = [];
      for (const item of normalizedItems) {
        const qtyToHold = Number(item.quantity || 0);
        const newHoldId = uid();
        const alloc = await allocateHoldStock(
          item.productName,
          item.batchNo,
          qtyToHold,
          client,
          {
            sourceType: "hold_allocate",
            sourceId: newHoldId,
            effectiveDate: effectiveHoldDate,
            notes: `Hold group edit allocate for ${effectiveClientName}`,
            actor,
          },
        );
        const batchIdentity = await resolveBatchIdentity(
          item.productName,
          alloc.batchNo || item.batchNo,
          client,
        );

        const insertRes = await client.query(
          `INSERT INTO holds (id, product_id, batch_id, client_name, client_phone, product_name, category, quantity, batch_no, hold_date, held_qty, status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'Active') RETURNING *`,
          [
            newHoldId,
            batchIdentity.productId,
            batchIdentity.batchId,
            effectiveClientName,
            effectiveClientPhone,
            item.productName,
            effectiveCategory,
            qtyToHold,
            alloc.batchNo || null,
            effectiveHoldDate,
            alloc.heldQty,
          ],
        );
        createdHolds.push(insertRes.rows[0]);
      }

      return createdHolds;
    });

    await logAudit(req, {
      module: "holds",
      action: "UPDATE",
      entityType: "hold_group",
      entityId: rawIds.join(","),
      entityName: result[0]?.client_name || clientName || null,
      summary: `Updated hold group for ${result[0]?.client_name || clientName || "client"} (${result.length} item(s))`,
      newData: result,
    });

    res.json({ success: true, holds: result });
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("PUT /api/holds/group error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.delete("/api/holds/cancel/:id", async (req, res) => {
  const { id } = req.params;
  const actor = resolveActor(req);
  const ids = id.split(",");
  try {
    let cancelledHolds = [];
    await db.withTransaction(async (client) => {
      const holdRes = await client.query(
        "SELECT * FROM holds WHERE id = ANY($1) FOR UPDATE",
        [ids],
      );
      cancelledHolds = holdRes.rows;
      if (holdRes.rows.length > 0) {
        for (const hold of holdRes.rows) {
          const qtyToRestore = Number(
            hold.held_qty !== null && hold.held_qty !== undefined
              ? hold.held_qty
              : hold.quantity || 0,
          );
          if (qtyToRestore > 0) {
            await revertHoldStock(
              hold.product_name,
              hold.batch_no,
              qtyToRestore,
              client,
              {
                sourceType: "hold_revert",
                sourceId: hold.id,
                batchId: hold.batch_id || null,
                productId: hold.product_id || null,
                effectiveDate: getIstDateString(),
                notes: `Cancelled hold for ${hold.client_name || "client"}`,
                actor,
              },
            );
          }
        }

        await client.query("DELETE FROM holds WHERE id = ANY($1)", [ids]);
      }
    });

    if (cancelledHolds.length > 0) {
      await logAudit(req, {
        module: "holds",
        action: "CANCEL",
        entityType: "hold",
        entityId: id,
        entityName: cancelledHolds[0]?.client_name || null,
        summary: `Cancelled hold(s) for ${cancelledHolds[0]?.client_name || "client"} (${cancelledHolds.length} item(s))`,
        oldData: cancelledHolds,
      });
    }

    res.json({ success: true });
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("DELETE /api/holds/cancel error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

app.delete("/api/holds/:id", async (req, res) => {
  const { id } = req.params;
  const actor = resolveActor(req);
  const ids = (id || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (ids.length === 0) {
    return res.status(400).json({ error: "Invalid or missing hold ID" });
  }

  try {
    const result = await db.withTransaction(async (client) => {
      // 1. Lock and fetch holds to ensure atomic, single execution
      const holdRes = await client.query(
        "SELECT * FROM holds WHERE id = ANY($1) FOR UPDATE",
        [ids],
      );

      if (holdRes.rows.length === 0) {
        const err = new Error("No active holds found for the provided IDs.");
        err.statusCode = 404;
        throw err;
      }

      const holdsToRelease = holdRes.rows;

      // 2. Pre-calculate pool availability per (product, batch) across all releasing items.
      // Pool key is normalized product and batch.
      const poolTotals = new Map();
      for (const hold of holdsToRelease) {
        const heldQty =
          hold.held_qty !== null && hold.held_qty !== undefined
            ? Number(hold.held_qty)
            : Number(hold.quantity || 0);
        const rawBatch = hold.batch_no;
        const isSpecified = isBatchSpecified(rawBatch);
        const bNo = isSpecified ? String(rawBatch).trim().toLowerCase() : "";
        const poolKey = `${(hold.product_name || "").toLowerCase().trim()}|${bNo}`;
        poolTotals.set(poolKey, (poolTotals.get(poolKey) || 0) + heldQty);
      }

      const poolRunningStock = new Map();
      for (const [poolKey, totalHeldInRelease] of poolTotals.entries()) {
        const [prodName, bNo] = poolKey.split("|");
        const isSpecified = Boolean(bNo);

        let bQuery =
          "SELECT id, batch_number, available_qty, hold_qty FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))";
        let bParams = [prodName];
        if (isSpecified) {
          bQuery += " AND LOWER(TRIM(batch_number)) = LOWER(TRIM($2))";
          bParams.push(bNo);
        }
        bQuery += " ORDER BY date ASC, id ASC FOR UPDATE";

        const batchesRes = await client.query(bQuery, bParams);
        const currentAvail = batchesRes.rows.reduce(
          (sum, b) => sum + Number(b.available_qty || 0),
          0,
        );

        // Physical on-hand stock available to satisfy the items in this release:
        // currentAvail is net available after all holds. Adding totalHeldInRelease restores
        // the physical stock that these specific releasing holds reserved.
        const physicalStockForRelease = Math.max(
          0,
          currentAvail + totalHeldInRelease,
        );
        poolRunningStock.set(poolKey, physicalStockForRelease);
      }

      // 3. Determine fulfillable vs pending shortage for each item
      let hasCH = false;
      let hasP = false;

      const itemsDetails = holdsToRelease.map((hold) => {
        const heldQty =
          hold.held_qty !== null && hold.held_qty !== undefined
            ? Number(hold.held_qty)
            : Number(hold.quantity || 0);
        const requestedQty = Number(hold.quantity || 0);

        const rawBatch = hold.batch_no;
        const isSpecified = isBatchSpecified(rawBatch);
        const bNo = isSpecified ? String(rawBatch).trim().toLowerCase() : "";
        const poolKey = `${(hold.product_name || "").toLowerCase().trim()}|${bNo}`;

        const poolAvail = poolRunningStock.get(poolKey) || 0;
        const fulfillableQty = Math.min(requestedQty, poolAvail);
        const pendingQty = Math.max(0, requestedQty - fulfillableQty);

        // Update running physical stock for subsequent items sharing this poolKey
        poolRunningStock.set(poolKey, Math.max(0, poolAvail - fulfillableQty));

        if (fulfillableQty > 0) hasCH = true;
        if (pendingQty > 0) hasP = true;

        return {
          hold,
          heldQty,
          fulfillableQty,
          pendingQty,
        };
      });

      // 4. Generate document numbers
      const orderNum = `ORD-${Date.now().toString(36).toUpperCase()}`;
      let challanNum = null;
      let pChallanNum = null;

      if (hasCH) {
        challanNum = await getNextChallanNumber("CH-", client);
      }
      if (hasP) {
        if (hasCH && challanNum) {
          pChallanNum = challanNum.replace(/^CH-?/, "P-");
        } else {
          pChallanNum = await getNextChallanNumber("P-", client);
        }
      }

      // 5. Process each item: decrement hold_qty from batches, insert sale, insert challan(s)
      for (const details of itemsDetails) {
        const { hold, heldQty, fulfillableQty, pendingQty } = details;
        const quantityVal = Number(hold.quantity || 0);
        const preSaleId = uid();
        const effectiveReleaseDate =
          hold.hold_date || getIstDateString();

        // Subtract hold_qty from the batches that actually have hold_qty for this product/batch
        if (heldQty > 0) {
          const rawBatch = hold.batch_no;
          const isSpecified = isBatchSpecified(rawBatch);
          const bNo = isSpecified ? String(rawBatch).trim() : null;

          let hQuery =
            "SELECT id, product_id, batch_number, hold_qty FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))";
          let hParams = [hold.product_name];
          if (isSpecified) {
            hQuery += " AND LOWER(TRIM(batch_number)) = LOWER(TRIM($2))";
            hParams.push(bNo);
          }
          hQuery += " AND hold_qty > 0 ORDER BY date ASC, id ASC FOR UPDATE";

          const heldLots = await client.query(hQuery, hParams);
          let remToDeduct = heldQty;
          for (const lot of heldLots.rows) {
            if (remToDeduct <= 0) break;
            const inLot = Number(lot.hold_qty || 0);
            const canDeduct = Math.min(remToDeduct, inLot);
            if (canDeduct > 0) {
              const holdAfter = Math.max(0, inLot - canDeduct);
              await client.query(
                "UPDATE batches SET hold_qty = GREATEST(0, COALESCE(hold_qty, 0) - $1) WHERE id = $2",
                [canDeduct, lot.id],
              );
              await recordStockMovement(client, {
                movementType: "OUT",
                sourceType: "sale_create",
                sourceId: preSaleId,
                idempotencyKey: `hold_release:${preSaleId}:${lot.id}`,
                productId: lot.product_id || hold.product_id || null,
                batchId: lot.id,
                stockCategory: "Available",
                quantity: canDeduct,
                balanceBefore: inLot,
                balanceAfter: holdAfter,
                effectiveDate: effectiveReleaseDate,
                notes: `Released hold ${hold.id} into order ${orderNum}`,
                actor,
              });
              remToDeduct -= canDeduct;
            }
          }
        }

        const holdIdentity =
          hold.batch_id
            ? { productId: hold.product_id || null, batchId: hold.batch_id }
            : await resolveBatchIdentity(hold.product_name, hold.batch_no, client);

        // Insert into sales table sharing the same order number
        const saleInsertRes = await client.query(
          `INSERT INTO sales 
          (id, product_id, batch_id, order_no, customer, client_phone, product, category, ordered_qty, delivered_qty, pending_qty, rate, "GST", total_price, order_date, value_category, batch_no, remarks, status, stock_category, damage_qty, created_at, updated_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 0, 0, 0, $12, 'Standard', $13, 'Release from stock', $14, 'Available', 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP) RETURNING *`,
          [
            preSaleId,
            holdIdentity.productId,
            holdIdentity.batchId,
            orderNum,
            hold.client_name,
            hold.client_phone,
            hold.product_name,
            hold.category || "Regular",
            quantityVal,
            0,
            quantityVal,
            effectiveReleaseDate,
            hold.batch_no || null,
            "Pending",
          ],
        );

        const createdSale = saleInsertRes.rows[0];

        // Insert into delivery challans using the shared challan number
        if (fulfillableQty > 0 && challanNum) {
          await client.query(
            `INSERT INTO challans 
            (product_id, batch_id, challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, stock_category, is_printed, is_built, is_cancelled) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'Confirmed', CURRENT_DATE, 'Release from stock', 'Available', FALSE, FALSE, FALSE)`,
            [
              holdIdentity.productId,
              holdIdentity.batchId,
              challanNum,
              createdSale.id,
              hold.client_name,
              hold.client_phone,
              hold.product_name,
              hold.batch_no || null,
              fulfillableQty,
            ],
          );
        }

        // Insert into pending challans for the shortage
        if (pendingQty > 0 && pChallanNum) {
          await client.query(
            `INSERT INTO challans 
            (product_id, batch_id, challan_no, sales_id, customer, client_phone, product, batch_no, quantity, status, created_at, notes, stock_category, is_printed, is_built, is_cancelled) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'Pending', CURRENT_DATE, 'Release from stock', 'Available', FALSE, FALSE, FALSE)`,
            [
              holdIdentity.productId,
              holdIdentity.batchId,
              pChallanNum,
              createdSale.id,
              hold.client_name,
              hold.client_phone,
              hold.product_name,
              hold.batch_no || null,
              pendingQty,
            ],
          );
        }
      }

      // Delete the released holds
      await client.query("DELETE FROM holds WHERE id = ANY($1)", [ids]);

      return {
        success: true,
        orderNo: orderNum,
        challanNo: challanNum,
        pChallanNo: pChallanNum,
      };
    });

    await logAudit(req, {
      module: "holds",
      action: "RELEASE",
      entityType: "hold",
      entityId: id,
      entityName: result.orderNo || id,
      summary: `Released hold(s) into order ${result.orderNo || ""} (Challan: ${result.challanNo || "N/A"})`,
      newData: result,
    });

    res.json(result);
  } catch (err) {
    if (!err.statusCode || err.statusCode >= 500) {
      console.error("DELETE /api/holds/:id error:", err);
    }
    res.status(err.statusCode || 500).json({ error: err.message });
  }
});

async function consumeBatchUpdateNotifications(productId, saleId, client) {
  if (!productId || !client) return;
  await client.query(
    `UPDATE batch_rename_history
     SET is_consumed = TRUE,
         consumed_at = CURRENT_TIMESTAMP,
         consumed_sale_id = $1
     WHERE product_id = $2
       AND is_consumed = FALSE`,
    [saleId || null, productId],
  );
}

app.get("/api/sales/recent-batch-updates", async (req, res) => {
  try {
    const result = await db.query(`
      SELECT DISTINCT p.id AS product_id, p.name AS product_name
      FROM batch_rename_history brh
      JOIN products p ON p.id = brh.product_id
      WHERE brh.is_consumed = FALSE
    `);
    res.json({
      productIds: result.rows.map((r) => r.product_id),
      productNames: result.rows.map((r) => r.product_name),
    });
  } catch (err) {
    console.error("Error in GET /api/sales/recent-batch-updates:", err);
    res.status(500).json({ error: err.message });
  }
});

const {
  getDailyExportLedger,
  getLedgerTransactions,
} = require("./ledgerService");

// --- Daily Export Historical Stock Ledger ---
app.get("/api/daily-export/ledger", async (req, res) => {
  try {
    const today = getIstDateString();
    const startDate = req.query.startDate ? String(req.query.startDate).slice(0, 10) : today;
    const endDate = req.query.endDate ? String(req.query.endDate).slice(0, 10) : today;
    const viewMode = req.query.viewMode === "product" ? "product" : "product_batch";
    const category = req.query.category ? String(req.query.category) : null;
    const search = req.query.search ? String(req.query.search) : null;

    const data = await getDailyExportLedger({
      startDate,
      endDate,
      viewMode,
      category,
      search,
    });
    res.json(data);
  } catch (err) {
    console.error("Error in GET /api/daily-export/ledger:", err);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/daily-export/ledger/transactions", async (req, res) => {
  try {
    const today = getIstDateString();
    const startDate = req.query.startDate ? String(req.query.startDate).slice(0, 10) : today;
    const endDate = req.query.endDate ? String(req.query.endDate).slice(0, 10) : today;
    const batchId = req.query.batchId && isValidUuid(String(req.query.batchId)) ? String(req.query.batchId) : null;
    const batchNo = req.query.batchNo ? String(req.query.batchNo) : null;
    const productId = req.query.productId && isValidUuid(String(req.query.productId)) ? String(req.query.productId) : null;
    const productName = req.query.productName ? String(req.query.productName) : null;
    const unresolvedOnly =
      req.query.unresolvedOnly === "true" || req.query.unresolvedOnly === "1";

    const transactions = await getLedgerTransactions({
      batchId,
      batchNo,
      productId,
      productName,
      unresolvedOnly,
      startDate,
      endDate,
    });
    res.json(transactions);
  } catch (err) {
    console.error("Error in GET /api/daily-export/ledger/transactions:", err);
    res.status(500).json({ error: err.message });
  }
});

async function startServer(port = PORT, options = {}) {
  const useIsolatedRun = Boolean(options.force || options.db || options.deps || options.verifiers);
  if (!useIsolatedRun && _activeHttpServer && _activeHttpServer.listening) {
    return _activeHttpServer;
  }
  if (!useIsolatedRun && _startServerPromise) {
    return _startServerPromise;
  }

  const launch = (async () => {
    const initResult = await initializeServer(options);
    console.log("Connected to PostgreSQL at:", initResult.connectedAt);

    const server = await new Promise((resolve, reject) => {
      let settled = false;
      const httpServer = app.listen(port, () => {
        if (settled) return;
        settled = true;
        console.log(`Server running on port ${port}`);
        resolve(httpServer);
      });
      if (httpServer && typeof httpServer.on === "function") {
        httpServer.on("error", (err) => {
          if (err.code === "EADDRINUSE") {
            console.error(
              `❌ Port ${port} is already in use. Please stop the background process or kill port ${port}.`,
            );
          } else {
            console.error("❌ Server error:", err.message);
          }
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      }
    });

    if (!useIsolatedRun) {
      _activeHttpServer = server;
    }
    return server;
  })();

  if (useIsolatedRun) {
    return await launch;
  }

  _startServerPromise = launch;
  try {
    return await _startServerPromise;
  } finally {
    _startServerPromise = null;
  }
}

if (require.main === module) {
  startServer(PORT).catch((err) => {
    console.error("❌ Server startup aborted:", err.message || err);
    process.exit(1);
  });
}

module.exports = {
  app,
  initializeServer,
  startServer,
  verifyCoreRuntimeColumns,
  verifyRequiredSchema,
  ensureChallanNotesTable,
  isBatchSpecified,
  deductStock,
  restoreStock,
  resolveNegativeStock,
  reconcileAllProductStocks,
  normalizeOrderItems,
  allocateHoldStock,
  revertHoldStock,
  handleOrderGroupUpdate,
  reconcilePendingChallans,
  fixMixedChallanStatuses,
};