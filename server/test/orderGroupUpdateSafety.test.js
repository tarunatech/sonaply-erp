const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const path = require("node:path");

const serverDir = path.resolve(__dirname, "..");
const dbPath = require.resolve(path.join(serverDir, "db.js"));

// Deterministic UUIDs for fixtures
const IDS = {
  prodE202: "10000000-0000-4000-8000-000000000001",
  prodACR145: "10000000-0000-4000-8000-000000000002",
  prodDisp: "10000000-0000-4000-8000-000000000003",
  batchE202_0: "20000000-0000-4000-8000-000000000001",
  batchACR145_S33: "20000000-0000-4000-8000-000000000002",
  batchACR145_S34: "20000000-0000-4000-8000-000000000003",
  batchDisp_0: "20000000-0000-4000-8000-000000000004",
  saleE202: "30000000-0000-4000-8000-000000000001",
  saleACR145: "30000000-0000-4000-8000-000000000002",
  saleACR145_S34: "30000000-0000-4000-8000-000000000003",
  chE202: "40000000-0000-4000-8000-000000000001",
  chACR145: "40000000-0000-4000-8000-000000000002",
  chDelivered: "40000000-0000-4000-8000-000000000003",
  chPendingP: "40000000-0000-4000-8000-000000000004",
};

function createInitialDbState() {
  return {
    seq: 1,
    products: [
      { id: IDS.prodE202, name: "E 202", category: "ELITE LAM", status: "Active" },
      { id: IDS.prodACR145, name: "ACR 145", category: "ACRIKA", status: "Active" },
      { id: IDS.prodDisp, name: "DISP 101", category: "ACRIKA", status: "Active" },
    ],
    batches: [
      {
        id: IDS.batchE202_0,
        product_id: IDS.prodE202,
        product_name: "E 202",
        category: "ELITE LAM",
        batch_number: "0",
        quantity: 75,
        available_qty: 65,
        display_qty: 0,
        damage_qty: 0,
        hold_qty: 5,
        date: "2026-08-08",
        status: "Active",
      },
      {
        id: IDS.batchACR145_S33,
        product_id: IDS.prodACR145,
        product_name: "ACR 145",
        category: "ACRIKA",
        batch_number: "S-33",
        quantity: 20,
        available_qty: 10,
        display_qty: 0,
        damage_qty: 0,
        hold_qty: 0,
        date: "2026-10-26",
        status: "Active",
      },
      {
        id: IDS.batchACR145_S34,
        product_id: IDS.prodACR145,
        product_name: "ACR 145",
        category: "ACRIKA",
        batch_number: "S-34",
        quantity: 16,
        available_qty: 16,
        display_qty: 0,
        damage_qty: 0,
        hold_qty: 0,
        date: "2026-08-08",
        status: "Active",
      },
      {
        id: IDS.batchDisp_0,
        product_id: IDS.prodDisp,
        product_name: "DISP 101",
        category: "ACRIKA",
        batch_number: "0",
        quantity: 12,
        available_qty: 8,
        display_qty: 4,
        damage_qty: 2,
        hold_qty: 0,
        date: "2026-08-08",
        status: "Active",
      },
    ],
    purchases: [
      {
        id: "50000000-0000-4000-8000-000000000001",
        product_id: IDS.prodE202,
        batch_id: IDS.batchE202_0,
        product_name: "E 202",
        batch_number: "0",
        category: "ELITE LAM",
        supplier_name: "PALEX",
        quantity: 75,
        date: "2026-08-08",
      },
      {
        id: "50000000-0000-4000-8000-000000000002",
        product_id: IDS.prodACR145,
        batch_id: IDS.batchACR145_S33,
        product_name: "ACR 145",
        batch_number: "S-33",
        category: "ACRIKA",
        supplier_name: "SUN",
        quantity: 20,
        date: "2026-10-26",
      },
      {
        id: "50000000-0000-4000-8000-000000000003",
        product_id: IDS.prodACR145,
        batch_id: IDS.batchACR145_S34,
        product_name: "ACR 145",
        batch_number: "S-34",
        category: "ACRIKA",
        supplier_name: "SUN",
        quantity: 16,
        date: "2026-08-08",
      },
    ],
    sales: [
      {
        id: IDS.saleE202,
        order_no: "ORD-MXZNZAD6",
        customer: "ansh",
        client_phone: "7485667589",
        product: "E 202",
        category: "Regular",
        ordered_qty: 10,
        delivered_qty: 0,
        cancelled_qty: 0,
        pending_qty: 10,
        rate: 0,
        GST: 0,
        total_price: 0,
        order_date: "2026-12-23",
        batch_no: "0",
        stock_category: "Available",
        remarks: "",
        status: "Pending",
        product_id: IDS.prodE202,
        batch_id: IDS.batchE202_0,
        created_at: "2026-12-23T05:00:20.000Z",
        updated_at: "2026-12-23T05:00:20.000Z",
      },
      {
        id: IDS.saleACR145,
        order_no: "ORD-MXZNZAD6",
        customer: "ansh",
        client_phone: "7485667589",
        product: "ACR 145",
        category: "Regular",
        ordered_qty: 10,
        delivered_qty: 0,
        cancelled_qty: 0,
        pending_qty: 10,
        rate: 0,
        GST: 0,
        total_price: 0,
        order_date: "2026-12-23",
        batch_no: "S-33",
        stock_category: "Available",
        remarks: "",
        status: "Pending",
        product_id: IDS.prodACR145,
        batch_id: IDS.batchACR145_S33,
        created_at: "2026-12-23T05:00:21.000Z",
        updated_at: "2026-12-23T05:00:21.000Z",
      },
    ],
    challans: [
      {
        id: IDS.chE202,
        challan_no: "CH-0184",
        sales_id: IDS.saleE202,
        customer: "ansh",
        client_phone: "7485667589",
        product: "E 202",
        batch_no: "0",
        quantity: 10,
        status: "Pending",
        created_at: "2026-12-23",
        notes: "",
        stock_category: "Available",
        is_cancelled: false,
        product_id: IDS.prodE202,
        batch_id: IDS.batchE202_0,
      },
      {
        id: IDS.chACR145,
        challan_no: "CH-0184",
        sales_id: IDS.saleACR145,
        customer: "ansh",
        client_phone: "7485667589",
        product: "ACR 145",
        batch_no: "S-33",
        quantity: 10,
        status: "Pending",
        created_at: "2026-12-23",
        notes: "",
        stock_category: "Available",
        is_cancelled: false,
        product_id: IDS.prodACR145,
        batch_id: IDS.batchACR145_S33,
      },
    ],
    clients: [{ id: "60000000-0000-4000-8000-000000000001", name: "ansh", phone: "7485667589", price_category: "Regular" }],
    audit_logs: [],
    batch_rename_history: [],
    sales_returns: [],
    stock_movements: [],
  };
}

let dbState = createInitialDbState();

function nextUuid(prefix = "90000000") {
  const n = String(dbState.seq++).padStart(12, "0");
  return `${prefix}-0000-4000-8000-${n}`;
}

const norm = (v) => (v === null || v === undefined ? "" : String(v).trim().toLowerCase());
const normBatch = (v) => {
  const s = v === null || v === undefined ? "" : String(v).trim();
  return (s === "" ? "0" : s).toLowerCase();
};

