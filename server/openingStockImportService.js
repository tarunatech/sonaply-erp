const { recordStockMovement } = require("./stockService");

function isValidCalendarYmd(ymd) {
  if (typeof ymd !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) {
    return false;
  }
  const [yStr, mStr, dStr] = ymd.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) {
    return false;
  }
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const probe = new Date(Date.UTC(y, m - 1, d));
  return (
    probe.getUTCFullYear() === y &&
    probe.getUTCMonth() === m - 1 &&
    probe.getUTCDate() === d
  );
}

function parseStrictDate(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!s) return null;

  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return isValidCalendarYmd(s) ? s : null;
  }

  const dmy = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (dmy) {
    const dd = dmy[1].padStart(2, "0");
    const mm = dmy[2].padStart(2, "0");
    const yyyy = dmy[3];
    const ymd = `${yyyy}-${mm}-${dd}`;
    return isValidCalendarYmd(ymd) ? ymd : null;
  }

  return null;
}

function parseStrictIntQty(raw, { allowEmptyAsZero = false } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return allowEmptyAsZero ? { ok: true, value: 0 } : { ok: false, error: "Quantity is required" };
  }
  if (typeof raw === "boolean") {
    return { ok: false, error: `Invalid numeric quantity "${String(raw)}"` };
  }
  const num = Number(String(raw).trim());
  if (!Number.isFinite(num)) {
    return { ok: false, error: `Non-finite or invalid quantity "${String(raw)}"` };
  }
  if (!Number.isInteger(num)) {
    return { ok: false, error: `Fractional quantity (${num}) is not allowed; integer required` };
  }
  if (num < 0) {
    return { ok: false, error: `Negative quantity (${num}) is not allowed for opening stock` };
  }
  return { ok: true, value: num };
}

function parseStrictBoolean(raw, defaultValue = false) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return { ok: true, value: defaultValue };
  }
  if (typeof raw === "boolean") {
    return { ok: true, value: raw };
  }
  const s = String(raw).trim().toLowerCase();
  if (s === "true" || s === "yes" || s === "1") {
    return { ok: true, value: true };
  }
  if (s === "false" || s === "no" || s === "0") {
    return { ok: true, value: false };
  }
  return { ok: false, error: `Invalid boolean value "${String(raw)}" (expected Yes/No, True/False, or 1/0)` };
}

