/**
 * One-time Historical Missing-Product & Batch Recovery Script for Sonaply ERP
 *
 * Usage:
 *   Dry Run (read-only):  node server/recover_missing_stock.js
 *   Apply Recovery:       node server/recover_missing_stock.js --apply
 *
 * Safeguards:
 * - Dry run by default (zero DB writes).
 * - Displays target DB host, port, name, user, and table row counts (never passwords).
 * - Separates Product Master Recovery, Batch Record Recovery, and Stock Quantity Recovery.
 * - Zero-stock placeholders (0/0/0/0/0) are visibility restorations only, not proof of 0 physical stock.
 * - Never groups blank/missing batch numbers under batch "0".
 * - Flags ambiguous/duplicate product matches for Manual Review.
 * - In --apply mode, creates timestamped backup tables BEFORE starting the transaction
 *   (with explicit error reporting if backup creation fails) so backups survive rollback.
 * - Requires typing "RECOVER" to confirm.
 * - Idempotent: never duplicates products/batches, never modifies existing transactions,
 *   never alters existing batch quantities, and never invents positive stock.
 */

const readline = require("readline");
const db = require("./db");

const APPLY_MODE = process.argv.includes("--apply");

function askConfirmation(question) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

const TOTAL_HISTORICAL_PRODUCTS_SQL = `
  SELECT COUNT(DISTINCT norm_name)::int AS total_historical_products
  FROM (
    SELECT LOWER(TRIM(product_name)) AS norm_name FROM purchases WHERE product_name IS NOT NULL AND TRIM(product_name) <> ''
    UNION
    SELECT LOWER(TRIM(product)) AS norm_name FROM sales WHERE product IS NOT NULL AND TRIM(product) <> ''
    UNION
    SELECT LOWER(TRIM(product_name)) AS norm_name FROM sales_returns WHERE product_name IS NOT NULL AND TRIM(product_name) <> ''
    UNION
    SELECT LOWER(TRIM(product_name)) AS norm_name FROM batches WHERE product_name IS NOT NULL AND TRIM(product_name) <> ''
  ) all_hist;
`;