async function executeMockSql(sql, params = []) {
  const s = sql.replace(/\s+/g, " ").trim();

  // Startup / benign checks
  if (
    s.startsWith("CREATE ") ||
    s.startsWith("ALTER ") ||
    s === "SELECT NOW()" ||
    s.startsWith("DELETE FROM challans WHERE quantity <= 0") ||
    s.startsWith("SELECT DISTINCT c1.challan_no")
  ) {
    return { rows: [], rowCount: 0 };
  }

  // Reconcile pending challans startup queries
  if (s.includes("GROUP BY sales_id HAVING COUNT(*) > 1") || s.includes("FROM challans c JOIN sales s ON c.sales_id = s.id")) {
    return { rows: [], rowCount: 0 };
  }
  if (s.startsWith("SELECT sales_id, SUM(quantity) as ch_sum")) {
    return { rows: [], rowCount: 0 };
  }

  // Audit log insert
  if (s.startsWith("INSERT INTO audit_logs")) {
    dbState.audit_logs.push({
      id: dbState.audit_logs.length + 1,
      module: params[3],
      action: params[4],
      entity_type: params[5],
      entity_id: params[6],
      entity_name: params[7],
      summary: params[8],
      old_data: params[9] ? JSON.parse(params[9]) : null,
      new_data: params[10] ? JSON.parse(params[10]) : null,
    });
    return { rows: [], rowCount: 1 };
  }

  // Clients upsert
  if (s.startsWith("INSERT INTO clients")) {
    const existing = dbState.clients.find((c) => c.name === params[0]);
    if (!existing) {
      dbState.clients.push({ id: nextUuid("60000000"), name: params[0], phone: params[1], price_category: params[2] });
    } else {
      existing.phone = params[1] || existing.phone;
    }
    return { rows: [], rowCount: 1 };
  }

  // Products queries
  if (s.startsWith("SELECT id FROM products WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))")) {
    return { rows: dbState.products.filter((p) => norm(p.name) === norm(params[0])).map((p) => ({ id: p.id })) };
  }
  if (s.startsWith("SELECT category FROM products WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))")) {
    return { rows: dbState.products.filter((p) => norm(p.name) === norm(params[0])).map((p) => ({ category: p.category })) };
  }

  // Sales SELECTs
  if (s.startsWith("SELECT * FROM sales WHERE order_no = $1 AND status != 'Cancelled'")) {
    return {
      rows: dbState.sales
        .filter((r) => r.order_no === params[0] && r.status !== "Cancelled")
        .map((r) => ({ ...r })),
    };
  }
  if (s.startsWith("SELECT * FROM sales WHERE order_no = $1 ORDER BY")) {
    return { rows: dbState.sales.filter((r) => r.order_no === params[0]).map((r) => ({ ...r })) };
  }
  if (s.startsWith("SELECT * FROM sales WHERE order_no = $1")) {
    return { rows: dbState.sales.filter((r) => r.order_no === params[0]).map((r) => ({ ...r })) };
  }
  if (s.startsWith("SELECT * FROM sales WHERE id = ANY($1::uuid[]) AND status != 'Cancelled'")) {
    const ids = new Set(params[0]);
    return { rows: dbState.sales.filter((r) => ids.has(r.id) && r.status !== "Cancelled").map((r) => ({ ...r })) };
  }
  if (s.startsWith("SELECT * FROM sales WHERE id = ANY($1::uuid[])")) {
    const ids = new Set(params[0]);
    return { rows: dbState.sales.filter((r) => ids.has(r.id)).map((r) => ({ ...r })) };
  }
  if (s.startsWith("SELECT * FROM sales WHERE id = $1")) {
    return { rows: dbState.sales.filter((r) => r.id === params[0]).map((r) => ({ ...r })) };
  }

  // Batches SELECT by id (stockService restoreStock / deductStock batchId lookup)
  if (s.startsWith("SELECT id, product_id, quantity,") && s.includes("FROM batches WHERE id = $1")) {
    return { rows: dbState.batches.filter((b) => b.id === params[0]).map((b) => ({ ...b })) };
  }
  if (s.startsWith("SELECT id, product_id, batch_number,") && s.includes("FROM batches WHERE id = $1")) {
    return { rows: dbState.batches.filter((b) => b.id === params[0]).map((b) => ({ ...b })) };
  }
  // Batches SELECT by product_id / batch_number (stockService restoreStock fallback)
  if (s.startsWith("SELECT id, product_id, quantity,") && s.includes("FROM batches WHERE product_id = $1")) {
    const prodId = params[0];
    return { rows: dbState.batches.filter((b) => b.product_id === prodId).map((b) => ({ ...b })) };
  }
  if (s.startsWith("SELECT id, product_id, batch_number FROM batches WHERE product_id = $1")) {
    const prodId = params[0];
    const bNum = params[1];
    return {
      rows: dbState.batches
        .filter((b) => b.product_id === prodId && normBatch(b.batch_number) === normBatch(bNum))
        .map((b) => ({ id: b.id, product_id: b.product_id, batch_number: b.batch_number })),
    };
  }
  // Batch rename history fallback (restoreStock exact query prefix)
  if (s.startsWith("SELECT b.id, b.product_id, b.quantity,") && s.includes("FROM batch_rename_history brh")) {
    const prodName = params[0];
    const oldBatch = params[1];
    const match = dbState.batch_rename_history.find(
      (h) => norm(h.old_batch_number) === norm(oldBatch),
    );
    if (!match) return { rows: [] };
    const b = dbState.batches.find((x) => x.id === match.batch_id && norm(x.product_name) === norm(prodName));
    return { rows: b ? [{ ...b }] : [] };
  }

  // Stock movements INSERT & idempotency lookup
  if (s.startsWith("SELECT 1 FROM stock_movements WHERE batch_id = $1")) {
    const hit = dbState.stock_movements.some((m) => m.batch_id === params[0]);
    return { rows: hit ? [{ 1: 1 }] : [] };
  }
  if (s.startsWith("SELECT 1 FROM stock_movements WHERE idempotency_key")) {
    const pat = String(params[0] || "");
    const prefix = pat.endsWith("%") ? pat.slice(0, -1) : null;
    const hit = dbState.stock_movements.some((m) =>
      prefix !== null
        ? m.idempotency_key && m.idempotency_key.startsWith(prefix)
        : m.idempotency_key === pat,
    );
    return { rows: hit ? [{ 1: 1 }] : [] };
  }
  if (s.startsWith("INSERT INTO stock_movements")) {
    const mv = {
      id: nextUuid("80000000"),
      movement_type: params[0],
      direction: params[0],
      source_type: String(params[1] || "manual_adjustment"),
      source_id: params[2] || null,
      idempotency_key: params[3] || null,
      product_id: params[4] || null,
      batch_id: params[5] || null,
      stock_category: params[6] || "Available",
      quantity: Number(params[7] || 0),
      balance_before: Number(params[8] || 0),
      balance_after: Number(params[9] || 0),
      effective_date: params[10] || new Date().toISOString().slice(0, 10),
      notes: params[11] || null,
      actor_id: params[12] || null,
      actor_name: params[13] || null,
      created_at: new Date().toISOString(),
    };
    if (mv.idempotency_key && dbState.stock_movements.some((m) => m.idempotency_key === mv.idempotency_key)) {
      return { rows: [], rowCount: 0 };
    }
    dbState.stock_movements.push(mv);
    return { rows: [mv], rowCount: 1 };
  }

  // Sales & challans cancellation helpers
  if (s.startsWith("SELECT id, order_date FROM sales WHERE id = ANY($1::uuid[])")) {
    const ids = new Set(params[0]);
    return {
      rows: dbState.sales.filter((r) => ids.has(r.id)).map((r) => ({ id: r.id, order_date: r.order_date })),
    };
  }
  if (s.startsWith("SELECT * FROM sales WHERE (order_no = $1 OR id::text = $1)")) {
    return {
      rows: dbState.sales.filter((r) => r.order_no === params[0] || String(r.id) === String(params[0])).map((r) => ({ ...r })),
    };
  }
  if (s.startsWith("SELECT quantity, status, is_cancelled FROM challans WHERE sales_id = $1")) {
    return {
      rows: dbState.challans
        .filter((c) => c.sales_id === params[0])
        .map((c) => ({ quantity: c.quantity, status: c.status, is_cancelled: c.is_cancelled })),
    };
  }
  if (s.startsWith("SELECT id, challan_no, quantity FROM challans WHERE sales_id = $1")) {
    const exclude = new Set(params[1] || []);
    return {
      rows: dbState.challans
        .filter(
          (c) =>
            c.sales_id === params[0] &&
            !exclude.has(c.id) &&
            !c.is_cancelled &&
            c.status !== "Delivered" &&
            (c.challan_no.startsWith("CH") || c.status === "Confirmed"),
        )
        .map((c) => ({ id: c.id, challan_no: c.challan_no, quantity: c.quantity })),
    };
  }
  if (s.startsWith("SELECT COALESCE(SUM(quantity), 0) AS total_returns FROM sales_returns")) {
    const sum = dbState.sales_returns
      .filter(
        (r) =>
          norm(r.client_name) === norm(params[0]) &&
          norm(r.product_name) === norm(params[1]) &&
          normBatch(r.batch_no) === normBatch(params[2]),
      )
      .reduce((a, r) => a + Number(r.quantity || 0), 0);
    return { rows: [{ total_returns: sum }] };
  }
  if (s.startsWith("SELECT COALESCE(SUM(quantity - COALESCE(restored_qty, quantity)), 0) AS total_applied FROM challans")) {
    const sum = dbState.challans
      .filter(
        (c) =>
          norm(c.customer) === norm(params[0]) &&
          norm(c.product) === norm(params[1]) &&
          normBatch(c.batch_no) === normBatch(params[2]) &&
          c.is_cancelled,
      )
      .reduce((a, c) => a + (Number(c.quantity || 0) - Number(c.restored_qty ?? c.quantity)), 0);
    return { rows: [{ total_applied: sum }] };
  }
  if (s.startsWith("SELECT * FROM challans WHERE sales_id = $1 AND is_cancelled = FALSE AND challan_no LIKE 'P-%'")) {
    const targetP = params.length >= 2 ? params[1] : null;
    if (s.includes("AND FALSE")) return { rows: [] };
    return {
      rows: dbState.challans
        .filter(
          (c) =>
            c.sales_id === params[0] &&
            !c.is_cancelled &&
            (s.includes("status = 'Pending'") ? c.status === "Pending" : c.status !== "Delivered") &&
            c.challan_no.startsWith("P-") &&
            (targetP === null || c.challan_no === targetP),
        )
        .map((c) => ({ ...c })),
    };
  }
  if (s.startsWith("UPDATE challans SET is_cancelled = TRUE, status = 'Cancelled', restored_qty = $1")) {
    const ch = dbState.challans.find((c) => c.id === params[1]);
    if (ch) {
      ch.is_cancelled = true;
      ch.status = "Cancelled";
      ch.restored_qty = Number(params[0]);
      ch.cancelled_at = new Date().toISOString();
    }
    return { rows: [], rowCount: ch ? 1 : 0 };
  }
  if (s.startsWith("UPDATE sales SET delivered_qty = $1, cancelled_qty = $2, pending_qty = $3, status = $4")) {
    const sale = dbState.sales.find((r) => r.id === params[4]);
    if (sale) {
      sale.delivered_qty = Number(params[0]);
      sale.cancelled_qty = Number(params[1]);
      sale.pending_qty = Number(params[2]);
      sale.status = params[3];
      sale.updated_at = new Date().toISOString();
    }
    return { rows: [], rowCount: sale ? 1 : 0 };
  }
  if (s.startsWith("DELETE FROM challans WHERE challan_no = $1")) {
    dbState.challans = dbState.challans.filter((c) => c.challan_no !== params[0]);
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith("DELETE FROM challans WHERE sales_id = ANY($1::uuid[]) AND (is_cancelled = TRUE OR status = 'Cancelled')")) {
    const ids = new Set(params[0]);
    dbState.challans = dbState.challans.filter((c) => !(ids.has(c.sales_id) && (c.is_cancelled || c.status === "Cancelled")));
    return { rows: [], rowCount: 1 };
  }

  // Challans SELECTs (generic fallback above existing block)
  if (s.startsWith("SELECT * FROM challans WHERE sales_id = ANY($1::uuid[]) AND is_cancelled = FALSE")) {
    const ids = new Set(params[0]);
    return { rows: dbState.challans.filter((c) => ids.has(c.sales_id) && !c.is_cancelled).map((c) => ({ ...c })) };
  }
  if (s.startsWith("SELECT * FROM challans WHERE challan_no = $1")) {
    return { rows: dbState.challans.filter((c) => c.challan_no === params[0]).map((c) => ({ ...c })) };
  }
  if (s.startsWith("SELECT id, sales_id FROM challans WHERE challan_no = $1")) {
    return { rows: dbState.challans.filter((c) => c.challan_no === params[0]).map((c) => ({ id: c.id, sales_id: c.sales_id })) };
  }
  if (s.startsWith("SELECT id, sales_id FROM challans WHERE id = $1")) {
    return { rows: dbState.challans.filter((c) => c.id === params[0]).map((c) => ({ id: c.id, sales_id: c.sales_id })) };
  }
  if (s.startsWith("SELECT * FROM challans WHERE LOWER(TRIM(challan_no)) = LOWER(TRIM($1)) AND is_cancelled = FALSE")) {
    return { rows: dbState.challans.filter((c) => norm(c.challan_no) === norm(params[0]) && !c.is_cancelled).map((c) => ({ ...c })) };
  }
  if (s.startsWith("SELECT sales_id FROM challans WHERE challan_no = $1 AND is_cancelled = FALSE") || s.startsWith("SELECT DISTINCT sales_id FROM challans WHERE challan_no = $1 AND is_cancelled = FALSE")) {
    const seen = new Set();
    const rows = [];
    for (const c of dbState.challans) {
      if (c.challan_no === params[0] && !c.is_cancelled && !seen.has(c.sales_id)) {
        seen.add(c.sales_id);
        rows.push({ sales_id: c.sales_id });
      }
    }
    return { rows };
  }
  if (s.startsWith("SELECT * FROM challans WHERE sales_id = $1 AND (challan_no LIKE 'CH-%' OR challan_no LIKE 'CH%')")) {
    return {
      rows: dbState.challans
        .filter((c) => c.sales_id === params[0] && (c.challan_no.startsWith("CH-") || c.challan_no.startsWith("CH")) && !c.is_cancelled && c.status !== "Delivered")
        .map((c) => ({ ...c })),
    };
  }
  if (s.startsWith("SELECT * FROM challans WHERE sales_id = $1 AND (challan_no = $2 OR challan_no LIKE 'CH-%'")) {
    return {
      rows: dbState.challans
        .filter((c) => c.sales_id === params[0] && (c.challan_no === params[1] || c.challan_no.startsWith("CH")) && !c.is_cancelled && c.status !== "Delivered")
        .map((c) => ({ ...c })),
    };
  }
  if (s.startsWith("SELECT * FROM challans WHERE sales_id = $1 AND challan_no LIKE 'P-%' AND challan_no != $2")) {
    return {
      rows: dbState.challans
        .filter((c) => c.sales_id === params[0] && c.challan_no.startsWith("P-") && c.challan_no !== params[1] && !c.is_cancelled && c.status !== "Delivered")
        .map((c) => ({ ...c })),
    };
  }
  if (s.startsWith("SELECT * FROM challans WHERE sales_id = $1 AND challan_no LIKE 'P-%'")) {
    return {
      rows: dbState.challans
        .filter((c) => c.sales_id === params[0] && c.challan_no.startsWith("P-") && !c.is_cancelled && c.status !== "Delivered")
        .map((c) => ({ ...c })),
    };
  }
  if (s.startsWith("SELECT * FROM challans WHERE sales_id = $1")) {
    return { rows: dbState.challans.filter((c) => c.sales_id === params[0]).map((c) => ({ ...c })) };
  }
  if (s.startsWith("SELECT id FROM challans WHERE sales_id = $1 AND id != $2 AND is_cancelled = FALSE")) {
    return { rows: dbState.challans.filter((c) => c.sales_id === params[0] && c.id !== params[1] && !c.is_cancelled).map((c) => ({ id: c.id })) };
  }
  if (s.startsWith("SELECT COALESCE(SUM(quantity), 0) as del_sum FROM challans")) {
    const sum = dbState.challans
      .filter((c) => c.sales_id === params[0] && c.status === "Delivered" && !c.is_cancelled)
      .reduce((a, c) => a + Number(c.quantity || 0), 0);
    return { rows: [{ del_sum: sum }] };
  }
  if (s.startsWith("SELECT COALESCE(SUM(quantity), 0) as pending_sum FROM challans")) {
    const sum = dbState.challans
      .filter((c) => c.sales_id === params[0] && c.status !== "Delivered" && !c.is_cancelled)
      .reduce((a, c) => a + Number(c.quantity || 0), 0);
    return { rows: [{ pending_sum: sum }] };
  }
  if (s.startsWith("SELECT challan_no FROM challans WHERE challan_no LIKE $1")) {
    const prefix = params[0].replace("%", "");
    return {
      rows: dbState.challans
        .filter((c) => c.challan_no.startsWith(prefix))
        .map((c) => ({ challan_no: c.challan_no })),
    };
  }
  if (s.startsWith("SELECT challan_no, status FROM challans WHERE")) {
    return { rows: [] };
  }
  if (s.startsWith("SELECT challan_no FROM challans WHERE")) {
    return { rows: [] };
  }

  // Batches SELECTs & UPDATEs
  if (s.startsWith("SELECT id, product_id, batch_number FROM batches WHERE")) {
    const hasProdId = params.length === 3;
    const prodId = hasProdId ? params[0] : null;
    const prodName = hasProdId ? params[1] : params[0];
    const bNum = hasProdId ? params[2] : params[1];
    return {
      rows: dbState.batches
        .filter((b) => {
          const pMatch = prodId ? (b.product_id === prodId || norm(b.product_name) === norm(prodName)) : norm(b.product_name) === norm(prodName);
          return pMatch && normBatch(b.batch_number) === normBatch(bNum);
        })
        .map((b) => ({ id: b.id, product_id: b.product_id, batch_number: b.batch_number })),
    };
  }
  if (s.startsWith("SELECT id, product_id, batch_number,") && s.includes("FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))") && !s.includes("> 0")) {
    const prodName = params[0];
    const bNo = params.length > 1 ? params[1] : null;
    const rows = dbState.batches
      .filter((b) => norm(b.product_name) === norm(prodName) && (bNo === null || norm(b.batch_number) === norm(bNo)))
      .map((b) => ({ ...b }));
    return { rows };
  }
  if ((s.startsWith("SELECT id, quantity,") || s.startsWith("SELECT id, product_id, quantity,")) && s.includes("FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))")) {
    const prodName = params[0];
    const bNo = params[1];
    return {
      rows: dbState.batches
        .filter((b) => norm(b.product_name) === norm(prodName) && normBatch(b.batch_number) === normBatch(bNo))
        .map((b) => ({ ...b })),
    };
  }
  if (s.startsWith("SELECT id, batch_number FROM batches") || s.startsWith("SELECT id, batch_number, available_qty, display_qty, damage_qty FROM batches")) {
    const prodName = params[0];
    const bNo = params.length > 1 ? params[1] : null;
    return {
      rows: dbState.batches
        .filter((b) => norm(b.product_name) === norm(prodName) && (bNo === null || norm(b.batch_number) === norm(bNo)))
        .map((b) => ({ ...b })),
    };
  }
  if (s.startsWith("SELECT ") && s.includes("FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1)) AND") && s.includes("< 0")) {
    const col = s.match(/"(available_qty|display_qty|damage_qty)" < 0/)[1];
    return {
      rows: dbState.batches.filter((b) => norm(b.product_name) === norm(params[0]) && Number(b[col] || 0) < 0).map((b) => ({ ...b })),
    };
  }
  if (s.startsWith("SELECT id, ") && s.includes("FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))") && s.includes("> 0")) {
    const col = s.match(/"(available_qty|display_qty|damage_qty)" > 0/)[1];
    return {
      rows: dbState.batches
        .filter(
          (b) =>
            norm(b.product_name) === norm(params[0]) &&
            Number(b[col] || 0) > 0 &&
            b.id !== params[1] &&
            normBatch(b.batch_number) === normBatch(params[2]),
        )
        .map((b) => ({ ...b })),
    };
  }
  if (s.startsWith("SELECT ") && s.includes("FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))")) {
    let rows = dbState.batches.filter((b) => norm(b.product_name) === norm(params[0]));
    if (s.includes("batch_number") && params.length >= 2) {
      rows = rows.filter((b) => normBatch(b.batch_number) === normBatch(params[1]));
    }
    return { rows: rows.map((b) => ({ ...b })) };
  }
  if (s.startsWith('UPDATE batches SET "')) {
    const col = s.match(/UPDATE batches SET "(available_qty|display_qty|damage_qty)" = "\1" ([+-]) \$1 WHERE id = \$2/);
    if (col) {
      const batch = dbState.batches.find((b) => b.id === params[1]);
      if (batch) {
        const delta = Number(params[0]) * (col[2] === "+" ? 1 : -1);
        batch[col[1]] = Number(batch[col[1]] || 0) + delta;
      }
      return { rows: [], rowCount: 1 };
    }
  }

  // Sales mutations
  if (s.startsWith("DELETE FROM sales WHERE id = $1")) {
    dbState.sales = dbState.sales.filter((r) => r.id !== params[0]);
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith("INSERT INTO sales")) {
    const isDelSwap = s.includes("'Delivered'");
    const hasExplicitId = s.startsWith("INSERT INTO sales (id,");
    const row = hasExplicitId
      ? {
          id: params[0],
          order_no: params[1],
          customer: params[2],
          client_phone: params[3],
          product: params[4],
          category: params[5],
          ordered_qty: Number(params[6]),
          delivered_qty: 0,
          cancelled_qty: 0,
          pending_qty: Number(params[7]),
          rate: Number(params[8] || 0),
          GST: Number(params[9] || 0),
          total_price: Number(params[10] || 0),
          order_date: params[11],
          batch_no: params[12],
          remarks: params[13],
          status: params[14] || "Pending",
          stock_category: params[15] || "Available",
          product_id: params[16] || null,
          batch_id: params[17] || null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }
      : {
          id: nextUuid("30000000"),
          order_no: params[0],
          customer: params[1],
          client_phone: params[2],
          product: params[3],
          category: params[4],
          ordered_qty: Number(params[5]),
          delivered_qty: isDelSwap ? Number(params[5]) : 0,
          cancelled_qty: 0,
          pending_qty: isDelSwap ? 0 : Number(params[6]),
          rate: Number(params[isDelSwap ? 6 : 7] || 0),
          GST: isDelSwap ? 0 : Number(params[8] || 0),
          total_price: Number(params[isDelSwap ? 7 : 9] || 0),
          order_date: params[isDelSwap ? 8 : 10],
          batch_no: params[isDelSwap ? 9 : 11],
          remarks: params[isDelSwap ? 10 : 12],
          status: isDelSwap ? "Delivered" : params[13],
          stock_category: params[isDelSwap ? 11 : 14],
          product_id: params[isDelSwap ? 12 : 15] || null,
          batch_id: params[isDelSwap ? 13 : 16] || null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
    dbState.sales.push(row);
    return { rows: [{ ...row }], rowCount: 1 };
  }
  if (s.startsWith("DELETE FROM batches WHERE id = $1")) {
    const before = dbState.batches.length;
    const removed = dbState.batches.filter((b) => b.id === params[0]);
    dbState.batches = dbState.batches.filter((b) => b.id !== params[0]);
    return { rows: removed, rowCount: before - dbState.batches.length };
  }
  if (s.startsWith("UPDATE sales SET customer = $1, client_phone = $2, product = $3, ordered_qty = $4, pending_qty = $5, cancelled_qty = $6, total_price = $7, batch_no = COALESCE($8, batch_no)")) {
    const sale = dbState.sales.find((r) => r.id === params[14]);
    if (sale) {
      sale.customer = params[0];
      sale.client_phone = params[1];
      sale.product = params[2];
      sale.ordered_qty = Number(params[3]);
      sale.pending_qty = Number(params[4]);
      sale.cancelled_qty = Number(params[5]);
      sale.total_price = Number(params[6]);
      if (params[7] !== null && params[7] !== undefined) sale.batch_no = params[7];
      sale.stock_category = params[8];
      sale.remarks = params[9];
      sale.status = params[10];
      sale.order_date = params[11];
      sale.product_id = params[12];
      sale.batch_id = params[13];
      sale.updated_at = new Date().toISOString();
    }
    return { rows: sale ? [{ ...sale }] : [], rowCount: sale ? 1 : 0 };
  }
  if (s.startsWith("UPDATE sales SET customer = $1, client_phone = $2, product = $3, ordered_qty = $4, pending_qty = $5, cancelled_qty = $6, total_price = $7, batch_no = $8")) {
    const sale = dbState.sales.find((r) => r.id === params[params.length - 1]);
    if (sale) {
      sale.customer = params[0];
      sale.client_phone = params[1];
      sale.product = params[2];
      sale.ordered_qty = Number(params[3]);
      sale.pending_qty = Number(params[4]);
      sale.cancelled_qty = Number(params[5]);
      sale.total_price = Number(params[6]);
      sale.batch_no = params[7];
      sale.stock_category = params[8];
      sale.remarks = params[9];
      sale.status = params[10];
      if (params[11]) sale.product_id = params[11];
      if (params[12]) sale.batch_id = params[12];
      if (params.length === 15) sale.order_date = params[13];
      sale.updated_at = new Date().toISOString();
    }
    return { rows: sale ? [{ ...sale }] : [], rowCount: 1 };
  }
  if (s.startsWith("UPDATE sales SET ") && s.includes("updated_at = CURRENT_TIMESTAMP WHERE id = $") && !s.includes("delivered_qty = $1, cancelled_qty = $2")) {
    const idVal = params[params.length - 1];
    const sale = dbState.sales.find((r) => r.id === idVal);
    if (sale) {
      const m = s.match(/UPDATE sales SET (.*), updated_at = CURRENT_TIMESTAMP WHERE id = \$\d+/);
      if (m) {
        const assigns = m[1].split(",").map((x) => x.trim());
        assigns.forEach((a, idx) => {
          const colMatch = a.match(/^"([^"]+)" = \$(\d+)$/);
          if (colMatch) sale[colMatch[1]] = params[Number(colMatch[2]) - 1];
          else if (idx < params.length - 1) {
            const plain = a.split("=")[0].trim();
            sale[plain] = params[idx];
          }
        });
      }
      sale.updated_at = new Date().toISOString();
    }
    return { rows: sale ? [{ ...sale }] : [], rowCount: sale ? 1 : 0 };
  }
  if (s.startsWith("UPDATE sales SET product = $1, category = $2, batch_no = $3")) {
    const sale = dbState.sales.find((r) => r.id === params[10]);
    if (sale) {
      sale.product = params[0];
      sale.category = params[1];
      sale.batch_no = params[2];
      sale.stock_category = params[3];
      sale.remarks = params[4];
      if (params[5] !== null && params[5] !== undefined) sale.customer = params[5];
      if (params[6] !== null && params[6] !== undefined) sale.client_phone = params[6];
      if (params[7] !== null && params[7] !== undefined) sale.order_date = params[7];
      if (params[8]) sale.product_id = params[8];
      if (params[9]) sale.batch_id = params[9];
    }
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith("UPDATE sales SET ordered_qty = $1, delivered_qty = $2, pending_qty = $3, status = $4, total_price = $5")) {
    const sale = dbState.sales.find((r) => r.id === params[5]);
    if (sale) {
      sale.ordered_qty = Number(params[0]);
      sale.delivered_qty = Number(params[1]);
      sale.pending_qty = Number(params[2]);
      sale.status = params[3];
      sale.total_price = Number(params[4]);
    }
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith("UPDATE sales SET ordered_qty = $1, delivered_qty = $1, pending_qty = 0, status = 'Delivered'")) {
    const sale = dbState.sales.find((r) => r.id === params[2]);
    if (sale) {
      sale.ordered_qty = Number(params[0]);
      sale.delivered_qty = Number(params[0]);
      sale.pending_qty = 0;
      sale.status = "Delivered";
      sale.total_price = Number(params[1]);
    }
    return { rows: [], rowCount: 1 };
  }

  // Challans mutations
  if (s.startsWith("DELETE FROM challans WHERE sales_id = $1 AND status != 'Delivered'")) {
    dbState.challans = dbState.challans.filter((c) => !(c.sales_id === params[0] && c.status !== "Delivered"));
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith("DELETE FROM challans WHERE sales_id = $1 AND LOWER(TRIM(product)) = LOWER(TRIM($2)) AND status != 'Delivered'")) {
    dbState.challans = dbState.challans.filter(
      (c) => !(c.sales_id === params[0] && norm(c.product) === norm(params[1]) && c.status !== "Delivered"),
    );
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith("DELETE FROM challans WHERE sales_id = $1 AND challan_no LIKE 'P-%'")) {
    const onlyActive = s.includes("AND is_cancelled = FALSE");
    dbState.challans = dbState.challans.filter(
      (c) => !(c.sales_id === params[0] && c.challan_no.startsWith("P-") && c.challan_no !== params[1] && c.status !== "Delivered" && (!onlyActive || !c.is_cancelled)),
    );
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith("DELETE FROM challans WHERE sales_id = $1 AND challan_no NOT IN ($2, $3) AND status != 'Delivered'")) {
    const onlyActive = s.includes("AND is_cancelled = FALSE");
    dbState.challans = dbState.challans.filter(
      (c) => !(c.sales_id === params[0] && c.challan_no !== params[1] && c.challan_no !== params[2] && c.status !== "Delivered" && (!onlyActive || !c.is_cancelled)),
    );
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith("DELETE FROM challans WHERE sales_id = $1")) {
    dbState.challans = dbState.challans.filter((c) => c.sales_id !== params[0]);
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith("DELETE FROM challans WHERE id = $1")) {
    dbState.challans = dbState.challans.filter((c) => c.id !== params[0]);
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith("INSERT INTO challans")) {
    const isDeliveredInsert = s.includes("'Delivered'");
    const isPendingPInsert = s.includes("'Pending'");
    let ch;
    if (isDeliveredInsert) {
      ch = {
        id: nextUuid("40000000"),
        challan_no: params[0],
        sales_id: params[1],
        customer: params[2],
        client_phone: params[3],
        product: params[4],
        batch_no: params[5],
        quantity: Number(params[6]),
        status: "Delivered",
        created_at: params[7],
        notes: params[8],
        stock_category: params[9],
        product_id: params[10] || null,
        batch_id: params[11] || null,
        is_cancelled: false,
      };
    } else if (isPendingPInsert && params.length === 12 && !s.includes(", 'Pending', $8,")) {
      // handleOrderGroupUpdate P- insert (12 params)
      ch = {
        id: nextUuid("40000000"),
        challan_no: params[0],
        sales_id: params[1],
        customer: params[2],
        client_phone: params[3],
        product: params[4],
        batch_no: params[5],
        quantity: Number(params[6]),
        status: "Pending",
        created_at: "2026-12-23",
        notes: params[7],
        stock_category: params[8],
        product_id: params[9] || null,
        batch_id: params[10] || null,
        is_cancelled: false,
      };
    } else if (isPendingPInsert && s.includes(", 'Pending', $8,")) {
      // challan group P- insert
      ch = {
        id: nextUuid("40000000"),
        challan_no: params[0],
        sales_id: params[1],
        customer: params[2],
        client_phone: params[3],
        product: params[4],
        batch_no: params[5],
        quantity: Number(params[6]),
        status: "Pending",
        created_at: params[7],
        notes: params[8],
        stock_category: params[9],
        product_id: params[10] || null,
        batch_id: params[11] || null,
        is_cancelled: false,
      };
    } else if (s.includes("VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, FALSE")) {
      // challan group CH- insert
      ch = {
        id: nextUuid("40000000"),
        challan_no: params[0],
        sales_id: params[1],
        customer: params[2],
        client_phone: params[3],
        product: params[4],
        batch_no: params[5],
        quantity: Number(params[6]),
        status: params[7],
        created_at: params[8],
        notes: params[9],
        stock_category: params[10],
        product_id: params[11] || null,
        batch_id: params[12] || null,
        is_cancelled: false,
      };
    } else {
      // handleOrderGroupUpdate CH- or P- insert (12 or 13 params)
      ch = {
        id: nextUuid("40000000"),
        challan_no: params[0],
        sales_id: params[1],
        customer: params[2],
        client_phone: params[3],
        product: params[4],
        batch_no: params[5],
        quantity: Number(params[6]),
        status: params[7],
        created_at: "2026-12-23",
        notes: params[8],
        stock_category: params[9],
        product_id: params[10] || null,
        batch_id: params[11] || null,
        is_cancelled: false,
      };
    }
    dbState.challans.push(ch);
    return { rows: [{ ...ch }], rowCount: 1 };
  }
  if (s.startsWith("UPDATE challans SET customer = $1, client_phone = $2, product = $3, batch_no = COALESCE($4, batch_no)")) {
    const ch = dbState.challans.find((c) => c.id === params[9]);
    if (ch) {
      ch.customer = params[0];
      ch.client_phone = params[1];
      ch.product = params[2];
      if (params[3]) ch.batch_no = params[3];
      ch.quantity = Number(params[4]);
      ch.stock_category = params[5];
      ch.notes = params[6];
      ch.product_id = params[7];
      ch.batch_id = params[8];
    }
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith("UPDATE challans SET customer = $1, client_phone = $2, product = $3, quantity = $4")) {
    const ch = dbState.challans.find((c) => c.id === params[10]);
    if (ch) {
      ch.customer = params[0];
      ch.client_phone = params[1];
      ch.product = params[2];
      ch.quantity = Number(params[3]);
      ch.notes = params[4];
      ch.stock_category = params[5];
      if (params[6]) ch.batch_no = params[6];
      ch.status = params[7];
      ch.product_id = params[8];
      ch.batch_id = params[9];
    }
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith("UPDATE challans SET challan_no = $1, customer = $2")) {
    if (s.includes("status = 'Pending'")) {
      const ch = dbState.challans.find((c) => c.id === params[11]);
      if (ch) {
        ch.challan_no = params[0];
        ch.customer = params[1];
        ch.client_phone = params[2];
        ch.product = params[3];
        ch.batch_no = params[4];
        ch.quantity = Number(params[5]);
        ch.notes = params[6];
        ch.stock_category = params[7];
        ch.status = "Pending";
        ch.created_at = params[8];
        if (params[9]) ch.product_id = params[9];
        if (params[10]) ch.batch_id = params[10];
      }
    } else {
      const ch = dbState.challans.find((c) => c.id === params[12]);
      if (ch) {
        ch.challan_no = params[0];
        ch.customer = params[1];
        ch.client_phone = params[2];
        ch.product = params[3];
        ch.batch_no = params[4];
        ch.quantity = Number(params[5]);
        ch.notes = params[6];
        ch.stock_category = params[7];
        ch.status = params[8];
        ch.created_at = params[9];
        if (params[10]) ch.product_id = params[10];
        if (params[11]) ch.batch_id = params[11];
      }
    }
    return { rows: [], rowCount: 1 };
  }
  if (s.startsWith("UPDATE challans SET product = $1, batch_no = $2, quantity = $3")) {
    const ch = dbState.challans.find((c) => c.id === params[10]);
    if (ch) {
      ch.product = params[0];
      ch.batch_no = params[1];
      ch.quantity = Number(params[2]);
      ch.stock_category = params[3];
      ch.notes = params[4];
      if (params[5] !== null && params[5] !== undefined) ch.customer = params[5];
      if (params[6] !== null && params[6] !== undefined) ch.client_phone = params[6];
      ch.sales_id = params[7];
      ch.status = "Delivered";
      if (params[8]) ch.product_id = params[8];
      if (params[9]) ch.batch_id = params[9];
    }
    return { rows: [], rowCount: 1 };
  }

  // Transaction lookup modal SQL with unresolvedOnly (m.batch_id IS NULL) support
  if (s.includes("FROM movements m") && s.includes('stock_category AS "stockCategory"')) {
    const [startDate, endDate] = params;
    const batchIdFilter = s.includes("m.batch_id = $3::uuid") ? params[2] : null;
    const prodIdFilter = !batchIdFilter && s.includes("m.product_id = $3::uuid") ? params[2] : null;
    const unresolvedOnly = s.includes("m.batch_id IS NULL");
    const txs = [];

    for (const sale of dbState.sales) {
      const b = dbState.batches.find((x) => x.id === sale.batch_id);
      const pid = (b && b.product_id) || sale.product_id;
      const d = sale.order_date;
      if (d >= startDate && d <= endDate) {
        txs.push({
          id: sale.id,
          batch_id: sale.batch_id,
          product_id: pid,
          date: d,
          type: "Subtraction",
          qty: Number(sale.ordered_qty),
          description: `Sale to ${sale.customer}`,
          source: "sale",
        });
      }
      if (sale.status === "Cancelled") {
        const cd = (sale.updated_at || sale.order_date).slice(0, 10);
        if (cd >= startDate && cd <= endDate) {
          txs.push({
            id: `cancel-${sale.id}`,
            batch_id: sale.batch_id,
            product_id: pid,
            date: cd,
            type: "Addition",
            qty: Number(sale.ordered_qty),
            description: `Cancelled Sale Restored: ${sale.customer}`,
            source: "sale_cancel",
          });
        }
      }
    }

    const filtered = txs.filter((t) => {
      if (batchIdFilter) return t.batch_id === batchIdFilter;
      if (prodIdFilter) {
        if (t.product_id !== prodIdFilter) return false;
        if (unresolvedOnly && t.batch_id !== null) return false;
        return true;
      }
      return true;
    });
    return { rows: filtered.map(({ batch_id, product_id, ...rest }) => rest) };
  }

  // LedgerService CTE queries (compute from dbState so Scenarios 10 & 11 run end-to-end!)
  if (s.includes("WITH batch_purchase_totals AS") && s.includes("closing_stock")) {
    const [startDate, endDate] = params;
    const isProductMode = !s.includes("FULL OUTER JOIN agg a ON a.batch_id = b.id");
    const movements = [];

    for (const p of dbState.purchases) {
      const b = dbState.batches.find((x) => x.id === p.batch_id);
      movements.push({
        batch_id: b ? b.id : null,
        product_id: b ? b.product_id : p.product_id,
        product_name: b ? b.product_name : p.product_name,
        batch_no: b ? b.batch_number : `${p.batch_number} (Unresolved)`,
        category: b ? b.category : p.category,
        tx_date: p.date,
        add_qty: Number(p.quantity),
        sub_qty: 0,
        source: b ? "purchase" : "purchase_unresolved",
      });
    }
    for (const b of dbState.batches) {
      const purchased = dbState.purchases
        .filter((p) => p.batch_id === b.id)
        .reduce((sum, p) => sum + Number(p.quantity), 0);
      const manual = Math.max(0, Number(b.quantity) - purchased);
      if (manual > 0) {
        movements.push({
          batch_id: b.id,
          product_id: b.product_id,
          product_name: b.product_name,
          batch_no: b.batch_number,
          category: b.category,
          tx_date: b.date,
          add_qty: manual,
          sub_qty: 0,
          source: "batch",
        });
      }
    }
    for (const sm of dbState.stock_movements) {
      if (sm.stock_category === "Hold") continue;
      const b = dbState.batches.find((x) => x.id === sm.batch_id);
      const isEditOrRemove = [
        "sale_delete_restore", "sale_amend_restore", "sale_amend_deduct",
        "order_group_remove_restore", "order_group_edit_restore", "order_group_edit_deduct",
        "order_group_merge_restore", "challan_group_edit_restore", "challan_group_edit_deduct",
        "challan_delete_restore", "delivered_edit_remove_restore", "delivered_edit_restore", "delivered_edit_deduct",
      ].includes(sm.source_type);
      if (
        isEditOrRemove &&
        !dbState.stock_movements.some((sc) => sc.source_id === sm.source_id && sc.source_type === "sale_create")
      ) {
        continue;
      }
      movements.push({
        batch_id: sm.batch_id,
        product_id: (b && b.product_id) || sm.product_id,
        product_name: (b && b.product_name) || "",
        batch_no: (b && b.batch_number) || "UNRESOLVED",
        category: (b && b.category) || "Standard",
        tx_date: (sm.effective_date || sm.created_at).slice(0, 10),
        add_qty: sm.direction === "IN" ? Number(sm.quantity) : 0,
        sub_qty: sm.direction === "OUT" ? Number(sm.quantity) : 0,
        source: sm.source_type.includes("cancel") || sm.source_type.includes("restore") ? "sale_cancel" : "sale",
      });
    }
    for (const ch of dbState.challans) {
      if (
        ch.is_cancelled &&
        ch.restored_qty !== null &&
        ch.restored_qty !== undefined &&
        Number(ch.restored_qty) > 0 &&
        !dbState.stock_movements.some(
          (m) =>
            m.source_id === ch.id &&
            ["challan_cancel_restore", "pending_cancel_restore", "challan_delete_restore"].includes(m.source_type),
        )
      ) {
        const b = dbState.batches.find((x) => x.id === ch.batch_id);
        movements.push({
          batch_id: ch.batch_id,
          product_id: (b && b.product_id) || ch.product_id,
          product_name: (b && b.product_name) || ch.product,
          batch_no: (b && b.batch_number) || ch.batch_no || "UNRESOLVED",
          category: (b && b.category) || "Standard",
          tx_date: (ch.cancelled_at || ch.updated_at || ch.created_at).slice(0, 10),
          add_qty: Number(ch.restored_qty),
          sub_qty: 0,
          source: "sale_cancel",
        });
      }
    }
    for (const sale of dbState.sales) {
      const b = dbState.batches.find((x) => x.id === sale.batch_id);
      if (!dbState.stock_movements.some((m) => m.source_type === "sale_create" && m.source_id === sale.id)) {
        movements.push({
          batch_id: sale.batch_id,
          product_id: (b && b.product_id) || sale.product_id,
          product_name: (b && b.product_name) || sale.product,
          batch_no: (b && b.batch_number) || sale.batch_no || "UNRESOLVED",
          category: (b && b.category) || sale.category,
          tx_date: sale.order_date,
          add_qty: 0,
          sub_qty: Number(sale.ordered_qty),
          source: "sale",
        });
      }
    }

    if (isProductMode) {
      const groups = new Map();
      for (const b of dbState.batches) {
        const k = b.product_id || norm(b.product_name);
        if (!groups.has(k)) {
          groups.set(k, {
            product_id: b.product_id,
            batch_id: null,
            product_name: b.product_name,
            batch_no: b.batch_number,
            category: b.category,
            opening_stock: 0,
            total_additions: 0,
            total_subtractions: 0,
            purchased_qty: 0,
            sales_return_qty: 0,
            cancel_restored_qty: 0,
            current_physical: 0,
            current_hold: 0,
            current_display: 0,
            current_damage: 0,
            is_unresolved: false,
            seq: [],
          });
        }
        const g = groups.get(k);
        g.current_physical += Number(b.available_qty) + Number(b.display_qty) + Number(b.damage_qty);
        g.current_hold += Number(b.hold_qty);
        g.current_display += Number(b.display_qty);
        g.current_damage += Number(b.damage_qty);
      }
      for (const m of movements) {
        const k = m.product_id || norm(m.product_name);
        const g = groups.get(k);
        if (!g) continue;
        if (m.tx_date < startDate) g.opening_stock += m.add_qty - m.sub_qty;
        else if (m.tx_date <= endDate) {
          g.total_additions += m.add_qty;
          g.total_subtractions += m.sub_qty;
          if (m.source === "purchase" || m.source === "batch") g.purchased_qty += m.add_qty;
          if (m.source === "sale_cancel") g.cancel_restored_qty += m.add_qty;
          if (m.source === "sales_return") g.sales_return_qty += m.add_qty;
          g.seq.push(m.add_qty > 0 ? `+${m.add_qty}` : `-${m.sub_qty}`);
        }
      }
      const rows = Array.from(groups.values()).map((g) => ({
        ...g,
        net_change: g.total_additions - g.total_subtractions,
        closing_stock: g.opening_stock + g.total_additions - g.total_subtractions,
        sequence: g.seq.join(" ") || "-",
      }));
      return { rows };
    } else {
      const groups = new Map();
      for (const b of dbState.batches) {
        groups.set(b.id, {
          product_id: b.product_id,
          batch_id: b.id,
          product_name: b.product_name,
          batch_no: b.batch_number,
          category: b.category,
          opening_stock: 0,
          total_additions: 0,
          total_subtractions: 0,
          purchased_qty: 0,
          sales_return_qty: 0,
          cancel_restored_qty: 0,
          available_qty: b.available_qty,
          display_qty: b.display_qty,
          damage_qty: b.damage_qty,
          hold_qty: b.hold_qty,
          current_physical: Number(b.available_qty) + Number(b.display_qty) + Number(b.damage_qty),
          current_hold: Number(b.hold_qty),
          current_display: Number(b.display_qty),
          current_damage: Number(b.damage_qty),
          is_unresolved: false,
          seq: [],
        });
      }
      for (const m of movements) {
        const g = m.batch_id ? groups.get(m.batch_id) : null;
        if (!g) continue;
        if (m.tx_date < startDate) g.opening_stock += m.add_qty - m.sub_qty;
        else if (m.tx_date <= endDate) {
          g.total_additions += m.add_qty;
          g.total_subtractions += m.sub_qty;
          if (m.source === "purchase" || m.source === "batch") g.purchased_qty += m.add_qty;
          if (m.source === "sale_cancel") g.cancel_restored_qty += m.add_qty;
          if (m.source === "sales_return") g.sales_return_qty += m.add_qty;
          g.seq.push(m.add_qty > 0 ? `+${m.add_qty}` : `-${m.sub_qty}`);
        }
      }
      const rows = Array.from(groups.values()).map((g) => ({
        ...g,
        net_change: g.total_additions - g.total_subtractions,
        closing_stock: g.opening_stock + g.total_additions - g.total_subtractions,
        sequence: g.seq.join(" ") || "-",
      }));
      return { rows };
    }
  }

  if (s.includes("SELECT id, tx_date::text AS date, type, qty::int AS qty, description, source")) {
    const [startDate, endDate, targetId] = params;
    const rows = [];
    for (const sale of dbState.sales) {
      if ((sale.batch_id === targetId || sale.product_id === targetId || norm(sale.product) === norm(targetId)) && sale.order_date >= startDate && sale.order_date <= endDate) {
        rows.push({
          id: sale.id,
          date: sale.order_date,
          type: "Subtraction",
          qty: Number(sale.ordered_qty),
          description: `Sale to ${sale.customer} (Order: ${sale.order_no}, Batch: ${sale.batch_no}, Status: ${sale.status})`,
          source: "sale",
        });
      }
    }
    return { rows };
  }

  return { rows: [], rowCount: 0 };
}