function validateAndNormalizeOpeningRows(rawRows) {
  if (!Array.isArray(rawRows) || rawRows.length === 0) {
    return {
      normalizedRows: [],
      validationErrors: [{ rowNumber: 0, productName: "", batchNum: "", message: "No data rows provided." }],
    };
  }

  const normalizedRows = [];
  const validationErrors = [];
  const batchKeySeen = new Map();
  const productCategorySeen = new Map();

  for (let i = 0; i < rawRows.length; i += 1) {
    const r = rawRows[i] || {};
    const rowNumber = Number.isInteger(Number(r.rowNumber)) && Number(r.rowNumber) > 0
      ? Number(r.rowNumber)
      : i + 2;

    const productName = r.productName !== undefined && r.productName !== null
      ? String(r.productName).trim()
      : "";
    const category = r.category !== undefined && r.category !== null
      ? String(r.category).trim()
      : "";
    const batchRaw = r.batchNum !== undefined && r.batchNum !== null
      ? String(r.batchNum).trim()
      : "";
    const batchNum = batchRaw === "" ? "0" : batchRaw;
    const supplier = r.supplier !== undefined && r.supplier !== null
      ? String(r.supplier).trim()
      : "";
    const description = r.description !== undefined && r.description !== null
      ? String(r.description).trim()
      : "";

    const rowErrors = [];
    if (!productName) {
      rowErrors.push("productName is required");
    }
    if (!category) {
      rowErrors.push("category is required");
    }

    const parsedDate = parseStrictDate(r.date);
    if (!parsedDate) {
      rowErrors.push(`Invalid or missing date "${r.date ?? ""}" (expected dd-mm-yyyy or yyyy-mm-dd)`);
    }

    const availCheck = parseStrictIntQty(r.availableQty, { allowEmptyAsZero: false });
    if (!availCheck.ok) rowErrors.push(`availableQty: ${availCheck.error}`);

    const dmgCheck = parseStrictIntQty(r.damageQty, { allowEmptyAsZero: true });
    if (!dmgCheck.ok) rowErrors.push(`damageQty: ${dmgCheck.error}`);

    const dispCheck = parseStrictIntQty(r.displayQty, { allowEmptyAsZero: true });
    if (!dispCheck.ok) rowErrors.push(`displayQty: ${dispCheck.error}`);

    const nilCheck = parseStrictBoolean(r.isNil, false);
    if (!nilCheck.ok) rowErrors.push(`isNil: ${nilCheck.error}`);

    const cancCheck = parseStrictBoolean(r.isCancelled, false);
    if (!cancCheck.ok) rowErrors.push(`isCancelled: ${cancCheck.error}`);

    if (rowErrors.length > 0) {
      validationErrors.push({
        rowNumber,
        productName,
        batchNum,
        message: rowErrors.join("; "),
      });
      continue;
    }

    const prodKey = productName.toLowerCase();
    const catKey = category.toLowerCase();
    const batchKey = `${prodKey}|||${batchNum.toLowerCase()}`;

    const prevCat = productCategorySeen.get(prodKey);
    if (prevCat && prevCat.catKey !== catKey) {
      validationErrors.push({
        rowNumber,
        productName,
        batchNum,
        message: `Ambiguous product identity: "${productName}" appears with conflicting categories ("${prevCat.category}" vs "${category}").`,
      });
      continue;
    }
    if (!prevCat) {
      productCategorySeen.set(prodKey, { catKey, category });
    }

    if (batchKeySeen.has(batchKey)) {
      const firstRowNum = batchKeySeen.get(batchKey);
      validationErrors.push({
        rowNumber,
        productName,
        batchNum,
        message: `Duplicate product/batch row in file: "${productName}" (Batch: ${batchNum}) already listed on row ${firstRowNum}.`,
      });
      continue;
    }
    batchKeySeen.set(batchKey, rowNumber);

    const availableQty = availCheck.value;
    const damageQty = dmgCheck.value;
    const displayQty = dispCheck.value;
    const quantity = availableQty + damageQty + displayQty;

    normalizedRows.push({
      rowNumber,
      productName,
      category,
      batchNum,
      supplier,
      date: parsedDate,
      availableQty,
      damageQty,
      displayQty,
      quantity,
      description,
      isNil: nilCheck.value,
      isCancelled: cancCheck.value,
    });
  }

  return { normalizedRows, validationErrors };
}