const AUDIT_SQL = `
  WITH active_holds_by_batch AS (
    SELECT
      LOWER(TRIM(product_name)) AS norm_name,
      CASE
        WHEN NULLIF(TRIM(batch_no), '') IS NULL THEN '__MISSING_BATCH__'
        ELSE LOWER(TRIM(batch_no))
      END AS norm_batch,
      COALESCE(SUM(COALESCE(held_qty, quantity, 0)), 0)::bigint AS active_hold_qty
    FROM holds
    WHERE LOWER(COALESCE(status, 'Active')) = 'active'
      AND product_name IS NOT NULL AND TRIM(product_name) <> ''
    GROUP BY
      LOWER(TRIM(product_name)),
      CASE
        WHEN NULLIF(TRIM(batch_no), '') IS NULL THEN '__MISSING_BATCH__'
        ELSE LOWER(TRIM(batch_no))
      END
  ),
  ledger_history AS (
    -- Priority 1: Existing purchases records (adds to available_qty and quantity)
    SELECT
      LOWER(TRIM(product_name)) AS norm_name,
      CASE
        WHEN NULLIF(TRIM(batch_number), '') IS NULL THEN '__MISSING_BATCH__'
        ELSE LOWER(TRIM(batch_number))
      END AS norm_batch,
      NULLIF(TRIM(batch_number), '') AS raw_batch,
      TRIM(product_name) AS product_name,
      NULLIF(TRIM(category), '') AS category,
      NULLIF(TRIM(supplier_name), '') AS supplier,
      NULL::text AS description,
      NULLIF(rate, 0) AS rate,
      date AS tx_date,
      COALESCE(quantity, 0)::bigint AS qty_in,
      0::bigint AS qty_out,
      FALSE AS has_non_available_movement,
      'Purchases' AS source_label,
      1 AS priority
    FROM purchases
    WHERE product_name IS NOT NULL AND TRIM(product_name) <> ''

    UNION ALL

    -- Priority 2: Existing sales records (aligned with deductStock/restoreStock in server/index.js)
    -- POST /api/sales & /api/sales/bulk deduct full ordered_qty at sale creation.
    -- handleCancelChallanGroup & /api/pending-orders/group/:groupKey/cancel restore cancelled challan qty
    -- AND rewrite sales.ordered_qty = actualDelivered + otherActiveQty (or 0 if fully Cancelled).
    -- Therefore, s.ordered_qty already excludes cancelled challan restorations; for status='Cancelled',
    -- only s.delivered_qty (if any partial delivery occurred) remains deducted.
    SELECT
      LOWER(TRIM(s.product)) AS norm_name,
      CASE
        WHEN NULLIF(TRIM(s.batch_no), '') IS NULL THEN '__MISSING_BATCH__'
        ELSE LOWER(TRIM(s.batch_no))
      END AS norm_batch,
      NULLIF(TRIM(s.batch_no), '') AS raw_batch,
      TRIM(s.product) AS product_name,
      NULLIF(TRIM(s.category), '') AS category,
      NULL::text AS supplier,
      NULLIF(TRIM(s.remarks), '') AS description,
      NULLIF(s.rate, 0) AS rate,
      COALESCE(s.order_date, s.estimated_delivery_date, DATE(s.created_at)) AS tx_date,
      0::bigint AS qty_in,
      CASE
        WHEN s.status = 'Cancelled' THEN COALESCE(s.delivered_qty, 0)::bigint
        ELSE COALESCE(s.ordered_qty, 0)::bigint
      END AS qty_out,
      (COALESCE(NULLIF(TRIM(s.stock_category), ''), 'Available') <> 'Available' OR COALESCE(s.damage_qty, 0) > 0) AS has_non_available_movement,
      'Sales' AS source_label,
      2 AS priority
    FROM sales s
    WHERE s.product IS NOT NULL AND TRIM(s.product) <> ''

    UNION ALL

    -- Priority 3: Existing sales_returns records (adds stock back to available_qty via restoreStock)
    SELECT
      LOWER(TRIM(product_name)) AS norm_name,
      CASE
        WHEN NULLIF(TRIM(batch_no), '') IS NULL THEN '__MISSING_BATCH__'
        ELSE LOWER(TRIM(batch_no))
      END AS norm_batch,
      NULLIF(TRIM(batch_no), '') AS raw_batch,
      TRIM(product_name) AS product_name,
      NULL::text AS category,
      NULL::text AS supplier,
      NULLIF(TRIM(notes), '') AS description,
      NULL::numeric AS rate,
      receive_date AS tx_date,
      COALESCE(quantity, 0)::bigint AS qty_in,
      0::bigint AS qty_out,
      FALSE AS has_non_available_movement,
      'Returns' AS source_label,
      3 AS priority
    FROM sales_returns
    WHERE product_name IS NOT NULL AND TRIM(product_name) <> ''
  ),
  product_matches AS (
    SELECT
      LOWER(TRIM(name)) AS norm_name,
      COUNT(*)::int AS exact_match_count,
      MIN(id::text)::uuid AS first_product_id,
      (ARRAY_AGG(category ORDER BY id))[1] AS first_product_category,
      (ARRAY_AGG(status ORDER BY id))[1] AS first_product_status
    FROM products
    WHERE name IS NOT NULL AND TRIM(name) <> ''
    GROUP BY LOWER(TRIM(name))
  ),
  compact_product_matches AS (
    SELECT
      REPLACE(LOWER(TRIM(name)), ' ', '') AS compact_name,
      COUNT(*)::int AS compact_match_count
    FROM products
    WHERE name IS NOT NULL AND TRIM(name) <> ''
    GROUP BY REPLACE(LOWER(TRIM(name)), ' ', '')
  ),
  batch_summary AS (
    SELECT
      LOWER(TRIM(b.product_name)) AS norm_name,
      CASE
        WHEN NULLIF(TRIM(b.batch_number), '') IS NULL THEN '__MISSING_BATCH__'
        ELSE LOWER(TRIM(b.batch_number))
      END AS norm_batch,
      COUNT(*)::int AS batch_count,
      COUNT(*) FILTER (WHERE LOWER(COALESCE(b.status, 'Active')) = 'inactive')::int AS inactive_count,
      COUNT(*) FILTER (
        WHERE b.product_id IS NULL
           OR NOT EXISTS (SELECT 1 FROM products p2 WHERE p2.id = b.product_id)
      )::int AS invalid_product_ref_count,
      COALESCE(SUM(COALESCE(b.available_qty, 0)), 0)::bigint AS existing_available_qty,
      COALESCE(SUM(COALESCE(b.display_qty, 0)), 0)::bigint AS existing_display_qty,
      COALESCE(SUM(COALESCE(b.damage_qty, 0)), 0)::bigint AS existing_damage_qty,
      COALESCE(SUM(COALESCE(b.hold_qty, 0)), 0)::bigint AS existing_hold_qty
    FROM batches b
    WHERE b.product_name IS NOT NULL AND TRIM(b.product_name) <> ''
    GROUP BY
      LOWER(TRIM(b.product_name)),
      CASE
        WHEN NULLIF(TRIM(b.batch_number), '') IS NULL THEN '__MISSING_BATCH__'
        ELSE LOWER(TRIM(b.batch_number))
      END
  ),
  blank_batches_in_db AS (
    SELECT
      LOWER(TRIM(product_name)) AS norm_name,
      COUNT(*)::int AS blank_batch_count
    FROM batches
    WHERE NULLIF(TRIM(batch_number), '') IS NULL
    GROUP BY LOWER(TRIM(product_name))
  ),
  history_grouped AS (
    SELECT
      norm_name,
      norm_batch,
      (ARRAY_AGG(product_name ORDER BY priority ASC, tx_date DESC NULLS LAST))[1] AS product_name,
      (ARRAY_AGG(category ORDER BY CASE WHEN LOWER(TRIM(category)) = 'regular' THEN 2 ELSE 1 END ASC, priority ASC, tx_date DESC NULLS LAST) FILTER (WHERE category IS NOT NULL))[1] AS tx_category,
      (ARRAY_AGG(raw_batch ORDER BY priority ASC, tx_date DESC NULLS LAST) FILTER (WHERE raw_batch IS NOT NULL))[1] AS explicit_batch_number,
      (ARRAY_AGG(supplier ORDER BY priority ASC, tx_date DESC NULLS LAST) FILTER (WHERE supplier IS NOT NULL))[1] AS supplier,
      (ARRAY_AGG(description ORDER BY tx_date DESC NULLS LAST) FILTER (WHERE description IS NOT NULL))[1] AS description,
      COALESCE((ARRAY_AGG(rate ORDER BY priority ASC, tx_date DESC NULLS LAST) FILTER (WHERE rate IS NOT NULL))[1], 0) AS rate,
      COALESCE(MIN(tx_date), CURRENT_DATE) AS original_date,
      STRING_AGG(DISTINCT source_label, ', ' ORDER BY source_label) AS historical_sources,
      SUM(qty_in)::bigint AS total_in,
      SUM(CASE WHEN source_label = 'Returns' THEN qty_in ELSE 0 END)::bigint AS total_returns,
      SUM(qty_out)::bigint AS total_out,
      (SUM(qty_in) - SUM(qty_out))::bigint AS effective_net_qty,
      BOOL_OR(has_non_available_movement) AS has_non_available_movement
    FROM ledger_history
    GROUP BY norm_name, norm_batch
  )
  SELECT
    hg.norm_name,
    hg.norm_batch,
    hg.product_name,
    COALESCE(
      NULLIF(TRIM(pm.first_product_category), ''),
      NULLIF(TRIM(fb.category), ''),
      NULLIF(NULLIF(TRIM(hg.tx_category), ''), 'Regular'),
      ''
    ) AS category,
    hg.explicit_batch_number,
    COALESCE(hg.supplier, NULLIF(TRIM(fb.supplier), ''), '') AS supplier,
    COALESCE(hg.description, NULLIF(TRIM(fb.description), ''), '') AS description,
    COALESCE(NULLIF(hg.rate, 0), fb.rate, 0) AS rate,
    fb.product_code AS product_code,
    COALESCE(fb.stock_maintain, 0) AS stock_maintain,
    COALESCE(fb.is_nil, FALSE) AS is_nil,
    COALESCE(fb.is_cancelled, FALSE) AS is_cancelled,
    COALESCE(fb.is_dead_stock, FALSE) AS is_dead_stock,
    COALESCE(NULLIF(TRIM(fb.status), ''), NULLIF(TRIM(pm.first_product_status), ''), 'Active') AS recovered_status,
    hg.original_date,
    hg.historical_sources,
    hg.total_in,
    hg.total_returns,
    hg.total_out,
    hg.effective_net_qty,
    hg.has_non_available_movement,
    COALESCE(ah.active_hold_qty, 0) AS active_hold_qty,
    COALESCE(pm.exact_match_count, 0) AS matching_product_count,
    COALESCE(cpm.compact_match_count, 0) AS compact_product_count,
    pm.first_product_id AS existing_product_id,
    COALESCE(bs.batch_count, 0) AS existing_batch_count,
    COALESCE(bs.inactive_count, 0) AS inactive_count,
    COALESCE(bs.invalid_product_ref_count, 0) AS invalid_product_ref_count,
    COALESCE(bs.existing_available_qty, 0) AS existing_available_qty,
    COALESCE(bs.existing_display_qty, 0) AS existing_display_qty,
    COALESCE(bs.existing_damage_qty, 0) AS existing_damage_qty,
    COALESCE(bs.existing_hold_qty, 0) AS existing_hold_qty,
    COALESCE(bb.blank_batch_count, 0) AS blank_batch_count_in_db
  FROM history_grouped hg
  LEFT JOIN product_matches pm ON pm.norm_name = hg.norm_name
  LEFT JOIN compact_product_matches cpm ON cpm.compact_name = REPLACE(hg.norm_name, ' ', '')
  LEFT JOIN active_holds_by_batch ah ON ah.norm_name = hg.norm_name AND ah.norm_batch = hg.norm_batch
  LEFT JOIN batch_summary bs ON bs.norm_name = hg.norm_name AND bs.norm_batch = hg.norm_batch
  LEFT JOIN blank_batches_in_db bb ON bb.norm_name = hg.norm_name
  LEFT JOIN LATERAL (
    SELECT product_code, category, supplier, description, rate, stock_maintain, is_nil, is_cancelled, is_dead_stock, status
    FROM batches
    WHERE LOWER(TRIM(product_name)) = hg.norm_name
    ORDER BY date DESC NULLS LAST, id DESC
    LIMIT 1
  ) fb ON TRUE
  WHERE COALESCE(bs.batch_count, 0) = 0
     OR COALESCE(bs.batch_count, 0) > 1
     OR bs.inactive_count = bs.batch_count
     OR COALESCE(bs.invalid_product_ref_count, 0) > 0
     OR COALESCE(pm.exact_match_count, 0) = 0
     OR COALESCE(pm.exact_match_count, 0) > 1
     OR COALESCE(cpm.compact_match_count, 0) > COALESCE(pm.exact_match_count, 0)
  ORDER BY hg.product_name ASC, hg.norm_batch ASC;
`;