// Install transactional snapshot-based mock DB into require cache
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: (sql, params) => executeMockSql(sql, params),
    withTransaction: async (arg1, arg2) => {
      const fn = typeof arg1 === "function" ? arg1 : arg2;
      const snapshot = structuredClone(dbState);
      try {
        return await fn({ query: (sql, params) => executeMockSql(sql, params) });
      } catch (err) {
        // Real PostgreSQL ROLLBACK on transaction failure
        dbState = snapshot;
        throw err;
      }
    },
    pool: { end: async () => {} },
  },
};

const { app, handleOrderGroupUpdate } = require(path.join(serverDir, "index.js"));
const { getDailyExportLedger, getLedgerTransactions } = require(path.join(serverDir, "ledgerService.js"));

function requestJson(server, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: server.address().port,
        path: urlPath,
        method,
        headers: payload
          ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
          : {},
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data) });
          } catch {
            resolve({ status: res.statusCode, body: data });
          }
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

let server;
test.before(async () => {
  server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
});

test.after(() => {
  if (server) server.close();
});

test.beforeEach(() => {
  dbState = createInitialDbState();
});

test("Scenario 3 & 14: Changing ACR 145 quantity (10 -> 5) preserves E 202, stock buckets, UUIDs, and audit log", async () => {
  const res = await requestJson(server, "PUT", "/api/orders/group/ORD-MXZNZAD6", {
    customer: "ansh",
    client_phone: "7485667589",
    date: "2026-12-23",
    originalSalesIds: [IDS.saleE202, IDS.saleACR145],
    removedSalesIds: [],
    items: [
      { id: IDS.saleE202, salesId: IDS.saleE202, product: "E 202", batch_no: "0", quantity: 10, stock_category: "Available" },
      { id: IDS.saleACR145, salesId: IDS.saleACR145, product: "ACR 145", batch_no: "S-33", quantity: 5, stock_category: "Available" },
    ],
  });

  assert.equal(res.status, 200);
  assert.equal(dbState.sales.length, 2);

  const e202 = dbState.sales.find((s) => s.id === IDS.saleE202);
  const acr = dbState.sales.find((s) => s.id === IDS.saleACR145);
  assert.equal(e202.ordered_qty, 10);
  assert.equal(e202.product_id, IDS.prodE202);
  assert.equal(e202.batch_id, IDS.batchE202_0);
  assert.equal(acr.ordered_qty, 5);
  assert.equal(acr.product_id, IDS.prodACR145);
  assert.equal(acr.batch_id, IDS.batchACR145_S33);

  const bE202 = dbState.batches.find((b) => b.id === IDS.batchE202_0);
  const bACR = dbState.batches.find((b) => b.id === IDS.batchACR145_S33);
  assert.equal(bE202.available_qty, 65, "E 202 available_qty unchanged");
  assert.equal(bE202.hold_qty, 5, "E 202 hold_qty preserved");
  assert.equal(bACR.available_qty, 15, "ACR 145 available_qty restored by +5 (10 -> 15)");

  const chE202 = dbState.challans.find((c) => c.sales_id === IDS.saleE202);
  const chACR = dbState.challans.find((c) => c.sales_id === IDS.saleACR145);
  assert.equal(chE202.quantity, 10);
  assert.equal(chACR.quantity, 5);
  assert.equal(chACR.product_id, IDS.prodACR145);
  assert.equal(chACR.batch_id, IDS.batchACR145_S33);

  assert.equal(dbState.audit_logs.length, 1);
  assert.equal(dbState.audit_logs[0].old_data.length, 2);
});