async function detectOpeningStockConflicts(q, normalizedRows, { lock = false } = {}) {
  const conflicts = [];
  if (!normalizedRows.length) return { conflicts };

  const uniqueProdNames = Array.from(
    new Set(normalizedRows.map((r) => r.productName.toLowerCase())),
  );
  const forUpdateClause = lock ? " FOR UPDATE" : "";

  const existingProductsRes = await q.query(
    `SELECT id, name, category FROM products WHERE LOWER(TRIM(name)) = ANY($1::text[])${forUpdateClause}`,
    [uniqueProdNames],
  );

  const productsByKey = new Map();
  for (const p of existingProductsRes.rows) {
    const key = (p.name || "").trim().toLowerCase();
    const list = productsByKey.get(key) || [];
    list.push(p);
    productsByKey.set(key, list);
  }

  const productIds = existingProductsRes.rows.map((p) => p.id);
  const existingBatchesRes = await q.query(
    `SELECT id, product_id, product_name, category, batch_number, quantity, available_qty, damage_qty, display_qty, hold_qty
     FROM batches
     WHERE (
       (array_length($1::uuid[], 1) IS NOT NULL AND product_id = ANY($1::uuid[]))
       OR LOWER(TRIM(product_name)) = ANY($2::text[])
     )${forUpdateClause}`,
    [productIds.length > 0 ? productIds : null, uniqueProdNames],
  );

  const batchIds = existingBatchesRes.rows.map((b) => b.id);
  const movementBatchIds = new Set();
  if (batchIds.length > 0) {
    const mvRes = await q.query(
      `SELECT DISTINCT batch_id FROM stock_movements WHERE batch_id = ANY($1::uuid[])`,
      [batchIds],
    );
    for (const r of mvRes.rows) {
      movementBatchIds.add(r.batch_id);
    }
  }

  const activeHoldsRes = await q.query(
    `SELECT id, product_id, batch_id, product_name, batch_no, quantity, held_qty
     FROM holds
     WHERE status = 'Active'
       AND (
         (array_length($1::uuid[], 1) IS NOT NULL AND batch_id = ANY($1::uuid[]))
         OR (array_length($2::uuid[], 1) IS NOT NULL AND product_id = ANY($2::uuid[]))
         OR LOWER(TRIM(product_name)) = ANY($3::text[])
       )`,
    [
      batchIds.length > 0 ? batchIds : null,
      productIds.length > 0 ? productIds : null,
      uniqueProdNames,
    ],
  );

  for (const row of normalizedRows) {
    const prodKey = row.productName.toLowerCase();
    const normBatch = row.batchNum.toLowerCase();
    const matchedProds = productsByKey.get(prodKey) || [];

    if (matchedProds.length > 1) {
      conflicts.push({
        rowNumber: row.rowNumber,
        productName: row.productName,
        batchNum: row.batchNum,
        reasonCode: "ambiguous_product",
        message: `Ambiguous product in database: ${matchedProds.length} product records match "${row.productName}".`,
      });
      continue;
    }

    const matchedProduct = matchedProds[0] || null;
    if (
      matchedProduct &&
      matchedProduct.category &&
      matchedProduct.category.trim().toLowerCase() !== "standard" &&
      matchedProduct.category.trim().toLowerCase() !== row.category.toLowerCase()
    ) {
      conflicts.push({
        rowNumber: row.rowNumber,
        productName: row.productName,
        batchNum: row.batchNum,
        reasonCode: "product_category_mismatch",
        message: `Existing product "${matchedProduct.name}" belongs to category "${matchedProduct.category}", not "${row.category}".`,
      });
      continue;
    }

    const matchedBatches = existingBatchesRes.rows.filter((b) => {
      const sameProd =
        (matchedProduct && b.product_id === matchedProduct.id) ||
        (b.product_name || "").trim().toLowerCase() === prodKey;
      if (!sameProd) return false;
      const bNorm = (b.batch_number || "").trim() || "0";
      return bNorm.toLowerCase() === normBatch;
    });

    const matchedActiveHolds = activeHoldsRes.rows.filter((h) => {
      const sameBatchId = matchedBatches.some((b) => b.id === h.batch_id);
      if (sameBatchId) return true;
      const sameProd =
        (matchedProduct && h.product_id === matchedProduct.id) ||
        (h.product_name || "").trim().toLowerCase() === prodKey;
      if (!sameProd) return false;
      const hBatchNorm = (h.batch_no || "").trim() || "0";
      return hBatchNorm.toLowerCase() === normBatch;
    });

    if (matchedBatches.length > 0 || matchedActiveHolds.length > 0) {
      const details = [];
      if (matchedBatches.length > 0) {
        details.push("existing batch record found");
      }
      const hasMovements = matchedBatches.some((b) => movementBatchIds.has(b.id));
      if (hasMovements) {
        details.push("has existing stock movements");
      }
      const totalExistingAvail = matchedBatches.reduce(
        (s, b) => s + Number(b.available_qty || 0),
        0,
      );
      const totalExistingHold =
        matchedBatches.reduce((s, b) => s + Number(b.hold_qty || 0), 0) +
        matchedActiveHolds.reduce((s, h) => s + Number(h.held_qty ?? h.quantity ?? 0), 0);
      const hasNonZeroStock = matchedBatches.some(
        (b) =>
          Number(b.quantity || 0) !== 0 ||
          Number(b.available_qty || 0) !== 0 ||
          Number(b.damage_qty || 0) !== 0 ||
          Number(b.display_qty || 0) !== 0 ||
          Number(b.hold_qty || 0) !== 0,
      );
      if (hasNonZeroStock) {
        details.push(`existing Available=${totalExistingAvail}`);
      }
      if (totalExistingHold > 0 || matchedActiveHolds.length > 0) {
        details.push(`active holds=${totalExistingHold}`);
      }
      conflicts.push({
        rowNumber: row.rowNumber,
        productName: row.productName,
        batchNum: row.batchNum,
        reasonCode:
          totalExistingHold > 0 || matchedActiveHolds.length > 0
            ? "existing_hold_conflict"
            : "existing_batch_conflict",
        message: `Conflict for "${row.productName}" (Batch: ${row.batchNum}): ${details.join(", ")}. Existing batches cannot be overwritten.`,
      });
    }
  }

  return { conflicts };
}