function classifyCandidate(row) {
  const exactMatches = Number(row.matching_product_count || 0);
  const compactMatches = Number(row.compact_product_count || 0);
  const isAmbiguousProduct =
    exactMatches > 1 || compactMatches > exactMatches;
  const productExists = exactMatches === 1 && !isAmbiguousProduct;

  const batchCount = Number(row.existing_batch_count || 0);
  const batchExists = batchCount > 0;
  const hasDuplicateBatches = batchCount > 1;
  const hasInvalidProductRef = Number(row.invalid_product_ref_count || 0) > 0;
  const isInactiveBatch =
    batchExists &&
    Number(row.inactive_count || 0) === batchCount;
  const isMissingBatchNumber = row.norm_batch === "__MISSING_BATCH__";
  const hasBlankBatchInDb = Number(row.blank_batch_count_in_db || 0) > 0;

  // 1. Product Master Recovery (independent of batch creation)
  let productRecovery = "Eligible";
  if (isAmbiguousProduct) {
    productRecovery = "Manual Review";
  } else if (productExists) {
    productRecovery = "Already Exists";
  }

  // 2. Batch Record Recovery (independent of product recovery)
  let batchRecovery = "Eligible";
  if (hasDuplicateBatches) {
    batchRecovery = "Manual Review";
  } else if (batchExists) {
    batchRecovery = "Already Exists";
  } else if (isAmbiguousProduct || isMissingBatchNumber || hasBlankBatchInDb) {
    batchRecovery = "Manual Review";
  }

  // 3. Stock Quantity Recovery
  // Zero-stock placeholders (0/0/0/0/0) are visibility restorations only, NOT proof
  // that physical stock is zero. Deleted purchases, opening stock, manual adjustments,
  // holds, display, and damage movements cannot be reconstructed reliably from surviving rows.
  let quantityRecovery = "Not Applicable";
  if (batchRecovery === "Eligible" || (!batchExists && batchRecovery === "Manual Review")) {
    quantityRecovery = "Uncertain";
  }

  const actions = [];
  if (productRecovery === "Eligible") actions.push("Create Product");
  else if (productRecovery === "Manual Review") actions.push("Review Ambiguous Product");

  if (hasDuplicateBatches) {
    actions.push(`Manual Review Duplicate Batches (${batchCount} rows)`);
  } else if (batchRecovery === "Eligible") {
    const soldQty = Math.max(0, Number(row.total_out || 0) - Number(row.total_returns || 0));
    const holdQty = Number(row.active_hold_qty || 0);
    actions.push(`Create Placeholder Batch (Avail:0, Sold:${soldQty}, Hold:${holdQty})`);
  } else if (batchRecovery === "Manual Review") {
    if (isMissingBatchNumber) actions.push("Manual Review Batch (Missing Batch No)");
    else if (hasBlankBatchInDb) actions.push("Manual Review Batch (Blank Batch in DB)");
    else actions.push("Manual Review Batch (Ambiguous Product)");
  }

  if (isInactiveBatch) {
    actions.push("Review Inactive Batch Status (Do Not Auto-Activate)");
  }
  if (batchExists && hasInvalidProductRef) {
    actions.push(
      isAmbiguousProduct
        ? "Manual Review Invalid Batch product_id"
        : "Link Existing Batch product_id"
    );
  }
  if (quantityRecovery === "Uncertain") actions.push("Verify Physical Stock Manually");

  const existingStockSummary = batchExists
    ? `Avail:${row.existing_available_qty} Disp:${row.existing_display_qty} Dmg:${row.existing_damage_qty} Hold:${row.existing_hold_qty}`
    : Number(row.active_hold_qty || 0) > 0
      ? `Missing (Active Holds: ${row.active_hold_qty})`
      : "Missing";

  return {
    productExists: isAmbiguousProduct
      ? `Ambiguous (${exactMatches || compactMatches})`
      : productExists
        ? "Yes"
        : "No",
    batchExists: hasDuplicateBatches
      ? `Yes (Duplicate: ${batchCount})`
      : isInactiveBatch
        ? "Yes (Inactive)"
        : batchExists
          ? "Yes"
          : "No",
    existingStockSummary,
    productRecovery,
    batchRecovery,
    quantityRecovery,
    isInactiveBatch,
    hasDuplicateBatches,
    hasInvalidProductRef,
    shouldCreateProduct: productRecovery === "Eligible",
    shouldCreateBatch: batchRecovery === "Eligible",
    shouldLinkExistingBatchProductId:
      batchExists && !hasDuplicateBatches && hasInvalidProductRef && !isAmbiguousProduct,
    proposedAction: actions.join(" + ") || "No Action",
  };
}