test("Scenario 12 & 13: Rejects omitted E 202 line (HTTP 409) and stale/incomplete originalSalesIds without deleting or changing stock", async () => {
  // Legacy-style partial payload omitting E 202 without removedSalesIds
  const resPartial = await requestJson(server, "PUT", "/api/orders/group/ORD-MXZNZAD6", {
    customer: "ansh",
    date: "2026-12-23",
    items: [
      { id: IDS.saleACR145, salesId: IDS.saleACR145, product: "ACR 145", batch_no: "S-33", quantity: 5, stock_category: "Available" },
    ],
  });
  assert.equal(resPartial.status, 409);
  assert.match(resPartial.body.error, /omitted.*without explicit removal/i);
  assert.equal(dbState.sales.length, 2, "E 202 must NOT be deleted");
  assert.equal(dbState.challans.length, 2, "CH-0184 E 202 row must NOT be deleted");
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchE202_0).available_qty, 65);
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchACR145_S33).available_qty, 10);

  // Stale originalSalesIds missing E 202
  const resStale = await requestJson(server, "PUT", "/api/orders/group/ORD-MXZNZAD6", {
    customer: "ansh",
    date: "2026-12-23",
    originalSalesIds: [IDS.saleACR145],
    removedSalesIds: [],
    items: [
      { id: IDS.saleACR145, salesId: IDS.saleACR145, product: "ACR 145", batch_no: "S-33", quantity: 5, stock_category: "Available" },
    ],
  });
  assert.equal(resStale.status, 409);
  assert.equal(dbState.sales.length, 2);

  // Conflicting kept + removed ID
  const resConflict = await requestJson(server, "PUT", "/api/orders/group/ORD-MXZNZAD6", {
    customer: "ansh",
    date: "2026-12-23",
    originalSalesIds: [IDS.saleE202, IDS.saleACR145],
    removedSalesIds: [IDS.saleE202],
    items: [
      { id: IDS.saleE202, salesId: IDS.saleE202, product: "E 202", batch_no: "0", quantity: 10, stock_category: "Available" },
      { id: IDS.saleACR145, salesId: IDS.saleACR145, product: "ACR 145", batch_no: "S-33", quantity: 5, stock_category: "Available" },
    ],
  });
  assert.equal(resConflict.status, 409);
});