function summarizeOpeningStockRows(normalizedRows) {
  const distinctProducts = new Set(
    normalizedRows.map((r) => r.productName.toLowerCase()),
  );
  const byCategoryMap = new Map();
  const totals = { availableQty: 0, damageQty: 0, displayQty: 0, totalQty: 0 };

  for (const r of normalizedRows) {
    totals.availableQty += r.availableQty;
    totals.damageQty += r.damageQty;
    totals.displayQty += r.displayQty;
    totals.totalQty += r.quantity;

    const catKey = r.category.toLowerCase();
    let catSummary = byCategoryMap.get(catKey);
    if (!catSummary) {
      catSummary = {
        category: r.category,
        productsSet: new Set(),
        batches: 0,
        availableQty: 0,
        damageQty: 0,
        displayQty: 0,
        totalQty: 0,
      };
      byCategoryMap.set(catKey, catSummary);
    }
    catSummary.productsSet.add(r.productName.toLowerCase());
    catSummary.batches += 1;
    catSummary.availableQty += r.availableQty;
    catSummary.damageQty += r.damageQty;
    catSummary.displayQty += r.displayQty;
    catSummary.totalQty += r.quantity;
  }

  const totalsByCategory = Array.from(byCategoryMap.values())
    .map((c) => ({
      category: c.category,
      products: c.productsSet.size,
      batches: c.batches,
      availableQty: c.availableQty,
      damageQty: c.damageQty,
      displayQty: c.displayQty,
      totalQty: c.totalQty,
    }))
    .sort((a, b) => a.category.localeCompare(b.category));

  return {
    totalProducts: distinctProducts.size,
    totalBatches: normalizedRows.length,
    totals,
    totalsByCategory,
  };
}

async function previewOpeningStockImport(db, rawRows) {
  const { normalizedRows, validationErrors } =
    validateAndNormalizeOpeningRows(rawRows);
  const { conflicts } = await detectOpeningStockConflicts(db, normalizedRows, {
    lock: false,
  });
  const summary = summarizeOpeningStockRows(normalizedRows);

  return {
    canImport: validationErrors.length === 0 && conflicts.length === 0 && normalizedRows.length > 0,
    totalRows: Array.isArray(rawRows) ? rawRows.length : 0,
    validRowCount: normalizedRows.length,
    ...summary,
    rows: normalizedRows,
    validationErrors,
    conflicts,
  };
}