async function printTargetDatabaseVerification() {
  const [connRes, countsRes] = await Promise.all([
    db.query(
      "SELECT current_database() AS db_name, current_user AS db_user, inet_server_port() AS server_port"
    ),
    db.query(`
      SELECT
        (SELECT COUNT(*)::int FROM products) AS total_products,
        (SELECT COUNT(*)::int FROM batches) AS total_batches,
        (SELECT COUNT(*)::int FROM purchases) AS total_purchases,
        (SELECT COUNT(*)::int FROM sales) AS total_sales,
        (SELECT COUNT(*)::int FROM sales_returns) AS total_sales_returns
    `),
  ]);

  const conn = connRes.rows[0] || {};
  const cnt = countsRes.rows[0] || {};

  console.log("=== Target Database Verification ===");
  console.log(`  Database Name       : ${conn.db_name || process.env.DB_NAME || "unknown"}`);
  console.log(`  Host (env)          : ${process.env.DB_HOST || "localhost"}`);
  console.log(`  Port                : ${conn.server_port || process.env.DB_PORT || 5432}`);
  console.log(`  User                : ${conn.db_user || process.env.DB_USER || "unknown"}`);
  console.log(`  Total products      : ${cnt.total_products}`);
  console.log(`  Total batches       : ${cnt.total_batches}`);
  console.log(`  Total purchases     : ${cnt.total_purchases}`);
  console.log(`  Total sales         : ${cnt.total_sales}`);
  console.log(`  Total sales returns : ${cnt.total_sales_returns}`);
  console.log("");
}