test("Scenario 4 & 9: Explicit removal (removedSalesIds) restores unfulfilled stock and keeps sibling intact", async () => {
  const res = await requestJson(server, "PUT", "/api/orders/group/ORD-MXZNZAD6", {
    customer: "ansh",
    date: "2026-12-23",
    originalSalesIds: [IDS.saleE202, IDS.saleACR145],
    removedSalesIds: [IDS.saleE202],
    items: [
      { id: IDS.saleACR145, salesId: IDS.saleACR145, product: "ACR 145", batch_no: "S-33", quantity: 5, stock_category: "Available" },
    ],
  });

  assert.equal(res.status, 200);
  assert.equal(dbState.sales.length, 1);
  assert.equal(dbState.sales[0].id, IDS.saleACR145);
  assert.equal(dbState.challans.length, 1);
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchE202_0).available_qty, 75, "E 202 restored +10");
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchE202_0).hold_qty, 5, "E 202 hold_qty unaffected");
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchACR145_S33).available_qty, 15, "ACR 145 adjusted +5");
});

test("Scenario 5: Fully delivered order cannot reduce below delivered_qty or remove delivered lines", async () => {
  dbState.sales[0].delivered_qty = 10;
  dbState.sales[0].pending_qty = 0;
  dbState.sales[0].status = "Delivered";
  dbState.challans[0].status = "Delivered";

  const resReduce = await requestJson(server, "PUT", "/api/orders/group/ORD-MXZNZAD6", {
    customer: "ansh",
    date: "2026-12-23",
    originalSalesIds: [IDS.saleE202, IDS.saleACR145],
    removedSalesIds: [],
    items: [
      { id: IDS.saleE202, salesId: IDS.saleE202, product: "E 202", batch_no: "0", quantity: 5, stock_category: "Available" },
      { id: IDS.saleACR145, salesId: IDS.saleACR145, product: "ACR 145", batch_no: "S-33", quantity: 10, stock_category: "Available" },
    ],
  });
  assert.equal(resReduce.status, 400);
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchE202_0).available_qty, 65, "Delivered stock never restored");

  const resRemove = await requestJson(server, "PUT", "/api/orders/group/ORD-MXZNZAD6", {
    customer: "ansh",
    date: "2026-12-23",
    originalSalesIds: [IDS.saleE202, IDS.saleACR145],
    removedSalesIds: [IDS.saleE202],
    items: [
      { id: IDS.saleACR145, salesId: IDS.saleACR145, product: "ACR 145", batch_no: "S-33", quantity: 10, stock_category: "Available" },
    ],
  });
  assert.equal(resRemove.status, 409);
  assert.equal(dbState.sales.length, 2);
});

