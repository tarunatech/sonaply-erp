const db = require("./db");

/**
 * Ensures the unified audit_logs table and indexes exist.
 */
async function ensureAuditLogsTable() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id BIGSERIAL PRIMARY KEY,
      user_id TEXT,
      username TEXT,
      user_role TEXT,
      module TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT,
      entity_name TEXT,
      summary TEXT,
      old_data JSONB,
      new_data JSONB,
      ip_address TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await db.query(
    "CREATE INDEX IF NOT EXISTS idx_audit_logs_created_at ON audit_logs (created_at DESC)"
  );
  await db.query(
    "CREATE INDEX IF NOT EXISTS idx_audit_logs_module_entity ON audit_logs (module, entity_id)"
  );
  await db.query(
    "CREATE INDEX IF NOT EXISTS idx_audit_logs_user ON audit_logs (user_id, created_at DESC)"
  );
}

function safeDecode(value) {
  if (typeof value !== "string") return value ?? null;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Resolves the acting user in an authentication-independent way.
 * Prefers req.user (for future JWT/session middleware), then falls back
 * to request headers sent by the current client, then explicit fallbackActor.
 */
function resolveActor(req, fallbackActor = null) {
  const reqUser = req && req.user ? req.user : null;
  if (reqUser) {
    return {
      userId: reqUser.id != null ? String(reqUser.id) : null,
      username: reqUser.email || reqUser.username || null,
      userRole: reqUser.role || null,
    };
  }

  const headers = (req && req.headers) || {};
  const headerId = headers["x-user-id"];
  const headerUsername = safeDecode(headers["x-username"]);
  const headerRole = safeDecode(headers["x-user-role"]);

  if (headerId || headerUsername || headerRole) {
    return {
      userId: headerId != null ? String(headerId) : null,
      username: headerUsername || null,
      userRole: headerRole || null,
    };
  }

  if (fallbackActor) {
    return {
      userId: fallbackActor.id != null ? String(fallbackActor.id) : null,
      username: fallbackActor.email || fallbackActor.username || null,
      userRole: fallbackActor.role || null,
    };
  }

  return { userId: null, username: null, userRole: null };
}

function getClientIp(req) {
  if (!req) return null;
  const forwarded = req.headers && req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }
  return req.ip || (req.socket && req.socket.remoteAddress) || null;
}

function toJsonParam(value) {
  if (value === undefined || value === null) return null;
  return JSON.stringify(value);
}

/**
 * Records an audit log entry in the unified audit_logs table.
 * Never throws so business operations are never disrupted by logging failures.
 */
async function logAudit(req, entry) {
  const {
    module,
    action,
    entityType,
    entityId = null,
    entityName = null,
    summary = null,
    oldData = null,
    newData = null,
    actor = null,
    client = null,
    throwOnError = false,
  } = entry;

  try {
    const resolved = resolveActor(req, actor);
    const ipAddress = getClientIp(req);
    const q = client || db;

    await q.query(
      `INSERT INTO audit_logs (
        user_id, username, user_role,
        module, action, entity_type, entity_id, entity_name,
        summary, old_data, new_data, ip_address
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12)`,
      [
        resolved.userId,
        resolved.username,
        resolved.userRole,
        module,
        action,
        entityType,
        entityId != null ? String(entityId) : null,
        entityName != null ? String(entityName) : null,
        summary,
        toJsonParam(oldData),
        toJsonParam(newData),
        ipAddress,
      ]
    );
  } catch (err) {
    console.error("Audit log write failed:", err.message);
    if (throwOnError) {
      throw err;
    }
  }
}

module.exports = {
  ensureAuditLogsTable,
  resolveActor,
  logAudit,
};