async function createBackupTables(stamp) {
  const backupProductsTable = `backup_products_${stamp}`;
  const backupBatchesTable = `backup_batches_${stamp}`;

  try {
    await db.query(`CREATE TABLE ${backupProductsTable} AS TABLE products`);
  } catch (err) {
    throw new Error(`Failed creating products backup (${backupProductsTable}): ${err.message}`);
  }

  try {
    await db.query(`CREATE TABLE ${backupBatchesTable} AS TABLE batches`);
  } catch (err) {
    throw new Error(
      `Products backup created (${backupProductsTable}), but batches backup (${backupBatchesTable}) failed: ${err.message}`
    );
  }

  return { backupProductsTable, backupBatchesTable };
}

async function run() {
  console.log(
    `\n=== Sonaply Historical Stock Recovery (${APPLY_MODE ? "APPLY MODE" : "DRY RUN"}) ===\n`
  );

  await printTargetDatabaseVerification();

  const totalProdRes = await db.query(TOTAL_HISTORICAL_PRODUCTS_SQL);
  const totalHistoricalProducts = totalProdRes.rows[0]?.total_historical_products || 0;

  const auditRes = await db.query(AUDIT_SQL);
  const candidates = auditRes.rows;

  const missingProductKeys = new Set();
  const eligibleProductKeys = new Set();
  let missingBatchCount = 0;
  let inactiveBatchCount = 0;
  let eligibleBatchCount = 0;
  let uncertainQtyCount = 0;

  const reportRows = candidates.map((row) => {
    const c = classifyCandidate(row);

    if (c.productExists === "No") missingProductKeys.add(row.norm_name);
    if (c.productRecovery === "Eligible") eligibleProductKeys.add(row.norm_name);
    if (c.batchExists === "No") missingBatchCount++;
    if (c.isInactiveBatch) inactiveBatchCount++;
    if (c.batchRecovery === "Eligible") eligibleBatchCount++;
    if (c.quantityRecovery === "Uncertain") uncertainQtyCount++;

    return {
      "Product Name": row.product_name,
      Category: row.category,
      "Batch Number":
        row.norm_batch === "__MISSING_BATCH__"
          ? "(missing - manual review)"
          : row.explicit_batch_number,
      "Product Exists": c.productExists,
      "Batch Exists": c.batchExists,
      "Existing Stock / Holds": c.existingStockSummary,
      "Historical Sources": row.historical_sources,
      "Product Master Recovery": c.productRecovery,
      "Batch Recovery": c.batchRecovery,
      "Quantity Recovery": c.quantityRecovery,
      "Proposed Action": c.proposedAction,
    };
  });

  if (reportRows.length > 0) {
    console.table(reportRows);
  } else {
    console.log("No missing, ambiguous, or inactive batch candidates found.\n");
  }

  console.log("=== Recovery Summary ===");
  console.log(`  Total historical products              : ${totalHistoricalProducts}`);
  console.log(`  Missing products                       : ${missingProductKeys.size}`);
  console.log(`  Missing batches                        : ${missingBatchCount}`);
  console.log(`  Existing inactive batches              : ${inactiveBatchCount}`);
  console.log(`  Products eligible for restoration      : ${eligibleProductKeys.size}`);
  console.log(`  Batches eligible for restoration       : ${eligibleBatchCount}`);
  console.log(`  Quantity requiring manual verification : ${uncertainQtyCount}\n`);

  if (!APPLY_MODE) {
    console.log("DRY RUN complete. No database changes were made.");
    console.log("Verify the target database and report above before running:");
    console.log("  node server/recover_missing_stock.js --apply");
    process.exit(0);
  }

  if (
    eligibleProductKeys.size === 0 &&
    eligibleBatchCount === 0 &&
    !candidates.some((r) => classifyCandidate(r).shouldLinkExistingBatchProductId)
  ) {
    console.log("No eligible products or batches to restore. Exiting without changes.");
    process.exit(0);
  }

  const answer = await askConfirmation(
    'Confirm target database above and type "RECOVER" to create backups and apply restoration: '
  );
  if (answer !== "RECOVER") {
    console.log("Aborted by user. No database changes were made.");
    process.exit(0);
  }

  // Create backup tables BEFORE starting the recovery transaction so they survive rollback
  const stamp = new Date().toISOString().replace(/[-:T.]/g, "").slice(0, 14);
  const { backupProductsTable, backupBatchesTable } = await createBackupTables(stamp);
  console.log(`Created pre-transaction backup tables: ${backupProductsTable}, ${backupBatchesTable}`);

  const appliedReport = [];

  await db.withTransaction(async (client) => {
    const txAuditRes = await client.query(AUDIT_SQL);

    for (const row of txAuditRes.rows) {
      const c = classifyCandidate(row);
      let productId = row.existing_product_id || null;
      let productResult = c.productRecovery;
      let batchResult = c.batchRecovery;

      if (c.shouldCreateProduct) {
        const existingProd = await client.query(
          "SELECT id FROM products WHERE LOWER(TRIM(name)) = LOWER(TRIM($1))",
          [row.product_name]
        );
        const compactProd = await client.query(
          "SELECT id FROM products WHERE REPLACE(LOWER(TRIM(name)), ' ', '') = REPLACE(LOWER(TRIM($1)), ' ', '')",
          [row.product_name]
        );
        if (existingProd.rows.length > 1 || compactProd.rows.length > existingProd.rows.length) {
          productId = null;
          productResult = "Manual Review (Ambiguous)";
        } else if (existingProd.rows.length === 1) {
          productId = existingProd.rows[0].id;
          productResult = "Already Exists";
        } else {
          const insProd = await client.query(
            `INSERT INTO products (name, category, status)
             VALUES ($1, $2, 'Active')
             RETURNING id`,
            [row.product_name, row.category ?? ""]
          );
          productId = insProd.rows[0].id;
          productResult = "Product Created";
        }
      }

      if (
        c.shouldCreateBatch &&
        row.norm_batch !== "__MISSING_BATCH__" &&
        row.explicit_batch_number &&
        productId
      ) {
        const existingBatch = await client.query(
          `SELECT id FROM batches
           WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($1))
             AND LOWER(TRIM(COALESCE(batch_number, ''))) = LOWER($2)
           LIMIT 1`,
          [row.product_name, row.norm_batch]
        );
        const soldQty = Math.max(
          0,
          Number(row.total_out || 0) - Number(row.total_returns || 0)
        );
        const holdQty = Number(row.active_hold_qty || 0);
        const batchQuantity = soldQty + holdQty;

        if (existingBatch.rows.length === 0) {
          await client.query(
            `INSERT INTO batches (
              product_id, product_code, product_name, category, batch_number,
              supplier, quantity, rate, date, available_qty,
              damage_qty, display_qty, hold_qty, stock_maintain,
              is_nil, is_cancelled, is_dead_stock, description, status
            ) VALUES (
              $1, $2, $3, $4, $5,
              $6, $7, $8, $9, 0,
              0, 0, $10, $11,
              $12, $13, $14, $15, $16
            )`,
            [
              productId,
              row.product_code || null,
              row.product_name,
              row.category ?? "",
              row.explicit_batch_number,
              row.supplier || "",
              batchQuantity,
              Number(row.rate || 0),
              row.original_date,
              holdQty,
              Number(row.stock_maintain || 0),
              Boolean(row.is_nil),
              Boolean(row.is_cancelled),
              Boolean(row.is_dead_stock),
              row.description || "",
              row.recovered_status || "Active",
            ]
          );
          batchResult = `Batch Created (Avail:0, Sold:${soldQty}, Hold:${holdQty})`;
        } else {
          batchResult = "Already Exists";
        }
      } else if (c.shouldLinkExistingBatchProductId && productId) {
        await client.query(
          `UPDATE batches
           SET product_id = $1
           WHERE LOWER(TRIM(product_name)) = LOWER(TRIM($2))
             AND LOWER(TRIM(COALESCE(batch_number, ''))) = LOWER($3)
             AND (
               product_id IS NULL
               OR NOT EXISTS (SELECT 1 FROM products p2 WHERE p2.id = batches.product_id)
             )`,
          [productId, row.product_name, row.norm_batch]
        );
        batchResult = "Linked Existing Batch product_id";
      }

      appliedReport.push({
        "Product Name": row.product_name,
        Category: row.category,
        "Batch Number":
          row.norm_batch === "__MISSING_BATCH__" ? "(missing)" : row.explicit_batch_number,
        "Product Master Recovery": productResult,
        "Batch Recovery": batchResult,
        "Quantity Recovery": c.quantityRecovery,
      });
    }
  });

  console.log("\n=== Applied Recovery Report ===");
  console.table(appliedReport);
  console.log(
    `Recovery committed successfully. Backups: ${backupProductsTable}, ${backupBatchesTable}\n`
  );
  process.exit(0);
}

run().catch((err) => {
  console.error("Recovery failed (transaction rolled back; any created backup tables preserved):", err);
  process.exit(1);
});