async function executeOpeningStockImport(db, rawRows, actor = null) {
  const { normalizedRows, validationErrors } =
    validateAndNormalizeOpeningRows(rawRows);

  if (validationErrors.length > 0) {
    const err = new Error(
      validationErrors[0]?.message || "Opening stock validation failed.",
    );
    err.statusCode = 400;
    err.validationErrors = validationErrors;
    err.conflicts = [];
    throw err;
  }

  return db.withTransaction(async (client) => {
    const { conflicts } = await detectOpeningStockConflicts(
      client,
      normalizedRows,
      { lock: true },
    );

    if (conflicts.length > 0) {
      const err = new Error(
        conflicts[0]?.message || "Opening stock conflicts with existing batches.",
      );
      err.statusCode = 409;
      err.validationErrors = [];
      err.conflicts = conflicts;
      throw err;
    }

    const uniqueProdNames = Array.from(
      new Set(normalizedRows.map((r) => r.productName.toLowerCase())),
    );
    const existingProductsRes = await client.query(
      `SELECT id, name, category FROM products WHERE LOWER(TRIM(name)) = ANY($1::text[])`,
      [uniqueProdNames],
    );
    const productCache = new Map();
    for (const p of existingProductsRes.rows) {
      productCache.set((p.name || "").trim().toLowerCase(), p.id);
    }

    const createdBatches = [];

    for (const row of normalizedRows) {
      const prodKey = row.productName.toLowerCase();
      let resolvedProductId = productCache.get(prodKey) || null;
      if (!resolvedProductId) {
        const prodInsert = await client.query(
          `INSERT INTO products (name, category, status) VALUES ($1, $2, 'Active') RETURNING id`,
          [row.productName, row.category],
        );
        resolvedProductId = prodInsert.rows[0].id;
        productCache.set(prodKey, resolvedProductId);
      }

      const batchInsert = await client.query(
        `INSERT INTO batches
          (product_id, product_name, category, batch_number, supplier, quantity, rate, date, available_qty, damage_qty, display_qty, hold_qty, stock_maintain, is_nil, is_cancelled, is_dead_stock, description, status)
         VALUES ($1, $2, $3, $4, $5, $6, 0, $7::date, $8, $9, $10, 0, 0, $11, $12, FALSE, $13, 'Active')
         RETURNING *`,
        [
          resolvedProductId,
          row.productName,
          row.category,
          row.batchNum,
          row.supplier || null,
          row.quantity,
          row.date,
          row.availableQty,
          row.damageQty,
          row.displayQty,
          row.isNil,
          row.isCancelled,
          row.description || null,
        ],
      );
      const created = batchInsert.rows[0];
      createdBatches.push(created);

      const buckets = [
        { cat: "Available", qty: row.availableQty },
        { cat: "Damage", qty: row.damageQty },
        { cat: "Display", qty: row.displayQty },
      ];
      for (const bucket of buckets) {
        if (bucket.qty > 0) {
          await recordStockMovement(client, {
            movementType: "IN",
            sourceType: "opening_stock",
            sourceId: created.id,
            idempotencyKey: `opening_stock:${created.id}:${bucket.cat}`,
            productId: resolvedProductId,
            batchId: created.id,
            stockCategory: bucket.cat,
            quantity: bucket.qty,
            balanceBefore: 0,
            balanceAfter: bucket.qty,
            effectiveDate: row.date,
            notes: `Opening stock (${row.batchNum}) - ${bucket.cat}`,
            actor,
          });
        }
      }
    }

    const summary = summarizeOpeningStockRows(normalizedRows);
    return {
      success: true,
      importedCount: createdBatches.length,
      ...summary,
      batches: createdBatches,
    };
  });
}

module.exports = {
  parseStrictDate,
  parseStrictIntQty,
  parseStrictBoolean,
  validateAndNormalizeOpeningRows,
  detectOpeningStockConflicts,
  previewOpeningStockImport,
  executeOpeningStockImport,
};