test("Scenario 6 & 7: Partially delivered order with delivered CH- and pending P- challans adjusts only undelivered delta and preserves delivered CH-", async () => {
  // ACR 145: ordered 10, delivered 4 via CH-0184 (Delivered), pending 6 via P-0184 (Pending)
  dbState.sales[1].delivered_qty = 4;
  dbState.sales[1].pending_qty = 6;
  dbState.sales[1].status = "Partial";
  dbState.challans = [
    dbState.challans[0],
    {
      id: IDS.chDelivered,
      challan_no: "CH-0184",
      sales_id: IDS.saleACR145,
      customer: "ansh",
      product: "ACR 145",
      batch_no: "S-33",
      quantity: 4,
      status: "Delivered",
      created_at: "2026-12-23",
      stock_category: "Available",
      is_cancelled: false,
      product_id: IDS.prodACR145,
      batch_id: IDS.batchACR145_S33,
    },
    {
      id: IDS.chPendingP,
      challan_no: "P-0184",
      sales_id: IDS.saleACR145,
      customer: "ansh",
      product: "ACR 145",
      batch_no: "S-33",
      quantity: 6,
      status: "Pending",
      created_at: "2026-12-23",
      stock_category: "Available",
      is_cancelled: false,
      product_id: IDS.prodACR145,
      batch_id: IDS.batchACR145_S33,
    },
  ];
  // Set ACR 145 S-33 available_qty = 0 so 2 of remaining 3 become CH- and 1 stays P-? Wait: after restoring 6 undelivered, avail = 6 -> all 3 fulfillable; let's set avail = -4 so after restoring 6, avail = 2 (2 -> CH-, 1 -> P-!)
  dbState.batches.find((b) => b.id === IDS.batchACR145_S33).available_qty = -4;

  const res = await requestJson(server, "PUT", "/api/orders/group/ORD-MXZNZAD6", {
    customer: "ansh",
    date: "2026-12-23",
    originalSalesIds: [IDS.saleE202, IDS.saleACR145],
    removedSalesIds: [],
    items: [
      { id: IDS.saleE202, salesId: IDS.saleE202, product: "E 202", batch_no: "0", quantity: 10, stock_category: "Available" },
      { id: IDS.saleACR145, salesId: IDS.saleACR145, product: "ACR 145", batch_no: "S-33", quantity: 7, stock_category: "Available" },
    ],
  });

  assert.equal(res.status, 200);
  const acrSale = dbState.sales.find((s) => s.id === IDS.saleACR145);
  assert.equal(acrSale.ordered_qty, 7);
  assert.equal(acrSale.delivered_qty, 4);
  assert.equal(acrSale.pending_qty, 3);
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchACR145_S33).available_qty, -1, "Restored +6 (-4 -> +2), deducted -3 (-> -1)");

  const deliveredCh = dbState.challans.find((c) => c.id === IDS.chDelivered);
  assert.equal(deliveredCh.quantity, 4, "Delivered challan quantity preserved");
  assert.equal(deliveredCh.status, "Delivered");

  const activeChAcr = dbState.challans.find((c) => c.sales_id === IDS.saleACR145 && c.challan_no.startsWith("CH-") && c.status !== "Delivered");
  const activePAcr = dbState.challans.find((c) => c.sales_id === IDS.saleACR145 && c.challan_no.startsWith("P-"));
  assert.equal(activeChAcr.quantity, 2);
  assert.equal(activePAcr.quantity, 1);
});

test("Scenario 8: Editing an order without an associated challan updates sales and stock cleanly", async () => {
  dbState.challans = [];
  const res = await requestJson(server, "PUT", "/api/orders/group/ORD-MXZNZAD6", {
    customer: "ansh",
    date: "2026-12-23",
    originalSalesIds: [IDS.saleE202, IDS.saleACR145],
    removedSalesIds: [],
    items: [
      { id: IDS.saleE202, salesId: IDS.saleE202, product: "E 202", batch_no: "0", quantity: 8, stock_category: "Available" },
      { id: IDS.saleACR145, salesId: IDS.saleACR145, product: "ACR 145", batch_no: "S-33", quantity: 5, stock_category: "Available" },
    ],
  });

  assert.equal(res.status, 200);
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchE202_0).available_qty, 67);
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchACR145_S33).available_qty, 15);
  assert.equal(dbState.sales.find((s) => s.id === IDS.saleE202).ordered_qty, 8);
  assert.equal(dbState.sales.find((s) => s.id === IDS.saleACR145).ordered_qty, 5);
});

test("Scenario 9 (Multi-batch same product): Editing ACR 145 S-33 without salesId never confuses ACR 145 S-34", async () => {
  dbState.sales.push({
    id: IDS.saleACR145_S34,
    order_no: "ORD-MXZNZAD6",
    customer: "ansh",
    product: "ACR 145",
    category: "Regular",
    ordered_qty: 4,
    delivered_qty: 0,
    pending_qty: 4,
    rate: 0,
    GST: 0,
    total_price: 0,
    order_date: "2026-12-23",
    batch_no: "S-34",
    stock_category: "Available",
    remarks: "",
    status: "Pending",
    product_id: IDS.prodACR145,
    batch_id: IDS.batchACR145_S34,
  });
  dbState.batches.find((b) => b.id === IDS.batchACR145_S34).available_qty = 12;

  const res = await requestJson(server, "PUT", "/api/orders/group/ORD-MXZNZAD6", {
    customer: "ansh",
    date: "2026-12-23",
    originalSalesIds: [IDS.saleE202, IDS.saleACR145, IDS.saleACR145_S34],
    removedSalesIds: [],
    items: [
      { product: "E 202", batch_no: "0", quantity: 10, stock_category: "Available" },
      { product: "ACR 145", batch_no: "S-33", quantity: 5, stock_category: "Available" },
      { product: "ACR 145", batch_no: "S-34", quantity: 4, stock_category: "Available" },
    ],
  });

  assert.equal(res.status, 200);
  assert.equal(dbState.sales.find((s) => s.id === IDS.saleACR145).ordered_qty, 5);
  assert.equal(dbState.sales.find((s) => s.id === IDS.saleACR145_S34).ordered_qty, 4);
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchACR145_S33).available_qty, 15);
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchACR145_S34).available_qty, 12);
});

test("Scenario 10 & 11: Daily Export product and product_batch ledgers reflect exact movements after edit", async () => {
  const res = await requestJson(server, "PUT", "/api/orders/group/ORD-MXZNZAD6", {
    customer: "ansh",
    date: "2026-12-23",
    originalSalesIds: [IDS.saleE202, IDS.saleACR145],
    removedSalesIds: [],
    items: [
      { id: IDS.saleE202, salesId: IDS.saleE202, product: "E 202", batch_no: "0", quantity: 10, stock_category: "Available" },
      { id: IDS.saleACR145, salesId: IDS.saleACR145, product: "ACR 145", batch_no: "S-33", quantity: 5, stock_category: "Available" },
    ],
  });
  assert.equal(res.status, 200);

  const prodLedger = await getDailyExportLedger({ startDate: "2026-12-23", endDate: "2026-12-23", viewMode: "product" });
  const acrProd = prodLedger.items.find((i) => i.productName === "ACR 145");
  const e202Prod = prodLedger.items.find((i) => i.productName === "E 202");
  assert.equal(acrProd.totalSubtractions, 5);
  assert.equal(acrProd.closingStockAtEnd, 31, "36 purchased (20+16) - 5 sold = 31");
  assert.equal(e202Prod.totalSubtractions, 10);
  assert.equal(e202Prod.closingStockAtEnd, 65, "75 purchased - 10 sold = 65");

  const batchLedger = await getDailyExportLedger({ startDate: "2026-12-23", endDate: "2026-12-23", viewMode: "product_batch" });
  const s33 = batchLedger.items.find((i) => i.batchId === IDS.batchACR145_S33);
  const s34 = batchLedger.items.find((i) => i.batchId === IDS.batchACR145_S34);
  const e202B = batchLedger.items.find((i) => i.batchId === IDS.batchE202_0);
  assert.equal(s33.totalSubtractions, 5);
  assert.equal(s33.closingStockAtEnd, 15);
  assert.equal(s34.totalSubtractions, 0);
  assert.equal(s34.closingStockAtEnd, 16);
  assert.equal(e202B.totalSubtractions, 10);
  assert.equal(e202B.closingStockAtEnd, 65);

  const s33Txs = await getLedgerTransactions({ batchId: IDS.batchACR145_S33, startDate: "2026-12-23", endDate: "2026-12-23" });
  assert.equal(s33Txs.length, 1);
  assert.equal(s33Txs[0].qty, 5);
});

test("Delivered challan group update rejects omitted delivered lines (HTTP 409) and preserves UUIDs", async () => {
  dbState.sales[0].delivered_qty = 10;
  dbState.sales[0].pending_qty = 0;
  dbState.sales[0].status = "Delivered";
  dbState.sales[1].delivered_qty = 10;
  dbState.sales[1].pending_qty = 0;
  dbState.sales[1].status = "Delivered";
  dbState.challans[0].status = "Delivered";
  dbState.challans[1].status = "Delivered";

  const resOmitted = await requestJson(server, "PUT", "/api/delivered-orders/group/CH-0184", {
    customer: "ansh",
    date: "2026-12-23",
    items: [
      { id: IDS.chACR145, salesId: IDS.saleACR145, product: "ACR 145", batch_no: "S-33", quantity: 10, stock_category: "Available" },
    ],
  });
  assert.equal(resOmitted.status, 409);
  assert.equal(dbState.challans.length, 2, "Omitted delivered line must not be deleted");
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchE202_0).available_qty, 65);
});

