const db = require("./db");

function getIstDateString(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (isNaN(d.getTime())) return getIstDateString(new Date());
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

function isBatchSpecified(b) {
  if (b === undefined || b !== null) {
    if (b === undefined || b === null) return false;
  }
  const str = String(b ?? "").trim();
  if (
    str === "" ||
    str.toLowerCase() === "null" ||
    str.toLowerCase() === "undefined"
  ) {
    return false;
  }
  return true;
}

function getStockColumn(stockCategory) {
  if (stockCategory === "Damage") return "damage_qty";
  if (stockCategory === "Display") return "display_qty";
  if (stockCategory === "Hold") return "hold_qty";
  return "available_qty";
}

function normalizeStockCategory(stockCategory) {
  if (stockCategory === "Damage") return "Damage";
  if (stockCategory === "Display") return "Display";
  if (stockCategory === "Hold") return "Hold";
  return "Available";
}

/**
 * Checks whether an idempotency prefix/key already has recorded stock_movements.
 */
async function hasRecordedMovement(q, idempotencyKey) {
  if (!idempotencyKey) return false;
  const res = await q.query(
    `SELECT 1 FROM stock_movements WHERE idempotency_key = $1 LIMIT 1`,
    [idempotencyKey],
  );
  return res.rows.length > 0;
}

/**
 * Inserts one immutable ledger entry for a single batch delta inside the caller's transaction.
 */
async function recordStockMovement(q, entry) {
  const qty = Number(entry.quantity || 0);
  if (qty <= 0 || !entry.batchId) return;

  await q.query(
    `INSERT INTO stock_movements
      (movement_type, source_type, source_id, idempotency_key, product_id, batch_id, stock_category, quantity, balance_before, balance_after, effective_date, notes, actor_id, actor_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11::date, CURRENT_DATE), $12, $13, $14)`,
    [
      entry.movementType,
      entry.sourceType || "manual_adjustment",
      entry.sourceId != null ? String(entry.sourceId) : null,
      entry.idempotencyKey || null,
      entry.productId || null,
      entry.batchId,
      normalizeStockCategory(entry.stockCategory),
      qty,
      Number(entry.balanceBefore || 0),
      Number(entry.balanceAfter || 0),
      entry.effectiveDate ? String(entry.effectiveDate).slice(0, 10) : getIstDateString(),
      entry.notes || null,
      entry.actor?.userId || null,
      entry.actor?.username || null,
    ],
  );
}

/**
 * Resolves negative stock by shifting surplus balances across lots that share
 * the exact (product_name, batch_number) identity, locking donor and recipient lots FOR UPDATE.
 */
async function resolveNegativeStock(productName, client = null, movementContext = null) {
  const q = client || db;
  const cleanProduct = (productName || "").trim();
  if (!cleanProduct) return;
  const cols = [
    { col: "available_qty", cat: "Available" },
    { col: "display_qty", cat: "Display" },
    { col: "damage_qty", cat: "Damage" },
  ];

  for (const { col, cat } of cols) {
    const negativeBatches = await q.query(
      `SELECT id, product_id, batch_number, "${col}" FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1)) AND "${col}" < 0 ORDER BY date ASC, id ASC FOR UPDATE`,
      [cleanProduct],
    );

    if (negativeBatches.rows.length === 0) continue;

    for (const negBatch of negativeBatches.rows) {
      let currentNegBal = Number(negBatch[col] || 0);
      let needed = Math.abs(currentNegBal);
      if (needed <= 0) continue;

      const cleanBNo = (negBatch.batch_number || "0").trim();
      const positiveBatches = await q.query(
        `SELECT id, product_id, "${col}" FROM batches
         WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))
           AND "${col}" > 0
           AND id != $2
           AND LOWER(TRIM(COALESCE(NULLIF(batch_number, ''), '0'))) = LOWER(TRIM(COALESCE(NULLIF($3, ''), '0')))
         ORDER BY date ASC, id ASC
         FOR UPDATE`,
        [cleanProduct, negBatch.id, cleanBNo],
      );

      for (const posBatch of positiveBatches.rows) {
        if (needed <= 0) break;
        const posBefore = Number(posBatch[col] || 0);
        const transfer = Math.min(needed, posBefore);

        if (transfer > 0) {
          const posAfter = posBefore - transfer;
          const negBefore = currentNegBal;
          const negAfter = negBefore + transfer;

          await q.query(
            `UPDATE batches SET "${col}" = "${col}" - $1 WHERE id = $2`,
            [transfer, posBatch.id],
          );
          await q.query(
            `UPDATE batches SET "${col}" = "${col}" + $1 WHERE id = $2`,
            [transfer, negBatch.id],
          );

          await recordStockMovement(q, {
            movementType: "OUT",
            sourceType: "batch_transfer",
            sourceId: movementContext?.sourceId || negBatch.id,
            productId: posBatch.product_id || negBatch.product_id || null,
            batchId: posBatch.id,
            stockCategory: cat,
            quantity: transfer,
            balanceBefore: posBefore,
            balanceAfter: posAfter,
            effectiveDate: movementContext?.effectiveDate || null,
            notes: `Negative-stock rebalance to batch ${negBatch.id}`,
            actor: movementContext?.actor || null,
          });
          await recordStockMovement(q, {
            movementType: "IN",
            sourceType: "batch_transfer",
            sourceId: movementContext?.sourceId || posBatch.id,
            productId: negBatch.product_id || posBatch.product_id || null,
            batchId: negBatch.id,
            stockCategory: cat,
            quantity: transfer,
            balanceBefore: negBefore,
            balanceAfter: negAfter,
            effectiveDate: movementContext?.effectiveDate || null,
            notes: `Negative-stock rebalance from batch ${posBatch.id}`,
            actor: movementContext?.actor || null,
          });

          currentNegBal = negAfter;
          needed -= transfer;
        }
      }
    }
  }
}

/**
 * Deducts stock FIFO across locked batches (allowing intentional negative balance on available_qty)
 * and records immutable OUT movements inside the caller's transaction.
 */
async function deductStock(
  productName,
  batchNo,
  quantityToDeduct,
  stockCategory,
  client = null,
  movementContext = null,
) {
  const q = client || db;
  const qty = Number(quantityToDeduct || 0);
  const cleanProduct = (productName || "").trim();
  const specified = isBatchSpecified(batchNo);
  const cleanBatch = specified ? String(batchNo).trim() : null;

  if (qty <= 0 || !cleanProduct) return cleanBatch;

  const updateCol = getStockColumn(stockCategory);
  const normCat = normalizeStockCategory(stockCategory);

  let batchesResult;
  if (movementContext?.batchId) {
    batchesResult = await q.query(
      `SELECT id, product_id, batch_number, "${updateCol}" FROM batches WHERE id = $1 FOR UPDATE`,
      [movementContext.batchId],
    );
  }
  if (!batchesResult || batchesResult.rows.length === 0) {
    let bQuery = `SELECT id, product_id, batch_number, "${updateCol}" FROM batches WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))`;
    const bParams = [cleanProduct];
    if (specified) {
      bQuery += " AND LOWER(TRIM(batch_number)) = LOWER(TRIM($2))";
      bParams.push(cleanBatch);
    }
    bQuery += " ORDER BY date ASC, id ASC FOR UPDATE";
    batchesResult = await q.query(bQuery, bParams);
  }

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

  let remainingToSell = qty;
  let lastBatchNo = cleanBatch;
  const perBatchDeducted = new Map();

  for (const b of batchesResult.rows) {
    if (remainingToSell <= 0) break;
    const availableInBatch = Number(b[updateCol] || 0);
    const canDeduct = Math.min(remainingToSell, availableInBatch);
    if (canDeduct > 0) {
      const before = availableInBatch;
      const after = before - canDeduct;
      await q.query(
        `UPDATE batches SET "${updateCol}" = "${updateCol}" - $1 WHERE id = $2`,
        [canDeduct, b.id],
      );
      b[updateCol] = after;
      perBatchDeducted.set(b.id, {
        batch: b,
        qty: (perBatchDeducted.get(b.id)?.qty || 0) + canDeduct,
        before,
        after,
      });
      remainingToSell -= canDeduct;
    }
    lastBatchNo = b.batch_number;
  }

  // Intentional negative stock: deduct deficit from designated first matching batch
  if (remainingToSell > 0) {
    const existingBatch = batchesResult.rows[0];
    if (existingBatch) {
      const before = Number(existingBatch[updateCol] || 0);
      const after = before - remainingToSell;
      await q.query(
        `UPDATE batches SET "${updateCol}" = "${updateCol}" - $1 WHERE id = $2`,
        [remainingToSell, existingBatch.id],
      );
      existingBatch[updateCol] = after;
      const prev = perBatchDeducted.get(existingBatch.id);
      perBatchDeducted.set(existingBatch.id, {
        batch: existingBatch,
        qty: (prev?.qty || 0) + remainingToSell,
        before: prev ? prev.before : before,
        after,
      });
      lastBatchNo = existingBatch.batch_number;
    }
  }

  if (movementContext && movementContext.skipMovement !== true) {
    let partIdx = 0;
    for (const [bId, info] of perBatchDeducted.entries()) {
      partIdx += 1;
      const idemKey = movementContext.idempotencyPrefix
        ? `${movementContext.idempotencyPrefix}:${bId}:${partIdx}`
        : null;
      await recordStockMovement(q, {
        movementType: "OUT",
        sourceType: movementContext.sourceType || "sale_create",
        sourceId: movementContext.sourceId || null,
        idempotencyKey: idemKey,
        productId: info.batch.product_id || movementContext.productId || null,
        batchId: bId,
        stockCategory: normCat,
        quantity: info.qty,
        balanceBefore: info.before,
        balanceAfter: info.after,
        effectiveDate: movementContext.effectiveDate || null,
        notes: movementContext.notes || null,
        actor: movementContext.actor || null,
      });
    }
  }

  return lastBatchNo || cleanBatch || null;
}

/**
 * Restores stock back to matching locked batch(es) (preferring batch_id, then exact name+batch,
 * then batch_rename_history) and records immutable idempotent IN movements inside the TX.
 */
async function restoreStock(
  productName,
  batchNo,
  quantityToRestore,
  stockCategory,
  client = null,
  movementContext = null,
) {
  const q = client || db;
  const qty = Number(quantityToRestore || 0);
  const cleanProduct = (productName || "").trim();
  const cleanBatch = (batchNo || "0").trim();
  if (qty <= 0 || !cleanProduct) return { restoredQty: 0, alreadyRestored: false };

  const updateCol = getStockColumn(stockCategory);
  const normCat = normalizeStockCategory(stockCategory);

  if (movementContext?.idempotencyPrefix) {
    const checkExisting = await q.query(
      `SELECT 1 FROM stock_movements WHERE idempotency_key LIKE $1 LIMIT 1`,
      [`${movementContext.idempotencyPrefix}:%`],
    );
    if (checkExisting.rows.length > 0) {
      return { restoredQty: 0, alreadyRestored: true };
    }
  }

  // 1. Prefer explicit permanent batch_id if provided
  let checkBatch = { rows: [] };
  if (movementContext?.batchId) {
    checkBatch = await q.query(
      `SELECT id, product_id, quantity, "${updateCol}" FROM batches WHERE id = $1 FOR UPDATE`,
      [movementContext.batchId],
    );
  }

  // 2. Next match by product_name + normalized batch_number
  if (checkBatch.rows.length === 0) {
    checkBatch = await q.query(
      `SELECT id, product_id, quantity, "${updateCol}" FROM batches
       WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))
         AND LOWER(TRIM(COALESCE(NULLIF(batch_number, ''), '0'))) = LOWER(TRIM(COALESCE(NULLIF($2, ''), '0')))
       ORDER BY date ASC, id ASC
       FOR UPDATE`,
      [cleanProduct, cleanBatch],
    );
  }

  // 3. Next follow batch_rename_history if batch was renamed after challan/sale creation
  if (checkBatch.rows.length === 0) {
    const renameRes = await q.query(
      `SELECT b.id, b.product_id, b.quantity, b."${updateCol}"
       FROM batch_rename_history brh
       JOIN batches b ON b.id = brh.batch_id
       WHERE LOWER(TRIM(b.product_name)) = LOWER(TRIM($1))
         AND LOWER(TRIM(brh.old_batch_number)) = LOWER(TRIM(COALESCE(NULLIF($2, ''), '0')))
       ORDER BY brh.changed_at DESC
       LIMIT 1
       FOR UPDATE OF b`,
      [cleanProduct, cleanBatch],
    );
    if (renameRes.rows.length > 0) {
      checkBatch = renameRes;
    }
  }

  const perBatchRestored = [];

  if (checkBatch.rows.length === 1) {
    const target = checkBatch.rows[0];
    const before = Number(target[updateCol] || 0);
    const after = before + qty;
    await q.query(
      `UPDATE batches SET "${updateCol}" = "${updateCol}" + $1 WHERE id = $2`,
      [qty, target.id],
    );
    perBatchRestored.push({ batch: target, qty, before, after });
  } else if (checkBatch.rows.length > 1) {
    let remainingToRestore = qty;
    const reversedLots = [...checkBatch.rows].reverse();
    const lotAdds = new Map();
    for (const b of reversedLots) {
      if (remainingToRestore <= 0) break;
      const initialQty = Number(b.quantity || 0);
      const currentQty = Number(b[updateCol] || 0);
      const deficit = Math.max(0, initialQty - currentQty);
      if (deficit > 0) {
        const canRestore = Math.min(remainingToRestore, deficit);
        const before = currentQty;
        const after = before + canRestore;
        await q.query(
          `UPDATE batches SET "${updateCol}" = "${updateCol}" + $1 WHERE id = $2`,
          [canRestore, b.id],
        );
        b[updateCol] = after;
        lotAdds.set(b.id, { batch: b, qty: canRestore, before, after });
        remainingToRestore -= canRestore;
      }
    }
    if (remainingToRestore > 0) {
      const targetLot = reversedLots[0];
      const currentNow = Number(targetLot[updateCol] || 0);
      const after = currentNow + remainingToRestore;
      await q.query(
        `UPDATE batches SET "${updateCol}" = "${updateCol}" + $1 WHERE id = $2`,
        [remainingToRestore, targetLot.id],
      );
      const prev = lotAdds.get(targetLot.id);
      lotAdds.set(targetLot.id, {
        batch: targetLot,
        qty: (prev?.qty || 0) + remainingToRestore,
        before: prev ? prev.before : currentNow,
        after,
      });
    }
    for (const info of lotAdds.values()) {
      perBatchRestored.push(info);
    }
  } else {
    // No matching batch or rename history exists (legacy deleted batch):
    // link to resolved/created product_id rather than creating an orphan product_id = NULL batch.
    const prodRes = await q.query(
      `SELECT id, category FROM products WHERE LOWER(TRIM(name)) = LOWER(TRIM($1)) ORDER BY id ASC LIMIT 1`,
      [cleanProduct],
    );
    let resolvedProductId = prodRes.rows[0]?.id || movementContext?.productId || null;
    const category = prodRes.rows[0]?.category || "Other";
    if (!resolvedProductId) {
      const insProd = await q.query(
        `INSERT INTO products (name, category, status) VALUES ($1, $2, 'Active') RETURNING id`,
        [cleanProduct, category],
      );
      resolvedProductId = insProd.rows[0]?.id || null;
    }
    const insBatch = await q.query(
      `INSERT INTO batches (product_id, product_name, category, batch_number, quantity, "${updateCol}", date)
       VALUES ($1, $2, $3, $4, 0, $5, CURRENT_DATE)
       RETURNING id, product_id`,
      [resolvedProductId, cleanProduct, category, cleanBatch || "0", qty],
    );
    perBatchRestored.push({
      batch: insBatch.rows[0],
      qty,
      before: 0,
      after: qty,
    });
  }

  if (movementContext && movementContext.skipMovement !== true) {
    let partIdx = 0;
    for (const info of perBatchRestored) {
      partIdx += 1;
      const idemKey = movementContext.idempotencyPrefix
        ? `${movementContext.idempotencyPrefix}:${info.batch.id}:${partIdx}`
        : null;
      await recordStockMovement(q, {
        movementType: "IN",
        sourceType: movementContext.sourceType || "challan_cancel_restore",
        sourceId: movementContext.sourceId || null,
        idempotencyKey: idemKey,
        productId: info.batch.product_id || movementContext.productId || null,
        batchId: info.batch.id,
        stockCategory: normCat,
        quantity: info.qty,
        balanceBefore: info.before,
        balanceAfter: info.after,
        effectiveDate: movementContext.effectiveDate || null,
        notes: movementContext.notes || null,
        actor: movementContext.actor || null,
      });
    }
  }

  await resolveNegativeStock(cleanProduct, client, movementContext);
  return { restoredQty: qty, alreadyRestored: false };
}

module.exports = {
  getIstDateString,
  isBatchSpecified,
  getStockColumn,
  normalizeStockCategory,
  hasRecordedMovement,
  recordStockMovement,
  resolveNegativeStock,
  deductStock,
  restoreStock,
};