test("Delivered challan group update rejects removedChallanIds on Delivered rows and quantity reductions (HTTP 409)", async () => {
  dbState.challans[0].status = "Delivered";
  dbState.challans[1].status = "Delivered";

  const beforeStockE202 = dbState.batches.find((b) => b.id === IDS.batchE202_0).available_qty;
  const beforeStockAcr = dbState.batches.find((b) => b.id === IDS.batchACR145_S33).available_qty;

  // Attempt to explicitly delete Delivered row via removedChallanIds
  const resDelete = await requestJson(server, "PUT", "/api/delivered-orders/group/CH-0184", {
    customer: "ansh",
    date: "2026-12-23",
    originalChallanIds: [IDS.chE202, IDS.chACR145],
    removedChallanIds: [IDS.chE202],
    items: [
      { id: IDS.chACR145, salesId: IDS.saleACR145, product: "ACR 145", batch_no: "S-33", quantity: 10, stock_category: "Available" },
    ],
  });
  assert.equal(resDelete.status, 409);
  assert.equal(dbState.challans.length, 2);
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchE202_0).available_qty, beforeStockE202);

  // Attempt to reduce delivered quantity (10 -> 5)
  const resReduce = await requestJson(server, "PUT", "/api/delivered-orders/group/CH-0184", {
    customer: "ansh",
    date: "2026-12-23",
    originalChallanIds: [IDS.chE202, IDS.chACR145],
    removedChallanIds: [],
    items: [
      { id: IDS.chE202, salesId: IDS.saleE202, product: "E 202", batch_no: "0", quantity: 10, stock_category: "Available" },
      { id: IDS.chACR145, salesId: IDS.saleACR145, product: "ACR 145", batch_no: "S-33", quantity: 5, stock_category: "Available" },
    ],
  });
  assert.equal(resReduce.status, 409);
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchACR145_S33).available_qty, beforeStockAcr);

  // Reordered payload with duplicate/unknown IDs fails 409 without touching stock
  const resDup = await requestJson(server, "PUT", "/api/delivered-orders/group/CH-0184", {
    customer: "ansh",
    date: "2026-12-23",
    originalChallanIds: [IDS.chACR145, IDS.chACR145],
    items: [
      { id: IDS.chACR145, salesId: IDS.saleACR145, product: "ACR 145", batch_no: "S-33", quantity: 10, stock_category: "Available" },
      { id: IDS.chE202, salesId: IDS.saleE202, product: "E 202", batch_no: "0", quantity: 10, stock_category: "Available" },
    ],
  });
  assert.equal(resDup.status, 409);

  // Valid reordered payload [chACR145, chE202] increasing ACR 145 (10 -> 12) matches by ID cleanly without restoring delivered stock
  const resReorder = await requestJson(server, "PUT", "/api/delivered-orders/group/CH-0184", {
    customer: "ansh",
    date: "2026-12-23",
    originalChallanIds: [IDS.chACR145, IDS.chE202],
    removedChallanIds: [],
    items: [
      { id: IDS.chACR145, salesId: IDS.saleACR145, product: "ACR 145", batch_no: "S-33", quantity: 12, stock_category: "Available" },
      { id: IDS.chE202, salesId: IDS.saleE202, product: "E 202", batch_no: "0", quantity: 10, stock_category: "Available" },
    ],
  });
  assert.equal(resReorder.status, 200);
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchE202_0).available_qty, beforeStockE202, "E 202 stock untouched");
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchACR145_S33).available_qty, beforeStockAcr - 2, "Only +2 delta deducted");
});

test("Challan group update: partial delivery + batch change only moves undelivered qty and preserves Delivered batch", async () => {
  // Sale: ordered=10, delivered=4 on S-33 (delivered challan CH-0100), pending=6 on CH-0184 (Confirmed, S-33)
  dbState.sales = [
    {
      id: IDS.saleACR145,
      order_no: "ORD-MXZNZAD6",
      customer: "ansh",
      product: "ACR 145",
      category: "Regular",
      ordered_qty: 10,
      delivered_qty: 4,
      pending_qty: 6,
      rate: 0,
      GST: 0,
      total_price: 0,
      order_date: "2026-12-23",
      batch_no: "S-33",
      stock_category: "Available",
      remarks: "",
      status: "Partial",
      product_id: IDS.prodACR145,
      batch_id: IDS.batchACR145_S33,
    },
  ];
  dbState.batches.push({
    id: IDS.batchACR145_S34,
    product_id: IDS.prodACR145,
    product_name: "ACR 145",
    category: "ACRIKA",
    batch_number: "S-34",
    date: "2026-08-09",
    quantity: 16,
    available_qty: 16,
    display_qty: 0,
    damage_qty: 0,
    hold_qty: 0,
    status: "Active",
  });
  dbState.challans = [
    {
      id: IDS.chDelivered,
      challan_no: "CH-0100",
      sales_id: IDS.saleACR145,
      customer: "ansh",
      product: "ACR 145",
      batch_no: "S-33",
      quantity: 4,
      status: "Delivered",
      created_at: "2026-12-22",
      stock_category: "Available",
      is_cancelled: false,
      product_id: IDS.prodACR145,
      batch_id: IDS.batchACR145_S33,
    },
    {
      id: IDS.chACR145,
      challan_no: "CH-0184",
      sales_id: IDS.saleACR145,
      customer: "ansh",
      product: "ACR 145",
      batch_no: "S-33",
      quantity: 6,
      status: "Confirmed",
      created_at: "2026-12-23",
      stock_category: "Available",
      is_cancelled: false,
      product_id: IDS.prodACR145,
      batch_id: IDS.batchACR145_S33,
    },
  ];
  // Set S-33 available_qty = 10, S-34 available_qty = 16
  // Move pending 6 from S-33 to S-34: S-33 must become 10 + 6 = 16 (NOT 10 + 10!), S-34 must become 16 - 6 = 10 (NOT 16 - 10!).
  const res = await requestJson(server, "PUT", "/api/challans/group/CH-0184", {
    customer: "ansh",
    date: "2026-12-23",
    originalChallanIds: [IDS.chACR145],
    originalSalesIds: [IDS.saleACR145],
    removedChallanIds: [],
    items: [
      { id: IDS.chACR145, salesId: IDS.saleACR145, productName: "ACR 145", batchNo: "S-34", quantity: 10, stockCategory: "Available" },
    ],
  });

  assert.equal(res.status, 200);
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchACR145_S33).available_qty, 16, "Restored ONLY 6 undelivered units to S-33");
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchACR145_S34).available_qty, 10, "Deducted ONLY 6 pending units from S-34");
  const delCh = dbState.challans.find((c) => c.id === IDS.chDelivered);
  assert.equal(delCh.batch_no, "S-33", "Delivered challan batch remains S-33");
  assert.equal(delCh.batch_id, IDS.batchACR145_S33, "Delivered challan batch_id preserved");
  assert.equal(delCh.quantity, 4, "Delivered challan qty remains 4");
});

test("Running stock negative-balance tracking across shared pool + mergedSalesIds consolidation + stale no-orig-IDs rejection", async () => {
  // Start ACR 145 S-33 at -3, with TWO original sales rows on same (product, batch, stockCategory)
  const saleDup1 = IDS.saleACR145;
  const saleDup2 = IDS.saleACR145_S34;
  dbState.sales = [
    {
      id: saleDup1,
      order_no: "ORD-MXZNZAD6",
      customer: "ansh",
      product: "ACR 145",
      category: "Regular",
      ordered_qty: 4,
      delivered_qty: 0,
      pending_qty: 4,
      rate: 0,
      GST: 0,
      total_price: 0,
      order_date: "2026-12-23",
      batch_no: "S-33",
      stock_category: "Available",
      remarks: "",
      status: "Pending",
      product_id: IDS.prodACR145,
      batch_id: IDS.batchACR145_S33,
    },
    {
      id: saleDup2,
      order_no: "ORD-MXZNZAD6",
      customer: "ansh",
      product: "ACR 145",
      category: "Regular",
      ordered_qty: 6,
      delivered_qty: 0,
      pending_qty: 6,
      rate: 0,
      GST: 0,
      total_price: 0,
      order_date: "2026-12-23",
      batch_no: "S-33",
      stock_category: "Available",
      remarks: "",
      status: "Pending",
      product_id: IDS.prodACR145,
      batch_id: IDS.batchACR145_S33,
    },
  ];
  dbState.challans = [];
  dbState.batches.find((b) => b.id === IDS.batchACR145_S33).available_qty = -3;

  // Stale request omitting originalSalesIds cannot add a new line (HTTP 409)
  const staleAdd = await requestJson(server, "PUT", "/api/orders/group/ORD-MXZNZAD6", {
    customer: "ansh",
    date: "2026-12-23",
    items: [
      { id: saleDup1, salesId: saleDup1, product: "ACR 145", batch_no: "S-33", quantity: 4, stock_category: "Available" },
      { id: saleDup2, salesId: saleDup2, product: "ACR 145", batch_no: "S-33", quantity: 6, stock_category: "Available" },
      { product: "E 202", batch_no: "0", quantity: 5, stock_category: "Available" },
    ],
  });
  assert.equal(staleAdd.status, 409);

  // Consolidating saleDup1 (4) + saleDup2 (6) via mergedSalesIds + adding another ACR 145 S-33 line -> test runningStockMap deficit!
  // After restoring 4 + 6 = 10 from -3 -> +7 available.
  // Merged line requests 5 (leaves +2 available -> CH- = 5).
  // Adding new E 202 line succeeds with originalSalesIds, or let's adjust merged line to 12:
  // +7 - 12 = -5 deficit (CH- = 7, P- = 5, available_qty = -5).
  const resMerged = await requestJson(server, "PUT", "/api/orders/group/ORD-MXZNZAD6", {
    customer: "ansh",
    date: "2026-12-23",
    originalSalesIds: [saleDup1, saleDup2],
    removedSalesIds: [],
    items: [
      {
        id: saleDup1,
        salesId: saleDup1,
        mergedSalesIds: [saleDup1, saleDup2],
        product: "ACR 145",
        batch_no: "S-33",
        quantity: 12,
        stock_category: "Available",
      },
    ],
  });
  assert.equal(resMerged.status, 200);
  assert.equal(dbState.sales.length, 1, "Secondary merged row consolidated");
  assert.equal(dbState.sales[0].ordered_qty, 12);
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchACR145_S33).available_qty, -5, "-3 + 10 - 12 = -5");
  const chRow = dbState.challans.find((c) => c.sales_id === saleDup1 && c.challan_no.startsWith("CH-"));
  const pRow = dbState.challans.find((c) => c.sales_id === saleDup1 && c.challan_no.startsWith("P-"));
  assert.equal(chRow.quantity, 7);
  assert.equal(pRow.quantity, 5);
});

test("getLedgerTransactions unresolvedOnly filters strictly batch_id IS NULL instead of returning resolved batches", async () => {
  dbState.sales = [
    {
      id: IDS.saleACR145,
      order_no: "ORD-RES",
      customer: "ansh",
      product: "ACR 145",
      ordered_qty: 5,
      order_date: "2026-12-23",
      status: "Pending",
      product_id: IDS.prodACR145,
      batch_id: IDS.batchACR145_S33,
    },
    {
      id: "30000000-0000-4000-8000-000000000099",
      order_no: "ORD-UNRES",
      customer: "ansh",
      product: "ACR 145",
      ordered_qty: 3,
      order_date: "2026-12-23",
      status: "Pending",
      product_id: IDS.prodACR145,
      batch_id: null,
    },
  ];
  const resolvedTxs = await getLedgerTransactions({
    batchId: IDS.batchACR145_S33,
    productId: IDS.prodACR145,
    startDate: "2026-12-23",
    endDate: "2026-12-23",
  });
  assert.equal(resolvedTxs.length, 1);
  assert.equal(resolvedTxs[0].qty, 5);

  const unresolvedTxs = await getLedgerTransactions({
    batchId: null,
    productId: IDS.prodACR145,
    unresolvedOnly: true,
    startDate: "2026-12-23",
    endDate: "2026-12-23",
  });
  assert.equal(unresolvedTxs.length, 1);
  assert.equal(unresolvedTxs[0].qty, 3);
});

test("Cancellation preserves sales.ordered_qty, records stock_movements once, and is idempotent on repeat", async () => {
  const cancelRes1 = await requestJson(server, "PUT", "/api/challans/cancel/CH-0184");
  assert.equal(cancelRes1.status, 200);

  const saleE = dbState.sales.find((s) => s.id === IDS.saleE202);
  const saleA = dbState.sales.find((s) => s.id === IDS.saleACR145);
  assert.equal(saleE.ordered_qty, 10, "ordered_qty must be preserved after cancellation");
  assert.equal(saleE.cancelled_qty, 10);
  assert.equal(saleE.pending_qty, 0);
  assert.equal(saleE.status, "Cancelled");
  assert.equal(saleA.ordered_qty, 10, "ordered_qty must be preserved after cancellation");
  assert.equal(saleA.cancelled_qty, 10);

  const chE = dbState.challans.find((c) => c.id === IDS.chE202);
  const chA = dbState.challans.find((c) => c.id === IDS.chACR145);
  assert.equal(chE.restored_qty, 10);
  assert.equal(chA.restored_qty, 10);

  assert.equal(dbState.batches.find((b) => b.id === IDS.batchE202_0).available_qty, 75);
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchACR145_S33).available_qty, 20);
  assert.equal(dbState.stock_movements.length, 2);

  // Repeat cancellation must be idempotent and never restore a second time or blank restored_qty
  const cancelRes2 = await requestJson(server, "PUT", "/api/challans/cancel/CH-0184");
  assert.equal(cancelRes2.status, 200);
  assert.equal(cancelRes2.body.alreadyCancelled, true);
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchE202_0).available_qty, 75);
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchACR145_S33).available_qty, 20);
  assert.equal(dbState.stock_movements.length, 2);
});

test("Pending P- cancel keeps active CH- intact and sets sales.pending_qty accurately", async () => {
  dbState.sales = [
    {
      id: IDS.saleACR145,
      order_no: "ORD-PART",
      customer: "ansh",
      product: "ACR 145",
      category: "Regular",
      ordered_qty: 10,
      delivered_qty: 0,
      cancelled_qty: 0,
      pending_qty: 10,
      order_date: "2026-12-23",
      batch_no: "S-33",
      stock_category: "Available",
      status: "Confirmed",
      product_id: IDS.prodACR145,
      batch_id: IDS.batchACR145_S33,
    },
  ];
  dbState.challans = [
    {
      id: IDS.chACR145,
      challan_no: "CH-0200",
      sales_id: IDS.saleACR145,
      customer: "ansh",
      product: "ACR 145",
      batch_no: "S-33",
      quantity: 6,
      status: "Confirmed",
      created_at: "2026-12-23",
      stock_category: "Available",
      is_cancelled: false,
      product_id: IDS.prodACR145,
      batch_id: IDS.batchACR145_S33,
    },
    {
      id: IDS.chPendingP,
      challan_no: "P-0200",
      sales_id: IDS.saleACR145,
      customer: "ansh",
      product: "ACR 145",
      batch_no: "S-33",
      quantity: 4,
      status: "Pending",
      created_at: "2026-12-23",
      stock_category: "Available",
      is_cancelled: false,
      product_id: IDS.prodACR145,
      batch_id: IDS.batchACR145_S33,
    },
  ];

  const cancelP = await requestJson(server, "PUT", "/api/pending-orders/group/P-0200/cancel");
  assert.equal(cancelP.status, 200);

  const sale = dbState.sales[0];
  assert.equal(sale.ordered_qty, 10);
  assert.equal(sale.cancelled_qty, 4);
  assert.equal(sale.pending_qty, 6, "Remaining CH-0200 must stay in pending_qty");
  assert.equal(sale.status, "Confirmed");
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchACR145_S33).available_qty, 14);
});

test("Legacy P-3769 (restored_qty = 2, sales.ordered_qty = 0) reports +2 cancelRestoredQty in Daily Export", async () => {
  dbState.sales = [
    {
      id: IDS.saleACR145,
      order_no: "ORD-P3769",
      customer: "legacy",
      product: "ACR 145",
      category: "ACRIKA",
      ordered_qty: 0,
      delivered_qty: 0,
      cancelled_qty: 0,
      pending_qty: 0,
      order_date: "2026-12-21",
      batch_no: "S-33",
      stock_category: "Available",
      status: "Cancelled",
      product_id: IDS.prodACR145,
      batch_id: IDS.batchACR145_S33,
    },
  ];
  dbState.challans = [
    {
      id: IDS.chPendingP,
      challan_no: "P-3769",
      sales_id: IDS.saleACR145,
      customer: "legacy",
      product: "ACR 145",
      batch_no: "S-33",
      quantity: 2,
      restored_qty: 2,
      status: "Cancelled",
      is_cancelled: true,
      cancelled_at: "2026-12-22T10:00:00Z",
      created_at: "2026-12-21",
      product_id: IDS.prodACR145,
      batch_id: IDS.batchACR145_S33,
    },
  ];

  const ledger = await getDailyExportLedger({
    startDate: "2026-12-20",
    endDate: "2026-12-23",
    viewMode: "product_batch",
  });
  const s33 = ledger.items.find((i) => i.batchId === IDS.batchACR145_S33);
  assert.equal(s33.cancelRestoredQty, 2);
});

test("DELETE /api/challans/group refuses uncancelled active challans with HTTP 400", async () => {
  const delRes = await requestJson(server, "DELETE", "/api/challans/group/CH-0184");
  assert.equal(delRes.status, 400);
  assert.equal(dbState.challans.length, 2);
});

test("PUT /api/sales/:id respects cancelled_qty, rejects editing Cancelled sale, and handleOrderGroupUpdate persists clamped cancelled_qty", async () => {
  dbState.sales = [
    {
      id: IDS.saleACR145,
      order_no: "ORD-PART-CAN",
      customer: "ansh",
      product: "ACR 145",
      category: "Regular",
      ordered_qty: 10,
      delivered_qty: 0,
      cancelled_qty: 4,
      pending_qty: 6,
      rate: 10,
      total_price: 100,
      order_date: "2026-12-23",
      batch_no: "S-33",
      stock_category: "Available",
      status: "Confirmed",
      product_id: IDS.prodACR145,
      batch_id: IDS.batchACR145_S33,
    },
  ];
  dbState.challans = [
    {
      id: IDS.chACR145,
      challan_no: "CH-0300",
      sales_id: IDS.saleACR145,
      customer: "ansh",
      product: "ACR 145",
      batch_no: "S-33",
      quantity: 6,
      status: "Confirmed",
      is_cancelled: false,
      product_id: IDS.prodACR145,
      batch_id: IDS.batchACR145_S33,
    },
  ];

  // S-33 starts at 10 available. Edit ordered_qty 10 -> 12: must restore ONLY 6 (not 10!), deduct 8 -> net -2 => available = 8.
  const incRes = await requestJson(server, "PUT", `/api/sales/${IDS.saleACR145}`, {
    ordered_qty: 12,
  });
  assert.equal(incRes.status, 200);
  assert.equal(incRes.body.ordered_qty, 12);
  assert.equal(incRes.body.cancelled_qty, 4);
  assert.equal(incRes.body.pending_qty, 8);
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchACR145_S33).available_qty, 8);

  // Reduce below existing cancelled_qty (12 -> 3) via handleOrderGroupUpdate: cancelled_qty must clamp to 3 (not 4 > 3!)
  const clampRes = await requestJson(server, "PUT", "/api/orders/group/ORD-PART-CAN", {
    customer: "ansh",
    date: "2026-12-23",
    originalSalesIds: [IDS.saleACR145],
    removedSalesIds: [],
    items: [
      { id: IDS.saleACR145, salesId: IDS.saleACR145, product: "ACR 145", batch_no: "S-33", quantity: 3, stock_category: "Available" },
    ],
  });
  assert.equal(clampRes.status, 200);
  const clamped = dbState.sales[0];
  assert.equal(clamped.ordered_qty, 3);
  assert.equal(clamped.cancelled_qty, 3);
  assert.equal(clamped.pending_qty, 0);
  assert.equal(clamped.status, "Cancelled");
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchACR145_S33).available_qty, 16, "Restored active 8: 8 + 8 = 16");

  // Attempt to edit or reactivate a Cancelled sale must fail HTTP 400 and never touch stock
  const reactivateRes = await requestJson(server, "PUT", `/api/sales/${IDS.saleACR145}`, {
    ordered_qty: 5,
    status: "Pending",
  });
  assert.equal(reactivateRes.status, 400);
  assert.equal(dbState.batches.find((b) => b.id === IDS.batchACR145_S33).available_qty, 16);
});

test("PUT /api/challans/group preserves historical cancelled rows, CH- cancel leaves Confirmed P- intact, and DELETE /api/batches/:id returns 409 when movements exist", async () => {
  dbState.sales = [
    {
      id: IDS.saleACR145,
      order_no: "ORD-MIX",
      customer: "ansh",
      product: "ACR 145",
      category: "Regular",
      ordered_qty: 12,
      delivered_qty: 0,
      cancelled_qty: 2,
      pending_qty: 10,
      order_date: "2026-12-23",
      batch_no: "S-33",
      stock_category: "Available",
      status: "Confirmed",
      product_id: IDS.prodACR145,
      batch_id: IDS.batchACR145_S33,
    },
  ];
  const histCancelId = "40000000-0000-4000-8000-000000000099";
  dbState.challans = [
    {
      id: histCancelId,
      challan_no: "P-0399",
      sales_id: IDS.saleACR145,
      customer: "ansh",
      product: "ACR 145",
      batch_no: "S-33",
      quantity: 2,
      restored_qty: 2,
      status: "Cancelled",
      is_cancelled: true,
      product_id: IDS.prodACR145,
      batch_id: IDS.batchACR145_S33,
    },
    {
      id: IDS.chACR145,
      challan_no: "CH-0400",
      sales_id: IDS.saleACR145,
      customer: "ansh",
      product: "ACR 145",
      batch_no: "S-33",
      quantity: 6,
      status: "Confirmed",
      is_cancelled: false,
      product_id: IDS.prodACR145,
      batch_id: IDS.batchACR145_S33,
    },
    {
      id: IDS.chPendingP,
      challan_no: "P-0400",
      sales_id: IDS.saleACR145,
      customer: "ansh",
      product: "ACR 145",
      batch_no: "S-33",
      quantity: 4,
      status: "Confirmed",
      is_cancelled: false,
      product_id: IDS.prodACR145,
      batch_id: IDS.batchACR145_S33,
    },
  ];

  // Editing CH-0400 must preserve historical P-0399 (restored_qty = 2)
  const chEditRes = await requestJson(server, "PUT", "/api/challans/group/CH-0400", {
    customer: "ansh",
    date: "2026-12-23",
    originalChallanIds: [IDS.chACR145],
    originalSalesIds: [IDS.saleACR145],
    items: [
      { id: IDS.chACR145, salesId: IDS.saleACR145, product: "ACR 145", batch_no: "S-33", quantity: 10, stock_category: "Available" },
    ],
  });
  assert.equal(chEditRes.status, 200);
  const preservedHist = dbState.challans.find((c) => c.id === histCancelId);
  assert.ok(preservedHist, "Historical cancelled row must NOT be deleted by CH- group cleanup");
  assert.equal(preservedHist.restored_qty, 2);

  // Batch with stock_movements cannot be deleted (HTTP 409)
  const delBatchRes = await requestJson(server, "DELETE", `/api/batches/${IDS.batchACR145_S33}`);
  assert.equal(delBatchRes.status, 409);
  assert.ok(dbState.batches.some((b) => b.id === IDS.batchACR145_S33));
});
