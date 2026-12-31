import { Fragment, useState, useEffect, useMemo, useRef } from "react";
import {
  getSales,
  getPurchases,
  getBatches,
  exportCSV,
  deleteSale,
  deletePurchase,
  updateBatch,
  deleteBatch,
  getSalesReturns,
  getChallans,
  getDailyExportLedger,
  getDailyExportLedgerTransactions,
  StockBatch,
  Sale,
  Purchase,
  SaleReturn,
  Challan,
  getLocalDateString,
  CATEGORIES,
} from "@/lib/store";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Download,
  Search,
  RefreshCw,
  Layers,
  Eye,
  Trash2,
  Filter,
  ChevronDown,
  ChevronUp,
  AlertTriangle,
} from "lucide-react";
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";

interface LedgerTransaction {
  id: string;
  date: string;
  type: "Addition" | "Subtraction";
  qty: number;
  description: string;
  source:
    | "purchase"
    | "opening_stock"
    | "batch"
    | "sale"
    | "sale_cancel"
    | "sales_return"
    | "challan_cancel"
    | "delivered_challan"
    | "adjustment";
  batchId?: string | null;
  batchNo?: string;
  productId?: string | null;
  productName?: string;
  stockCategory?: string;
  isNil?: boolean;
  isCancelled?: boolean;
  isDeadStock?: boolean;
}

export interface MovementSummaryEntry {
  batchId?: string | null;
  batchNo: string;
  stockCategory: string;
  addQty: number;
  subQty: number;
}

export interface LedgerItem {
  productId?: string | null;
  batchId?: string | null;
  productName: string;
  batchNo?: string;
  batchCount?: number;
  batchNumbers?: string[];
  movementSummary?: MovementSummaryEntry[];
  category: string;
  isDeadStock: boolean;
  isNil: boolean;
  isCancelled: boolean;
  isUnresolved?: boolean;
  historicalCategoriesAvailable?: boolean;
  currentAvailable: number;
  openingStock: number;
  closingStockAtEnd: number;
  closingAvailableAtEnd: number;
  closingHoldAtEnd: number;
  totalAdditions: number;
  totalSubtractions: number;
  purchasedQty?: number;
  openingStockQty?: number;
  salesReturnQty?: number;
  cancelRestoredQty?: number;
  salesQty?: number;
  manualAddedQty?: number;
  manualDeductedQty?: number;
  otherAdjustmentAddQty?: number;
  otherAdjustmentSubQty?: number;
  currentDisplay?: number;
  currentDamage?: number;
  netChange: number;
  expectedClosing: number;
  isMismatch: boolean;
  discrepancy: number;
  sequence: string;
  details: string;
  transactions: LedgerTransaction[];
}

const formatDateDDMMYYYY = (dateStr: string) => {
  if (!dateStr) return "";
  const parts = dateStr.slice(0, 10).split("-");
  if (parts.length === 3 && parts[0].length === 4) {
    const [year, month, day] = parts;
    return `${day}-${month}-${year}`;
  }
  try {
    const d = new Date(dateStr);
    if (!isNaN(d.getTime())) {
      const day = String(d.getDate()).padStart(2, "0");
      const month = String(d.getMonth() + 1).padStart(2, "0");
      const year = d.getFullYear();
      return `${day}-${month}-${year}`;
    }
  } catch (e) {}
  return dateStr;
};

/**
 * Safely extracts YYYY-MM-DD in local time from any date, timestamp, or string
 * ensuring full 24-hour inclusion (including transactions at 11:00 PM).
 */
const extractDateOnly = (val: any): string => {
  if (!val) return "";
  if (val instanceof Date) {
    return getLocalDateString(val);
  }
  const str = String(val).trim();
  if (!str) return "";

  // If ISO string with timezone or time (e.g. 2026-09-25T23:00:00 or with Z)
  if (str.includes("T")) {
    try {
      const d = new Date(str);
      if (!isNaN(d.getTime())) {
        return getLocalDateString(d);
      }
    } catch (e) {}
  }

  // If format is YYYY-MM-DD (e.g. "2026-09-25" or "2026-09-25 23:00:00")
  const ymdMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (ymdMatch) {
    return `${ymdMatch[1]}-${ymdMatch[2]}-${ymdMatch[3]}`;
  }

  // If format is DD-MM-YYYY (e.g. "25-09-2026")
  const dmyMatch = str.match(/^(\d{2})-(\d{2})-(\d{4})/);
  if (dmyMatch) {
    return `${dmyMatch[3]}-${dmyMatch[2]}-${dmyMatch[1]}`;
  }

  return str.slice(0, 10);
};

export const getPreviousDay = (dateStr: string): string => {
  const dStr = extractDateOnly(dateStr);
  if (!dStr) return "";
  const d = new Date(dStr + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};

const isDateInRange = (dateVal: any, start: string, end: string): boolean => {
  const d = extractDateOnly(dateVal);
  if (!d) return false;
  const s = extractDateOnly(start);
  const e = extractDateOnly(end);
  return d >= s && d <= e;
};

export interface ProductStockSnapshot {
  productName: string;
  category: string;
  supplier: string;
  status: string;
  purchasedQty: number;
  openingStockQty: number;
  soldQty: number;
  salesReturnQty: number;
  cancelRestoredQty: number;
  manualAddedQty: number;
  manualDeductedQty: number;
  netManualAdjustment: number;
  otherAdjustmentAddQty: number;
  otherAdjustmentSubQty: number;
  openingStock: number;
  availableQty: number;
  holdQty: number;
  displayQty: number;
  damageQty: number;
  totalStock: number;
  batchNumbers: Set<string>;
  description: string;
  currentAvailableQty: number;
  currentTotalStock: number;
  historicalCategoriesAvailable: boolean;
}

export interface ProductIndex {
  normToDisplayName: Map<string, string>;
  productCategories: Map<string, string>;
  batchesByProduct: Map<string, StockBatch[]>;
  purchasesByProduct: Map<string, Purchase[]>;
  salesByProduct: Map<string, Sale[]>;
  returnsByProduct: Map<string, SaleReturn[]>;
  purchaseBatchKeys: Set<string>;
  purchasedQtyByBatchKey: Map<string, number>;
  batchManualQty: Map<string, number>;
}

export function getBatchManualQty(b: StockBatch, index?: ProductIndex): number {
  if (!b) return 0;
  if (b.id && index?.batchManualQty?.has(b.id)) {
    return index.batchManualQty.get(b.id)!;
  }
  const norm = b.productName ? b.productName.toLowerCase().trim() : "";
  const bNum = b.batchNumber ? String(b.batchNumber).trim().toLowerCase() : "0";
  const key = `${norm}:::${bNum}`;
  const totalPurchased = index?.purchasedQtyByBatchKey?.get(key) || 0;
  return Math.max(0, Number(b.quantity || 0) - totalPurchased);
}

export function buildProductIndex(
  allBatches: StockBatch[],
  allPurchases: Purchase[],
  allSales: Sale[],
  allSalesReturns: SaleReturn[]
): ProductIndex {
  const normToDisplayName = new Map<string, string>();
  const productCategories = new Map<string, string>();
  const batchesByProduct = new Map<string, StockBatch[]>();
  const purchasesByProduct = new Map<string, Purchase[]>();
  const salesByProduct = new Map<string, Sale[]>();
  const returnsByProduct = new Map<string, SaleReturn[]>();
  const purchaseBatchKeys = new Set<string>();
  const purchasedQtyByBatchKey = new Map<string, number>();

  // 1. Index Batches
  for (let i = 0; i < allBatches.length; i++) {
    const b = allBatches[i];
    if (!b.productName) continue;
    const norm = b.productName.toLowerCase().trim();
    if (!norm) continue;

    if (!normToDisplayName.has(norm)) {
      normToDisplayName.set(norm, b.productName.trim());
    }
    if (b.category?.trim() && !productCategories.has(norm)) {
      productCategories.set(norm, b.category.trim());
    }

    let arr = batchesByProduct.get(norm);
    if (!arr) {
      arr = [];
      batchesByProduct.set(norm, arr);
    }
    arr.push(b);
  }

  // 2. Index Purchases
  for (let i = 0; i < allPurchases.length; i++) {
    const p = allPurchases[i];
    if (!p.productName) continue;
    const norm = p.productName.toLowerCase().trim();
    if (!norm) continue;

    if (!normToDisplayName.has(norm)) {
      normToDisplayName.set(norm, p.productName.trim());
    }
    if (p.category?.trim() && !productCategories.has(norm)) {
      productCategories.set(norm, p.category.trim());
    }

    let arr = purchasesByProduct.get(norm);
    if (!arr) {
      arr = [];
      purchasesByProduct.set(norm, arr);
    }
    arr.push(p);

    const bNum = p.batchNumber ? String(p.batchNumber).trim().toLowerCase() : "0";
    const key = `${norm}:::${bNum}`;
    purchaseBatchKeys.add(key);
    if (p.batchNumber) {
      purchaseBatchKeys.add(`${norm}:::${String(p.batchNumber).trim()}`);
    }
    purchasedQtyByBatchKey.set(
      key,
      (purchasedQtyByBatchKey.get(key) || 0) + Number(p.quantity || 0),
    );
  }

  // 3. Index Sales
  for (let i = 0; i < allSales.length; i++) {
    const s = allSales[i];
    if (!s.product) continue;
    const norm = s.product.toLowerCase().trim();
    if (!norm) continue;

    if (!normToDisplayName.has(norm)) {
      normToDisplayName.set(norm, s.product.trim());
    }
    if (s.category?.trim() && s.category !== "Regular" && !productCategories.has(norm)) {
      productCategories.set(norm, s.category.trim());
    }

    let arr = salesByProduct.get(norm);
    if (!arr) {
      arr = [];
      salesByProduct.set(norm, arr);
    }
    arr.push(s);
  }

  // 4. Index Returns (exclude cancelled returns in client-side active fallback)
  for (let i = 0; i < allSalesReturns.length; i++) {
    const r = allSalesReturns[i];
    if (r.isCancelled || r.status === "Cancelled") continue;
    if (!r.productName) continue;
    const norm = r.productName.toLowerCase().trim();
    if (!norm) continue;

    if (!normToDisplayName.has(norm)) {
      normToDisplayName.set(norm, r.productName.trim());
    }

    let arr = returnsByProduct.get(norm);
    if (!arr) {
      arr = [];
      returnsByProduct.set(norm, arr);
    }
    arr.push(r);
  }

  // 5. Pre-calculate manual initial stock per batch
  const batchManualQty = new Map<string, number>();
  batchesByProduct.forEach((batchesList, norm) => {
    const batchesByKey = new Map<string, StockBatch[]>();
    for (let i = 0; i < batchesList.length; i++) {
      const b = batchesList[i];
      const bNum = b.batchNumber ? String(b.batchNumber).trim().toLowerCase() : "0";
      const key = `${norm}:::${bNum}`;
      let arr = batchesByKey.get(key);
      if (!arr) {
        arr = [];
        batchesByKey.set(key, arr);
      }
      arr.push(b);
    }

    batchesByKey.forEach((arr, key) => {
      const totalPurchased = purchasedQtyByBatchKey.get(key) || 0;
      if (arr.length === 1) {
        const b = arr[0];
        const manualQty = Math.max(0, Number(b.quantity || 0) - totalPurchased);
        if (b.id) batchManualQty.set(b.id, manualQty);
      } else {
        // Sort from newest to oldest (matching backend order for purchase updates)
        const sorted = [...arr].sort((b1, b2) => {
          const d1 = b1.date ? new Date(b1.date).getTime() : 0;
          const d2 = b2.date ? new Date(b2.date).getTime() : 0;
          return d2 - d1;
        });
        let remPurchased = totalPurchased;
        for (let i = 0; i < sorted.length; i++) {
          const b = sorted[i];
          const bQty = Number(b.quantity || 0);
          const allocated = Math.min(bQty, remPurchased);
          remPurchased -= allocated;
          const manualQty = Math.max(0, bQty - allocated);
          if (b.id) batchManualQty.set(b.id, manualQty);
        }
      }
    });
  });

  return {
    normToDisplayName,
    productCategories,
    batchesByProduct,
    purchasesByProduct,
    salesByProduct,
    returnsByProduct,
    purchaseBatchKeys,
    purchasedQtyByBatchKey,
    batchManualQty,
  };
}

/**
 * Calculates historical closing stock for a given product in O(product transactions) using pre-built indexes.
 */
export function computeClosingStockForProductIndexed({
  normName,
  targetDate,
  index,
}: {
  normName: string;
  targetDate: string;
  index: ProductIndex;
}) {
  const productBatches = index.batchesByProduct.get(normName) || [];
  let currentAvailable = 0;
  let currentHold = 0;
  let currentDisplay = 0;
  let currentDamage = 0;

  for (let i = 0; i < productBatches.length; i++) {
    const b = productBatches[i];
    currentAvailable += Number(b.availableQty || 0);
    currentHold += Number(b.holdQty || 0);
    currentDisplay += Number(b.displayQty || 0);
    currentDamage += Number(b.damageQty || 0);
  }
  const currentTotalStock = currentAvailable + currentHold + currentDisplay + currentDamage;

  const tDate = extractDateOnly(targetDate);
  if (!tDate) {
    return {
      currentAvailable,
      currentHold,
      currentDisplay,
      currentDamage,
      currentTotalStock,
      closingTotalStock: currentTotalStock,
      closingAvailableQty: currentAvailable,
      closingHoldQty: currentHold,
      closingDisplayQty: currentDisplay,
      closingDamageQty: currentDamage,
    };
  }

  // Transactions strictly AFTER targetDate
  let purchasedAfter = 0;
  const purchases = index.purchasesByProduct.get(normName);
  if (purchases) {
    for (let i = 0; i < purchases.length; i++) {
      const p = purchases[i];
      if (extractDateOnly(p.date) > tDate) {
        purchasedAfter += Number(p.quantity || 0);
      }
    }
  }

  let manualBatchesAfter = 0;
  for (let i = 0; i < productBatches.length; i++) {
    const b = productBatches[i];
    if (extractDateOnly(b.date) > tDate) {
      const manualQty = getBatchManualQty(b, index);
      if (manualQty > 0) {
        manualBatchesAfter += manualQty;
      }
    }
  }

  let returnsAfter = 0;
  const returns = index.returnsByProduct.get(normName);
  if (returns) {
    for (let i = 0; i < returns.length; i++) {
      const r = returns[i];
      if (extractDateOnly(r.receiveDate) > tDate) {
        returnsAfter += Number(r.quantity || 0);
      }
    }
  }

  let soldAfter = 0;
  let cancelledAfterForPriorSales = 0;
  const sales = index.salesByProduct.get(normName);
  if (sales) {
    for (let i = 0; i < sales.length; i++) {
      const s = sales[i];
      const sDate = extractDateOnly(s.orderDate || s.estimatedDeliveryDate || s.createdAt);
      if (s.status !== "Cancelled") {
        if (sDate > tDate) {
          soldAfter += Number(s.orderedQty || 0);
        }
      } else {
        const cancelDate = extractDateOnly(s.updatedAt || s.orderDate);
        if (sDate <= tDate && cancelDate > tDate) {
          cancelledAfterForPriorSales += Number(s.orderedQty || 0);
        }
      }
    }
  }

  const netAdditionsAfter = purchasedAfter + manualBatchesAfter + returnsAfter + cancelledAfterForPriorSales;
  const netSubtractionsAfter = soldAfter;

  const closingTotalStock = currentTotalStock - netAdditionsAfter + netSubtractionsAfter;
  const closingHoldQty = currentHold;
  const closingDisplayQty = currentDisplay;
  const closingDamageQty = currentDamage;
  const closingAvailableQty = closingTotalStock - closingHoldQty - closingDisplayQty - closingDamageQty;

  return {
    currentAvailable,
    currentHold,
    currentDisplay,
    currentDamage,
    currentTotalStock,
    closingTotalStock,
    closingAvailableQty,
    closingHoldQty,
    closingDisplayQty,
    closingDamageQty,
  };
}

/**
 * Normalizes transaction batch numbers safely without guessing when multiple batches exist.
 */
export function getTransactionBatch(
  batchNo?: string | null,
  productBatches?: StockBatch[]
): string {
  if (batchNo && String(batchNo).trim()) {
    return String(batchNo).trim();
  }
  if (productBatches && productBatches.length === 1 && productBatches[0].batchNumber) {
    return String(productBatches[0].batchNumber).trim();
  }
  const hasBatchZero = productBatches?.some(
    (b) => String(b.batchNumber || "0").trim() === "0"
  );
  if (hasBatchZero) {
    return "0";
  }
  return "Unassigned";
}

/**
 * Calculates historical closing stock for a given product and batch in O(batch transactions) using pre-built indexes.
 */
export function computeClosingStockForBatchIndexed({
  normName,
  normBatch,
  targetDate,
  index,
}: {
  normName: string;
  normBatch: string;
  targetDate: string;
  index: ProductIndex;
}) {
  const productBatches = (index.batchesByProduct.get(normName) || []).filter((b) => {
    const bVal = b.batchNumber ? String(b.batchNumber).trim().toLowerCase() : "0";
    return bVal === normBatch.toLowerCase();
  });

  let currentAvailable = 0;
  let currentHold = 0;
  let currentDisplay = 0;
  let currentDamage = 0;

  for (let i = 0; i < productBatches.length; i++) {
    const b = productBatches[i];
    currentAvailable += Number(b.availableQty || 0);
    currentHold += Number(b.holdQty || 0);
    currentDisplay += Number(b.displayQty || 0);
    currentDamage += Number(b.damageQty || 0);
  }
  const currentTotalStock = currentAvailable + currentHold + currentDisplay + currentDamage;

  const tDate = extractDateOnly(targetDate);
  if (!tDate) {
    return {
      currentAvailable,
      currentHold,
      currentDisplay,
      currentDamage,
      currentTotalStock,
      closingTotalStock: currentTotalStock,
      closingAvailableQty: currentAvailable,
      closingHoldQty: currentHold,
      closingDisplayQty: currentDisplay,
      closingDamageQty: currentDamage,
    };
  }

  // Purchases strictly AFTER targetDate matching this batch
  let purchasedAfter = 0;
  const purchases = index.purchasesByProduct.get(normName);
  if (purchases) {
    for (let i = 0; i < purchases.length; i++) {
      const p = purchases[i];
      const pBatch = p.batchNumber ? String(p.batchNumber).trim().toLowerCase() : "0";
      if (pBatch === normBatch.toLowerCase() && extractDateOnly(p.date) > tDate) {
        purchasedAfter += Number(p.quantity || 0);
      }
    }
  }

  // Manual batches strictly AFTER targetDate matching this batch
  let manualBatchesAfter = 0;
  for (let i = 0; i < productBatches.length; i++) {
    const b = productBatches[i];
    if (extractDateOnly(b.date) > tDate) {
      const manualQty = getBatchManualQty(b, index);
      if (manualQty > 0) {
        manualBatchesAfter += manualQty;
      }
    }
  }

  // Returns strictly AFTER targetDate matching this batch
  let returnsAfter = 0;
  const returns = index.returnsByProduct.get(normName);
  if (returns) {
    const allPBatches = index.batchesByProduct.get(normName) || [];
    for (let i = 0; i < returns.length; i++) {
      const r = returns[i];
      const rBatch = getTransactionBatch(r.batchNo, allPBatches);
      if (rBatch.toLowerCase() === normBatch.toLowerCase() && extractDateOnly(r.receiveDate) > tDate) {
        returnsAfter += Number(r.quantity || 0);
      }
    }
  }

  // Sales strictly AFTER targetDate matching this batch
  let soldAfter = 0;
  let cancelledAfterForPriorSales = 0;
  const sales = index.salesByProduct.get(normName);
  if (sales) {
    const allPBatches = index.batchesByProduct.get(normName) || [];
    for (let i = 0; i < sales.length; i++) {
      const s = sales[i];
      const sBatch = getTransactionBatch(s.batchNo, allPBatches);
      if (sBatch.toLowerCase() !== normBatch.toLowerCase()) continue;

      const sDate = extractDateOnly(s.orderDate || s.estimatedDeliveryDate || s.createdAt);
      if (s.status !== "Cancelled") {
        if (sDate > tDate) {
          soldAfter += Number(s.orderedQty || 0);
        }
      } else {
        const cancelDate = extractDateOnly(s.updatedAt || s.orderDate);
        if (sDate <= tDate && cancelDate > tDate) {
          cancelledAfterForPriorSales += Number(s.orderedQty || 0);
        }
      }
    }
  }

  const netAdditionsAfter = purchasedAfter + manualBatchesAfter + returnsAfter + cancelledAfterForPriorSales;
  const netSubtractionsAfter = soldAfter;

  const closingTotalStock = currentTotalStock - netAdditionsAfter + netSubtractionsAfter;
  const closingHoldQty = currentHold;
  const closingDisplayQty = currentDisplay;
  const closingDamageQty = currentDamage;
  const closingAvailableQty = closingTotalStock - closingHoldQty - closingDisplayQty - closingDamageQty;

  return {
    currentAvailable,
    currentHold,
    currentDisplay,
    currentDamage,
    currentTotalStock,
    closingTotalStock,
    closingAvailableQty,
    closingHoldQty,
    closingDisplayQty,
    closingDamageQty,
  };
}

export interface BackendLedgerRow {
  productId?: string | null;
  productName: string;
  batchNo?: string;
  category?: string;
  openingStock?: number;
  totalAdditions?: number;
  totalSubtractions?: number;
  purchasedQty?: number;
  openingStockQty?: number;
  salesReturnQty?: number;
  cancelRestoredQty?: number;
  salesQty?: number;
  manualAddedQty?: number;
  manualDeductedQty?: number;
  otherAdjustmentAddQty?: number;
  otherAdjustmentSubQty?: number;
  closingAvailableAtEnd?: number;
  closingHoldAtEnd?: number;
  currentDisplay?: number;
  currentDamage?: number;
  closingStockAtEnd?: number;
  currentAvailable?: number;
  historicalCategoriesAvailable?: boolean;
}

export function mapBackendLedgerToSnapshots(
  ledgerItems: BackendLedgerRow[],
  index: ProductIndex,
) {
  const products: ProductStockSnapshot[] = [];

  for (let i = 0; i < ledgerItems.length; i++) {
    const item = ledgerItems[i];
    const normName = (item.productName || "").toLowerCase().trim();
    const productBatches = index.batchesByProduct.get(normName) || [];
    const productPurchases = index.purchasesByProduct.get(normName) || [];

    const batchNumbers = new Set<string>();
    if (item.batchNo) batchNumbers.add(String(item.batchNo).trim());
    for (let j = 0; j < productBatches.length; j++) {
      if (productBatches[j].batchNumber) {
        batchNumbers.add(String(productBatches[j].batchNumber).trim());
      }
    }
    for (let j = 0; j < productPurchases.length; j++) {
      if (productPurchases[j].batchNumber) {
        batchNumbers.add(String(productPurchases[j].batchNumber).trim());
      }
    }

    const supplier =
      productBatches.find((b) => b.supplier)?.supplier ||
      productPurchases.find((p) => p.supplierName)?.supplierName ||
      "";
    const description =
      productBatches.find((b) => b.description)?.description ||
      productPurchases.find((p) => p.description)?.description ||
      "";
    const isInactive =
      productBatches.length > 0 &&
      productBatches.every((b) => b.status === "Inactive");
    const status = isInactive ? "Inactive" : "Active";

    const openingStock = Number(item.openingStock || 0);
    const openingStockQty = Number(item.openingStockQty || 0);
    const salesReturnQty = Number(item.salesReturnQty || 0);
    const cancelRestoredQty = Number(item.cancelRestoredQty || 0);
    const manualAddedQty = Number(item.manualAddedQty || 0);
    const manualDeductedQty = Number(item.manualDeductedQty || 0);
    const otherAdjustmentAddQty = Number(item.otherAdjustmentAddQty || 0);
    const otherAdjustmentSubQty = Number(item.otherAdjustmentSubQty || 0);
    const purchasedQty = Number(
      item.purchasedQty ??
        Math.max(
          0,
          Number(item.totalAdditions || 0) -
            openingStockQty -
            salesReturnQty -
            cancelRestoredQty -
            manualAddedQty -
            otherAdjustmentAddQty,
        ),
    );
    const soldQty = Number(
      item.salesQty ??
        Math.max(
          0,
          Number(item.totalSubtractions || 0) -
            manualDeductedQty -
            otherAdjustmentSubQty,
        ),
    );
    const historicalCategoriesAvailable =
      item.historicalCategoriesAvailable !== false;
    const availableQty = Number(
      item.closingAvailableAtEnd ?? item.closingStockAtEnd ?? 0,
    );
    const holdQty = Number(item.closingHoldAtEnd || 0);
    const displayQty = Number(item.currentDisplay || 0);
    const damageQty = Number(item.currentDamage || 0);
    const totalStock = Number(item.closingStockAtEnd || 0);

    const hasAnyActivity =
      totalStock !== 0 ||
      openingStock !== 0 ||
      purchasedQty > 0 ||
      openingStockQty > 0 ||
      soldQty > 0 ||
      salesReturnQty !== 0 ||
      cancelRestoredQty > 0 ||
      manualAddedQty > 0 ||
      manualDeductedQty > 0 ||
      otherAdjustmentAddQty > 0 ||
      otherAdjustmentSubQty > 0 ||
      Number(item.currentAvailable || 0) !== 0 ||
      productBatches.length > 0;

    if (hasAnyActivity) {
      products.push({
        productName: item.productName,
        category: item.category || "Standard",
        supplier,
        status,
        purchasedQty,
        openingStockQty,
        soldQty,
        salesReturnQty,
        cancelRestoredQty,
        manualAddedQty,
        manualDeductedQty,
        netManualAdjustment: manualAddedQty - manualDeductedQty,
        otherAdjustmentAddQty,
        otherAdjustmentSubQty,
        openingStock,
        availableQty,
        holdQty,
        displayQty,
        damageQty,
        totalStock,
        batchNumbers,
        description,
        currentAvailableQty: Number(item.currentAvailable || 0),
        currentTotalStock: Number(item.currentAvailable || 0) + holdQty,
        historicalCategoriesAvailable,
      });
    }
  }

  products.sort((a, b) =>
    a.productName.localeCompare(b.productName, undefined, {
      numeric: true,
      sensitivity: "base",
    }),
  );

  const totals = products.reduce(
    (acc, item) => {
      acc.opening += item.openingStock;
      acc.purchased += item.purchasedQty;
      acc.openingStockImported += item.openingStockQty;
      acc.sold += item.soldQty;
      acc.returns += item.salesReturnQty;
      acc.cancelRestored += item.cancelRestoredQty;
      acc.manualAdded += item.manualAddedQty;
      acc.manualDeducted += item.manualDeductedQty;
      acc.netManual += item.netManualAdjustment;
      acc.otherAdd += item.otherAdjustmentAddQty;
      acc.otherSub += item.otherAdjustmentSubQty;
      if (item.historicalCategoriesAvailable) {
        acc.available += item.availableQty;
        acc.hold += item.holdQty;
        acc.display += item.displayQty;
        acc.damage += item.damageQty;
      } else {
        acc.hasHistoricalBucketLimit = true;
      }
      acc.totalStock += item.totalStock;
      return acc;
    },
    {
      opening: 0,
      purchased: 0,
      openingStockImported: 0,
      sold: 0,
      returns: 0,
      cancelRestored: 0,
      manualAdded: 0,
      manualDeducted: 0,
      netManual: 0,
      otherAdd: 0,
      otherSub: 0,
      available: 0,
      hold: 0,
      display: 0,
      damage: 0,
      totalStock: 0,
      hasHistoricalBucketLimit: false,
    },
  );

  return { products, totals };
}

export interface LedgerTotalsSummary {
  productCount: number;
  batchCount: number;
  opening: number;
  inward: number;
  outward: number;
  netMovement: number;
  closing: number;
  reconciledClosing: number;
  available: number;
  hold: number;
  display: number;
  damage: number;
  hasLiveBuckets: boolean;
  hasHistoricalRows: boolean;
}

export function parseSequenceTokens(
  sequence?: string,
): Array<{ raw: string; sign: "add" | "sub" | "neutral"; display: string }> {
  const rawStr = (sequence || "").trim();
  if (!rawStr || rawStr === "-") {
    return [{ raw: "-", sign: "neutral", display: "-" }];
  }
  const parts = rawStr.split(/\s+/).filter(Boolean);
  if (!parts.length) {
    return [{ raw: "-", sign: "neutral", display: "-" }];
  }
  return parts.map((token) => {
    if (token.startsWith("+")) {
      return { raw: token, sign: "add" as const, display: token };
    }
    if (token.startsWith("-") && token.length > 1) {
      return {
        raw: token,
        sign: "sub" as const,
        display: `−${token.slice(1)}`,
      };
    }
    return { raw: token, sign: "neutral" as const, display: token };
  });
}

export function formatMovementTypeLabel(
  tx: Pick<LedgerTransaction, "source" | "type">,
): string {
  switch (tx.source) {
    case "purchase":
      return "Purchase";
    case "opening_stock":
      return "Opening Stock";
    case "batch":
      return "Initial / Manual Entry";
    case "sale":
      return "Sale";
    case "sale_cancel":
      return "Cancellation Restored";
    case "sales_return":
      return "Sales Return";
    case "challan_cancel":
      return "Challan Cancelled";
    case "delivered_challan":
      return "Delivered Challan";
    case "adjustment":
      return tx.type === "Addition" ? "Adjustment (+)" : "Adjustment (-)";
    default:
      return tx.type || "Movement";
  }
}

export interface CollapsedMovementGroup {
  batchId?: string | null;
  batchNo: string;
  entries: Array<{
    label: string;
    sign: "add" | "sub";
    qty: number;
    text: string;
  }>;
}

export interface CollapsedMovementSummary {
  groups: CollapsedMovementGroup[];
  footerText: string;
  hasMovements: boolean;
}

const STOCK_CATEGORY_ORDER: Record<string, number> = {
  Available: 1,
  Hold: 2,
  Display: 3,
  Damage: 4,
};

export function buildCollapsedMovementSummary(
  item: Pick<
    LedgerItem,
    "batchId" | "batchNo" | "totalAdditions" | "totalSubtractions" | "movementSummary" | "transactions"
  >,
  viewMode: "product" | "product_batch" = "product",
): CollapsedMovementSummary {
  const inward = Number(item.totalAdditions || 0);
  const outward = Number(item.totalSubtractions || 0);

  const footerText =
    inward > 0 && outward === 0
      ? `Total Inward: +${inward}`
      : outward > 0 && inward === 0
        ? `Total Outward: −${outward}`
        : inward > 0 && outward > 0
          ? `Inward: +${inward} · Outward: −${outward}`
          : "No movements";

  let rawEntries: MovementSummaryEntry[] = [];
  if (Array.isArray(item.movementSummary) && item.movementSummary.length > 0) {
    rawEntries = item.movementSummary;
  } else if (Array.isArray(item.transactions) && item.transactions.length > 0) {
    const groupedMap = new Map<string, MovementSummaryEntry>();
    for (const tx of item.transactions) {
      const bNo = String(tx.batchNo || item.batchNo || "0").trim() || "0";
      const cat = String(tx.stockCategory || "Available").trim() || "Available";
      const k = `${bNo}:::${cat}`;
      const existing = groupedMap.get(k) || {
        batchId: tx.batchId ?? item.batchId ?? null,
        batchNo: bNo,
        stockCategory: cat,
        addQty: 0,
        subQty: 0,
      };
      if (tx.type === "Addition") {
        existing.addQty += Number(tx.qty || 0);
      } else {
        existing.subQty += Number(tx.qty || 0);
      }
      groupedMap.set(k, existing);
    }
    rawEntries = Array.from(groupedMap.values());
  }

  const scopedEntries =
    viewMode === "product_batch" && item.batchId
      ? rawEntries.filter((e) => !e.batchId || e.batchId === item.batchId)
      : rawEntries;

  const activeEntries = scopedEntries.filter(
    (e) => Number(e.addQty || 0) > 0 || Number(e.subQty || 0) > 0,
  );

  if (activeEntries.length === 0) {
    if (inward === 0 && outward === 0) {
      return { groups: [], footerText: "No movements", hasMovements: false };
    }
    const fallbackEntries: CollapsedMovementGroup["entries"] = [];
    if (inward > 0) {
      fallbackEntries.push({
        label: "Inward",
        sign: "add",
        qty: inward,
        text: `Inward +${inward}`,
      });
    }
    if (outward > 0) {
      fallbackEntries.push({
        label: "Outward",
        sign: "sub",
        qty: outward,
        text: `Outward −${outward}`,
      });
    }
    return {
      groups: [
        {
          batchNo: String(item.batchNo || "0"),
          entries: fallbackEntries,
        },
      ],
      footerText,
      hasMovements: true,
    };
  }

  const sortedEntries = [...activeEntries].sort((a, b) => {
    const ba = String(a.batchNo || "0");
    const bb = String(b.batchNo || "0");
    if (ba !== bb) {
      if (ba === "0") return -1;
      if (bb === "0") return 1;
    const cmp = ba.localeCompare(bb, undefined, { numeric: true, sensitivity: "base" });
      if (cmp !== 0) return cmp;
    }
    const ida = String(a.batchId || "");
    const idb = String(b.batchId || "");
    if (ida !== idb) {
      return ida.localeCompare(idb);
    }
    const ca = String(a.stockCategory || "Available");
    const cb = String(b.stockCategory || "Available");
    const oa = STOCK_CATEGORY_ORDER[ca] ?? 99;
    const ob = STOCK_CATEGORY_ORDER[cb] ?? 99;
    if (oa !== ob) return oa - ob;
    return ca.localeCompare(cb);
  });

  const groupsMap = new Map<string, CollapsedMovementGroup>();
  for (const e of sortedEntries) {
    const bNo = String(e.batchNo || "0");
    const gKey = e.batchId ? `id:${e.batchId}` : `no:${bNo}`;
    const cat = String(e.stockCategory || "Available");
    let grp = groupsMap.get(gKey);
    if (!grp) {
      grp = { batchId: e.batchId ?? null, batchNo: bNo, entries: [] };
      groupsMap.set(gKey, grp);
    }
    if (Number(e.addQty || 0) > 0) {
      grp.entries.push({
        label: cat,
        sign: "add",
        qty: Number(e.addQty),
        text: `${cat} +${Number(e.addQty)}`,
      });
    }
    if (Number(e.subQty || 0) > 0) {
      grp.entries.push({
        label: cat,
        sign: "sub",
        qty: Number(e.subQty),
        text: `${cat} −${Number(e.subQty)}`,
      });
    }
  }

  return {
    groups: Array.from(groupsMap.values()),
    footerText,
    hasMovements: true,
  };
}

export function formatMovementSummaryText(
  item: Pick<
    LedgerItem,
    "batchId" | "batchNo" | "totalAdditions" | "totalSubtractions" | "movementSummary" | "transactions"
  >,
  viewMode: "product" | "product_batch" = "product",
  options: { asciiMinus?: boolean } = {},
): string {
  const summary = buildCollapsedMovementSummary(item, viewMode);
  if (!summary.hasMovements) return "No movements";
  const parts =
    viewMode === "product"
      ? summary.groups.map(
          (g) => `Batch ${g.batchNo}: ${g.entries.map((e) => e.text).join(", ")}`,
        )
      : summary.groups.flatMap((g) => g.entries.map((e) => e.text));
  const raw = `${parts.join(" | ")} | ${summary.footerText}`;
  return options.asciiMinus ? raw.replace(/\u2212/g, "-") : raw;
}

export function extractDocumentReference(description?: string): string {
  if (!description) return "—";
  const matches = description.match(/\b(?:ORD|CH|P)-[A-Z0-9-]+\b/gi);
  if (!matches || matches.length === 0) return "—";
  const unique = Array.from(new Set(matches.map((m) => m.toUpperCase())));
  return unique.join(", ");
}

export function computeLedgerTotals(
  rows: LedgerItem[],
  viewMode: "product" | "product_batch" = "product",
  productIndex?: ProductIndex,
): LedgerTotalsSummary {
  const uniqueProducts = new Set<string>();
  const uniqueBatches = new Set<string>();
  let indexBatchCount = 0;

  const totals = rows.reduce(
    (acc, item) => {
      const prodKey = item.productId
        ? `id:${item.productId}`
        : `name:${(item.productName || "").toLowerCase().trim()}`;
      const isNewProduct = !uniqueProducts.has(prodKey);
      uniqueProducts.add(prodKey);

      if (viewMode === "product_batch") {
        const batchKey = item.batchId
          ? `bid:${item.batchId}`
          : `bkey:${prodKey}::${(item.batchNo || "0").toLowerCase().trim()}`;
        uniqueBatches.add(batchKey);
      } else if (isNewProduct) {
        if (Number(item.batchCount || 0) > 0) {
          indexBatchCount += Number(item.batchCount);
        } else {
          const normName = (item.productName || "").toLowerCase().trim();
          const productBatches = productIndex?.batchesByProduct.get(normName) || [];
          indexBatchCount += productBatches.length > 0 ? productBatches.length : 1;
        }
      }

      const opening = Number(item.openingStock || 0);
      const inward = Number(item.totalAdditions || 0);
      const outward = Number(item.totalSubtractions || 0);
      const netMovement = inward - outward;
      const closing = Number(item.closingStockAtEnd ?? opening + inward - outward);

      acc.opening += opening;
      acc.inward += inward;
      acc.outward += outward;
      acc.netMovement += netMovement;
      acc.closing += closing;

      if (item.historicalCategoriesAvailable === false) {
        acc.hasHistoricalRows = true;
      } else {
        acc.hasLiveBuckets = true;
        acc.available += Number(item.closingAvailableAtEnd ?? 0);
        acc.hold += Number(item.closingHoldAtEnd || 0);
        acc.display += Number(item.currentDisplay || 0);
        acc.damage += Number(item.currentDamage || 0);
      }
      return acc;
    },
    {
      productCount: 0,
      batchCount: 0,
      opening: 0,
      inward: 0,
      outward: 0,
      netMovement: 0,
      closing: 0,
      reconciledClosing: 0,
      available: 0,
      hold: 0,
      display: 0,
      damage: 0,
      hasLiveBuckets: false,
      hasHistoricalRows: false,
    },
  );
  totals.productCount = uniqueProducts.size;
  totals.batchCount =
    viewMode === "product_batch" ? uniqueBatches.size : indexBatchCount;
  totals.reconciledClosing = totals.opening + totals.inward - totals.outward;
  return totals;
}

export function buildLedgerExportRows(
  rows: LedgerItem[],
  appliedFromDate: string,
  appliedToDate: string,
  viewMode: "product" | "product_batch" = "product",
  productIndex?: ProductIndex,
): Record<string, unknown>[] {
  if (!rows.length) return [];

  const fromLabel = formatDateDDMMYYYY(appliedFromDate);
  const toLabel = formatDateDDMMYYYY(appliedToDate);
  const openingKey = `Opening Stock (Before ${fromLabel})`;
  const inwardKey = `Inward (+) (${fromLabel} to ${toLabel})`;
  const outwardKey = `Outward (-) (${fromLabel} to ${toLabel})`;
  const closingKey = `Closing Stock (${toLabel})`;

  const mapped = rows.map((item) => {
    const isHist = item.historicalCategoriesAvailable === false;
    const baseObj: Record<string, unknown> = {
      "Product Name": item.productName,
      "Batch Number":
        viewMode === "product" && item.batchNumbers && item.batchNumbers.length > 1
          ? item.batchNumbers.join(" | ")
          : item.batchNo || "0",
      Category: item.category,
      "Is Not next Folder": item.isNil ? "Yes" : "No",
      "Is Dead Stock": item.isCancelled ? "Yes" : "No",
      "Is Nil": item.isDeadStock ? "Yes" : "No",
      Status: item.isDeadStock
        ? "Nil"
        : item.isCancelled
          ? "Dead Stock"
          : item.isNil
            ? "Not next Folder"
            : "Active",
      [openingKey]: item.openingStock,
      [inwardKey]: item.totalAdditions,
      [outwardKey]: item.totalSubtractions,
      "Net Movement": Number(item.totalAdditions || 0) - Number(item.totalSubtractions || 0),
      [closingKey]: item.closingStockAtEnd,
      "Available Qty": isHist ? "N/A (Historical)" : item.closingAvailableAtEnd,
      "Hold Qty": isHist ? "N/A (Historical)" : item.closingHoldAtEnd || 0,
      "Display Qty": isHist ? "N/A (Historical)" : item.currentDisplay || 0,
      "Damaged Qty": isHist ? "N/A (Historical)" : item.currentDamage || 0,
      "Total Stock (Available + Hold + Display + Damaged)": item.closingStockAtEnd,
      "Current Physical Stock": item.currentAvailable,
      "Calculation Mismatch": item.isMismatch ? "YES (MISMATCH)" : "NO",
      "Discrepancy (Expected - Closing)": item.discrepancy,
      "Movement Summary": formatMovementSummaryText(item, viewMode, { asciiMinus: true }),
      "Movement Details": String(item.sequence || "").replace(/\u2212/g, "-"),
      "Detailed History": item.details,
    };
    return baseObj;
  });

  const totals = computeLedgerTotals(rows, viewMode, productIndex);
  mapped.push({
    "Product Name": `TOTALS (${totals.productCount} products, ${totals.batchCount} batches)`,
    "Batch Number": String(totals.batchCount),
    Category: "All Shown",
    "Is Not next Folder": "-",
    "Is Dead Stock": "-",
    "Is Nil": "-",
    Status: "-",
    [openingKey]: totals.opening,
    [inwardKey]: totals.inward,
    [outwardKey]: totals.outward,
    "Net Movement": totals.netMovement,
    [closingKey]: totals.closing,
    "Available Qty": totals.hasHistoricalRows
      ? "N/A (Historical)"
      : totals.available,
    "Hold Qty": totals.hasHistoricalRows ? "N/A (Historical)" : totals.hold,
    "Display Qty": totals.hasHistoricalRows
      ? "N/A (Historical)"
      : totals.display,
    "Damaged Qty": totals.hasHistoricalRows
      ? "N/A (Historical)"
      : totals.damage,
    "Total Stock (Available + Hold + Display + Damaged)": totals.closing,
    "Current Physical Stock": rows.reduce(
      (sum, r) => sum + Number(r.currentAvailable || 0),
      0,
    ),
    "Calculation Mismatch": "-",
    "Discrepancy (Expected - Closing)": rows.reduce(
      (sum, r) => sum + Number(r.discrepancy || 0),
      0,
    ),
    "Movement Summary": "Opening + Inward - Outward = Closing",
    "Movement Details": "Opening + Inward - Outward = Closing",
    "Detailed History": "",
  });

  return mapped;
}

export function buildCategorySummaryCsv(
  products: ProductStockSnapshot[],
  totals: ReturnType<typeof mapBackendLedgerToSnapshots>["totals"],
  opts: {
    selectedCategory: string;
    categoryStartDate: string;
    categoryEndDate: string;
    generatedOnDate?: string;
  },
): string {
  const catLabel =
    opts.selectedCategory !== "all" ? opts.selectedCategory : "All Categories";
  const isSingleDay = opts.categoryStartDate === opts.categoryEndDate;
  const periodLabel = isSingleDay
    ? `${formatDateDDMMYYYY(opts.categoryStartDate)} (Closing Stock of Date)`
    : `${formatDateDDMMYYYY(opts.categoryStartDate)} to ${formatDateDDMMYYYY(opts.categoryEndDate)}`;
  const generatedOn = opts.generatedOnDate || getLocalDateString();
  const isHist = Boolean(totals.hasHistoricalBucketLimit);
  const rows: string[] = [];

  rows.push(`Category Stock Summary: ${catLabel},,,,,,,,,,,,,,,`);
  rows.push(
    `Period: ${periodLabel},Generated On: ${formatDateDDMMYYYY(generatedOn)},Total Stock Definition: Available + Hold + Display + Damaged,,,,,,,,,,,,`,
  );
  rows.push(
    `SUMMARY TOTALS: Opening Stock: ${totals.opening},Opening Stock Imported (+): ${totals.openingStockImported},Total Purchased: ${totals.purchased},Sales Returns: ${totals.returns},Cancelled Restored: ${totals.cancelRestored},Manual Increase (+): ${totals.manualAdded},Total Sold: ${totals.sold},Manual Decrease (-): ${totals.manualDeducted},Net Manual Adjustment: ${totals.netManual},Other Reverts (-): ${totals.otherSub},Available: ${isHist ? "N/A (Historical)" : totals.available},Hold: ${isHist ? "N/A (Historical)" : totals.hold},Display: ${isHist ? "N/A (Historical)" : totals.display},Damaged: ${isHist ? "N/A (Historical)" : totals.damage},Total Stock (Available + Hold + Display + Damaged): ${totals.totalStock},`,
  );
  rows.push(``);

  rows.push(
    `Product Name,Category,Opening Stock,Opening Stock Imported (+),Purchased Qty (Period),Sales Return Qty (Period),Cancelled Restored Qty (Period),Manual Increase (+),Sold Qty (Period),Manual Decrease (-),Other Reverts (-),Available Qty,Hold Qty,Display Qty,Damaged Qty,Total Stock (Available + Hold + Display + Damaged),Status,Supplier,Batches,Description`,
  );

  products.forEach((p) => {
    const cleanName = p.productName.replace(/"/g, '""');
    const cleanCat = p.category.replace(/"/g, '""');
    const cleanSupplier = (p.supplier || "").replace(/"/g, '""');
    const batchList = Array.from(p.batchNumbers).join("; ").replace(/"/g, '""');
    const desc = (p.description || "").replace(/"/g, '""');
    const pHist = !p.historicalCategoriesAvailable;

    rows.push(
      `"${cleanName}","${cleanCat}","${p.openingStock}","${p.openingStockQty}","${p.purchasedQty}","${p.salesReturnQty}","${p.cancelRestoredQty}","${p.manualAddedQty}","${p.soldQty}","${p.manualDeductedQty}","${p.otherAdjustmentSubQty}","${pHist ? "N/A (Historical)" : p.availableQty}","${pHist ? "N/A (Historical)" : p.holdQty}","${pHist ? "N/A (Historical)" : p.displayQty}","${pHist ? "N/A (Historical)" : p.damageQty}","${p.totalStock}","${p.status}","${cleanSupplier}","${batchList}","${desc}"`,
    );
  });

  rows.push(``);
  rows.push(
    `"TOTALS","${catLabel}","${totals.opening}","${totals.openingStockImported}","${totals.purchased}","${totals.returns}","${totals.cancelRestored}","${totals.manualAdded}","${totals.sold}","${totals.manualDeducted}","${totals.otherSub}","${isHist ? "N/A (Historical)" : totals.available}","${isHist ? "N/A (Historical)" : totals.hold}","${isHist ? "N/A (Historical)" : totals.display}","${isHist ? "N/A (Historical)" : totals.damage}","${totals.totalStock}","","","",""`,
  );

  return rows.join("\n");
}

/**
 * Computes full category stock snapshots (Opening, Purchases, Sales, Returns, Closing Stock)
 * using pre-indexed lookup maps in O(products) time.
 */
export function computeStockSnapshotsHelper({
  allBatches,
  allPurchases,
  allSales,
  allSalesReturns,
  startDate,
  endDate,
  categoryFilter,
  index,
}: {
  allBatches: StockBatch[];
  allPurchases: Purchase[];
  allSales: Sale[];
  allSalesReturns: SaleReturn[];
  startDate: string;
  endDate: string;
  categoryFilter?: string;
  index?: ProductIndex;
}) {
  const prodIndex = index || buildProductIndex(allBatches, allPurchases, allSales, allSalesReturns);
  const isCatFiltered = categoryFilter && categoryFilter !== "all";
  const targetCat = isCatFiltered ? categoryFilter.toLowerCase().trim() : "";

  const products: ProductStockSnapshot[] = [];

  prodIndex.normToDisplayName.forEach((originalName, normName) => {
    const category = prodIndex.productCategories.get(normName) || "Other";
    if (isCatFiltered && category.toLowerCase().trim() !== targetCat) return;

    const productBatches = prodIndex.batchesByProduct.get(normName) || [];
    const stockSnap = computeClosingStockForProductIndexed({
      normName,
      targetDate: endDate,
      index: prodIndex,
    });

    const batchNumbers = new Set<string>();
    for (let i = 0; i < productBatches.length; i++) {
      const b = productBatches[i];
      if (b.batchNumber) batchNumbers.add(String(b.batchNumber).trim());
    }
    const productPurchases = prodIndex.purchasesByProduct.get(normName) || [];
    for (let i = 0; i < productPurchases.length; i++) {
      const p = productPurchases[i];
      if (p.batchNumber) batchNumbers.add(String(p.batchNumber).trim());
    }

    const supplier =
      productBatches.find((b) => b.supplier)?.supplier ||
      productPurchases.find((p) => p.supplierName)?.supplierName ||
      "";

    const description =
      productBatches.find((b) => b.description)?.description ||
      productPurchases.find((p) => p.description)?.description ||
      "";

    const isInactive = productBatches.length > 0 && productBatches.every((b) => b.status === "Inactive");
    const status = isInactive ? "Inactive" : "Active";

    // Period transactions [startDate, endDate]
    let purchasedQty = 0;
    for (let i = 0; i < productPurchases.length; i++) {
      const p = productPurchases[i];
      if (isDateInRange(p.date, startDate, endDate)) {
        purchasedQty += Number(p.quantity || 0);
      }
    }

    for (let i = 0; i < productBatches.length; i++) {
      const b = productBatches[i];
      if (isDateInRange(b.date, startDate, endDate)) {
        const manualQty = getBatchManualQty(b, prodIndex);
        if (manualQty > 0) {
          purchasedQty += manualQty;
        }
      }
    }

    let soldQty = 0;
    let cancelRestoredQty = 0;
    const productSales = prodIndex.salesByProduct.get(normName) || [];
    for (let i = 0; i < productSales.length; i++) {
      const s = productSales[i];
      const sDate = s.orderDate || s.estimatedDeliveryDate || s.createdAt;
      if (isDateInRange(sDate, startDate, endDate)) {
        soldQty += Number(s.orderedQty || 0);
      }
      if (s.status === "Cancelled") {
        const cancelDate = s.updatedAt || sDate;
        if (isDateInRange(cancelDate, startDate, endDate)) {
          cancelRestoredQty += Number(s.orderedQty || 0);
        }
      }
    }

    let salesReturnQty = 0;
    const productReturns = prodIndex.returnsByProduct.get(normName) || [];
    for (let i = 0; i < productReturns.length; i++) {
      const r = productReturns[i];
      if (isDateInRange(r.receiveDate, startDate, endDate)) {
        salesReturnQty += Number(r.quantity || 0);
      }
    }

    const openingStock =
      stockSnap.closingTotalStock -
      purchasedQty -
      salesReturnQty -
      cancelRestoredQty +
      soldQty;

    const hasAnyActivity =
      stockSnap.closingTotalStock !== 0 ||
      openingStock !== 0 ||
      purchasedQty > 0 ||
      soldQty > 0 ||
      salesReturnQty !== 0 ||
      cancelRestoredQty > 0 ||
      stockSnap.currentTotalStock !== 0 ||
      productBatches.length > 0;

    if (hasAnyActivity) {
      products.push({
        productName: originalName,  
        category,
        supplier,
        status,
        purchasedQty,
        openingStockQty: 0,
        soldQty,
        salesReturnQty,
        cancelRestoredQty,
        manualAddedQty: 0,
        manualDeductedQty: 0,
        netManualAdjustment: 0,
        otherAdjustmentAddQty: 0,
        otherAdjustmentSubQty: 0,
        openingStock,
        availableQty: stockSnap.closingAvailableQty,
        holdQty: stockSnap.closingHoldQty,
        displayQty: stockSnap.closingDisplayQty,
        damageQty: stockSnap.closingDamageQty,
        totalStock: stockSnap.closingTotalStock,
        batchNumbers,
        description,
        currentAvailableQty: stockSnap.currentAvailable,
        currentTotalStock: stockSnap.currentTotalStock,
        historicalCategoriesAvailable: true,
      });
    }
  });

  products.sort((a, b) =>
    a.productName.localeCompare(b.productName, undefined, {
      numeric: true,
      sensitivity: "base",
    })
  );

  const totals = products.reduce(
    (acc, item) => {
      acc.opening += item.openingStock;
      acc.purchased += item.purchasedQty;
      acc.openingStockImported += item.openingStockQty;
      acc.sold += item.soldQty;
      acc.returns += item.salesReturnQty;
      acc.cancelRestored += item.cancelRestoredQty;
      acc.manualAdded += item.manualAddedQty;
      acc.manualDeducted += item.manualDeductedQty;
      acc.netManual += item.netManualAdjustment;
      acc.otherAdd += item.otherAdjustmentAddQty;
      acc.otherSub += item.otherAdjustmentSubQty;
      acc.available += item.availableQty;
      acc.hold += item.holdQty;
      acc.display += item.displayQty;
      acc.damage += item.damageQty;
      acc.totalStock += item.totalStock;
      return acc;
    },
    {
      opening: 0,
      purchased: 0,
      openingStockImported: 0,
      sold: 0,
      returns: 0,
      cancelRestored: 0,
      manualAdded: 0,
      manualDeducted: 0,
      netManual: 0,
      otherAdd: 0,
      otherSub: 0,
      available: 0,
      hold: 0,
      display: 0,
      damage: 0,
      totalStock: 0,
      hasHistoricalBucketLimit: false,
    }
  );

  return { products, totals };
}

export default function DailyExport() {
  const { toast } = useToast();

  // Daily Export State (single date for daily sales, purchases, stock exports)
  const [date, setDate] = useState(getLocalDateString());

  // Stock Ledger Date Range States (for user selection)
  const [fromDate, setFromDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 30);
    return getLocalDateString(d);
  });
  const [toDate, setToDate] = useState(() => getLocalDateString());

  // Applied Date Range States for Stock Ledger
  const [appliedFromDate, setAppliedFromDate] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 30);
    return getLocalDateString(d);
  });
  const [appliedToDate, setAppliedToDate] = useState(() =>
    getLocalDateString(),
  );

  const [searchQuery, setSearchQuery] = useState("");
  const [selectedCategory, setSelectedCategory] = useState("all");
  const [showMismatchesOnly, setShowMismatchesOnly] = useState(false);

  // Category Export Period State: Single Date Only (full 24 hrs) or Custom Range
  const [periodMode, setPeriodMode] = useState<"singleDate" | "custom">(
    "singleDate",
  );
  const [customFromDate, setCustomFromDate] = useState(() =>
    getLocalDateString(),
  );
  const [customToDate, setCustomToDate] = useState(() => getLocalDateString());
  const [showCategoryPreview, setShowCategoryPreview] = useState(false);
  const [categorySearch, setCategorySearch] = useState("");

  const categoryStartDate = useMemo(() => {
    if (periodMode === "singleDate") return extractDateOnly(date);
    return extractDateOnly(customFromDate);
  }, [periodMode, date, customFromDate]);

  const categoryEndDate = useMemo(() => {
    if (periodMode === "singleDate") return extractDateOnly(date);
    return extractDateOnly(customToDate);
  }, [periodMode, date, customToDate]);

  // DB States
  const [allBatches, setAllBatches] = useState<StockBatch[]>([]);
  const [allSales, setAllSales] = useState<Sale[]>([]);
  const [allPurchases, setAllPurchases] = useState<Purchase[]>([]);
  const [allSalesReturns, setAllSalesReturns] = useState<SaleReturn[]>([]);
  const [allChallans, setAllChallans] = useState<Challan[]>([]);
  const [isLoading, setIsLoading] = useState(false);

  // View mode for Date Range Stock Ledger: "product" (default) or "product_batch"
  const [ledgerViewMode, setLedgerViewMode] = useState<"product" | "product_batch">("product");
  const [displayedLedgerViewMode, setDisplayedLedgerViewMode] = useState<"product" | "product_batch">("product");
  const [isLoadingLedger, setIsLoadingLedger] = useState(false);
  const [ledgerData, setLedgerData] = useState<LedgerItem[]>([]);
  const [categoryLedgerItems, setCategoryLedgerItems] = useState<BackendLedgerRow[]>([]);
  const [modalTransactions, setModalTransactions] = useState<LedgerTransaction[]>([]);
  const [isLoadingModalTx, setIsLoadingModalTx] = useState(false);

  // Modal State for viewing specific product's or product+batch's transactions
  const [activeLedgerItem, setActiveLedgerItem] = useState<{
    productId?: string | null;
    batchId?: string | null;
    productName: string;
    batchNo?: string;
    unresolvedOnly?: boolean;
    viewMode?: "product" | "product_batch";
  } | null>(null);

  // Inline expandable Movement Details state per row
  const [expandedRowKeys, setExpandedRowKeys] = useState<Set<string>>(new Set());
  const [expandedTxByRow, setExpandedTxByRow] = useState<Record<string, LedgerTransaction[]>>({});
  const [loadingExpandedKeys, setLoadingExpandedKeys] = useState<Set<string>>(new Set());
  const ledgerReqSeqRef = useRef(0);
  const categoryLedgerReqSeqRef = useRef(0);

  const getLedgerRowKey = (item: LedgerItem) => {
    if (displayedLedgerViewMode === "product_batch" || item.batchId) {
      return item.batchId
        ? `pb:b:${item.batchId}`
        : item.productId
          ? `pb:p:${item.productId}:${item.batchNo || "unresolved"}`
          : `pb:n:${item.productName}:${item.batchNo || "unresolved"}`;
    }
    return item.productId ? `p:${item.productId}` : `pn:${item.productName}`;
  };

  const toggleMovementDetails = async (item: LedgerItem) => {
    const key = getLedgerRowKey(item);
    if (expandedRowKeys.has(key)) {
      setExpandedRowKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      return;
    }

    setExpandedRowKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });

    if (expandedTxByRow[key]) return;

    if (item.transactions && item.transactions.length > 0) {
      setExpandedTxByRow((prev) => ({ ...prev, [key]: item.transactions }));
      return;
    }

    setLoadingExpandedKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    try {
      const isBatchUnresolved = displayedLedgerViewMode === "product_batch" && !item.batchId;
      const txs = await getDailyExportLedgerTransactions({
        batchId: displayedLedgerViewMode === "product_batch" ? item.batchId || undefined : undefined,
        batchNo: isBatchUnresolved ? item.batchNo : undefined,
        productId: item.productId || undefined,
        productName: item.productName,
        unresolvedOnly: isBatchUnresolved,
        startDate: appliedFromDate,
        endDate: appliedToDate,
      });
      setExpandedTxByRow((prev) => ({ ...prev, [key]: txs || [] }));
    } catch (err) {
      console.error("Failed to expand movement details:", err);
      setExpandedTxByRow((prev) => ({ ...prev, [key]: [] }));
    } finally {
      setLoadingExpandedKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const loadBackendLedger = async (
    start = appliedFromDate,
    end = appliedToDate,
    mode = ledgerViewMode,
  ) => {
    const reqId = ++ledgerReqSeqRef.current;
    setIsLoadingLedger(true);
    try {
      const res = await getDailyExportLedger({
        startDate: start,
        endDate: end,
        viewMode: mode,
      });
      if (reqId === ledgerReqSeqRef.current) {
        const resolvedMode =
          res.viewMode === "product" || res.viewMode === "product_batch"
            ? res.viewMode
            : mode;
        setLedgerData(res.items || []);
        setDisplayedLedgerViewMode(resolvedMode);
      }
    } catch (e) {
      console.error("Failed to load historical stock ledger", e);
      if (reqId === ledgerReqSeqRef.current) {
        setLedgerViewMode(displayedLedgerViewMode);
        toast({
          title: "Failed to Load Ledger View",
          description: "View selector restored to match the displayed ledger data.",
          variant: "destructive",
        });
      }
    } finally {
      if (reqId === ledgerReqSeqRef.current) {
        setIsLoadingLedger(false);
      }
    }
  };

  const loadCategoryLedger = async (
    start = categoryStartDate,
    end = categoryEndDate,
    category = selectedCategory,
  ) => {
    const reqId = ++categoryLedgerReqSeqRef.current;
    try {
      const res = await getDailyExportLedger({
        startDate: start,
        endDate: end,
        viewMode: "product",
        category,
      });
      if (reqId === categoryLedgerReqSeqRef.current) {
        setCategoryLedgerItems(res.items || []);
      }
    } catch (e) {
      console.error("Failed to load category stock ledger", e);
    }
  };

  const loadLedgerData = async () => {
    setIsLoading(true);
    try {
      const [b, s, p, r, c] = await Promise.all([
        getBatches(),
        getSales(),
        getPurchases(),
        getSalesReturns(),
        getChallans(),
      ]);
      setAllBatches(b);
      setAllSales(s);
      setAllPurchases(p);
      setAllSalesReturns(r);
      setAllChallans(c);
      await Promise.all([
        loadBackendLedger(appliedFromDate, appliedToDate, ledgerViewMode),
        loadCategoryLedger(categoryStartDate, categoryEndDate, selectedCategory),
      ]);
    } catch (e) {
      console.error("Failed to load export data", e);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    loadLedgerData();
    const handleStockUpdate = () => {
      loadLedgerData();
      loadBackendLedger(appliedFromDate, appliedToDate, ledgerViewMode);
      loadCategoryLedger(categoryStartDate, categoryEndDate, selectedCategory);
    };
    window.addEventListener("erp-stock-updated", handleStockUpdate);
    return () => window.removeEventListener("erp-stock-updated", handleStockUpdate);
  }, []);

  useEffect(() => {
    setExpandedRowKeys(new Set());
    setExpandedTxByRow({});
    setActiveLedgerItem(null);
    setModalTransactions([]);
    loadBackendLedger(appliedFromDate, appliedToDate, ledgerViewMode);
  }, [appliedFromDate, appliedToDate, ledgerViewMode]);

  useEffect(() => {
    loadCategoryLedger(categoryStartDate, categoryEndDate, selectedCategory);
  }, [categoryStartDate, categoryEndDate, selectedCategory]);

  useEffect(() => {
    if (!activeLedgerItem) {
      setModalTransactions([]);
      return;
    }
    let cancelled = false;
    setIsLoadingModalTx(true);
    getDailyExportLedgerTransactions({
      batchId: activeLedgerItem.batchId || undefined,
      batchNo: activeLedgerItem.unresolvedOnly ? activeLedgerItem.batchNo : undefined,
      productId: activeLedgerItem.productId || undefined,
      productName: activeLedgerItem.productName,
      unresolvedOnly: activeLedgerItem.unresolvedOnly,
      startDate: appliedFromDate,
      endDate: appliedToDate,
    })
      .then((txs) => {
        if (!cancelled) setModalTransactions(txs || []);
      })
      .catch((err) => {
        console.error("Failed to load ledger transactions:", err);
        if (!cancelled) setModalTransactions([]);
      })
      .finally(() => {
        if (!cancelled) setIsLoadingModalTx(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeLedgerItem, appliedFromDate, appliedToDate]);

  const productIndex = useMemo(() => {
    return buildProductIndex(allBatches, allPurchases, allSales, allSalesReturns);
  }, [allBatches, allPurchases, allSales, allSalesReturns]);

  const handleApplyLedgerFilter = () => {
    setAppliedFromDate(fromDate);
    setAppliedToDate(toDate);
    toast({
      title: "Stock Ledger Filtered",
      description: `Showing ledger records from ${fromDate} to ${toDate}`,
    });
  };

  const doExport = async (type: string) => {
    const d = date;
    let data: any[] = [];
    const batches = await getBatches();
    const isCategoryFiltered = selectedCategory && selectedCategory !== "all";
    const catName = isCategoryFiltered
      ? selectedCategory.toLowerCase().trim()
      : "";
    const catSuffix = isCategoryFiltered
      ? `-${selectedCategory.replace(/[^a-zA-Z0-9_-]/g, "_")}`
      : "";

    switch (type) {
      case "sales": {
        let rawSales = (await getSales()).filter((s) =>
          isDateInRange(
            s.orderDate || s.estimatedDeliveryDate || s.createdAt,
            d,
            d,
          ),
        );
        if (isCategoryFiltered) {
          rawSales = rawSales.filter((s) => {
            const batchMatch = batches.find(
              (b) =>
                b.productName?.toLowerCase().trim() ===
                s.product?.toLowerCase().trim(),
            );
            const sCat = (
              s.category && s.category !== "Regular"
                ? s.category
                : batchMatch?.category || ""
            )
              .toLowerCase()
              .trim();
            return sCat === catName;
          });
        }
        data = rawSales.map((s) => {
          const matchingBatch = batches.find(
            (b) =>
              b.productName === s.product ||
              (s.batchNo && b.batchNumber === s.batchNo),
          );
          const description =
            s.description || s.remarks || matchingBatch?.description || "";
          const isCancelled =
            s.status === "Cancelled" || matchingBatch?.isCancelled || false;
          const isNil =
            !isCancelled && Boolean(matchingBatch?.isNil);
          const isDeadStock = matchingBatch?.isDeadStock || false;
          const status = isCancelled
            ? "Dead Stock"
            : isNil
              ? "Not next Folder"
              : isDeadStock
                ? "Nil"
                : s.status;
          return {
            "Customer Name": s.customer,
            Product: s.product,
            Category: s.category,
            Ordered: s.orderedQty,
            Delivered: s.deliveredQty || 0,
            Pending: s.pendingQty || 0,
            "Phone No": s.clientPhone || "",
            "Order No": s.orderNo,
            "Order Date": s.orderDate,
            Description: description,
            "Stock Category": s.stockCategory || "Available",
            "Is Not next Folder": isNil ? "Yes" : "No",
            "Is Dead Stock": isCancelled ? "Yes" : "No",
            "Is Nil": isDeadStock ? "Yes" : "No",
            Status: status,
          };
        });
        break;
      }
      case "purchases": {
        let rawPurchases = (await getPurchases()).filter((p) =>
          isDateInRange(p.date, d, d),
        );
        if (isCategoryFiltered) {
          rawPurchases = rawPurchases.filter(
            (p) => (p.category || "").toLowerCase().trim() === catName,
          );
        }
        data = rawPurchases.map((p) => {
          const matchingBatch = batches.find(
            (b) =>
              (b.productName?.toLowerCase().trim() ===
                p.productName?.toLowerCase().trim() &&
                b.batchNumber === p.batchNumber) ||
              b.batchNumber === p.batchNumber,
          );
          const description = p.description || matchingBatch?.description || "";
          const isCancelled = matchingBatch?.isCancelled || false;
          const isNil = matchingBatch?.isNil || false;
          const isDeadStock = matchingBatch?.isDeadStock || false;
          const status = isCancelled
            ? "Dead Stock"
            : isNil
              ? "Not next Folder"
              : isDeadStock
                ? "Nil"
                : "Active";
          return {
            Date: p.date,
            "Supplier Name": p.supplierName,
            "Supplier Phone": p.supplierPhone || "",
            "Product Name": p.productName,
            Category: p.category,
            "Batch Number": p.batchNumber,
            Quantity: p.quantity,
            Rate: p.rate || 0,
            "Total Amount": p.totalAmount || 0,
            Description: description,
            "Is Not next Folder": isNil ? "Yes" : "No",
            "Is Dead Stock": isCancelled ? "Yes" : "No",
            "Is Nil": isDeadStock ? "Yes" : "No",
            Status: status,
          };
        });
        break;
      }
      case "stock": {
        const ledgerRes = await getDailyExportLedger({
          startDate: d,
          endDate: d,
          viewMode: "product",
          category: selectedCategory,
        });
        const snapshots = mapBackendLedgerToSnapshots(
          ledgerRes.items || [],
          productIndex,
        );

        if (!snapshots.products.length) {
          toast({
            title: "No Data Available",
            description: isCategoryFiltered
              ? `No stock records found for category "${selectedCategory}" on ${formatDateDDMMYYYY(d)}.`
              : `No stock records found on ${formatDateDDMMYYYY(d)}.`,
            variant: "destructive",
          });
          return;
        }

        data = snapshots.products.map((p) => {
          const pHist = !p.historicalCategoriesAvailable;
          return {
            Date: formatDateDDMMYYYY(d),
            "Product Name": p.productName,
            Category: p.category,
            "Opening Stock": p.openingStock,
            "Purchased Qty": p.purchasedQty,
            "Sales Return Qty": p.salesReturnQty,
            "Cancelled Restored Qty": p.cancelRestoredQty,
            "Manual Increase (+)": p.manualAddedQty,
            "Sold Qty": p.soldQty,
            "Manual Decrease (-)": p.manualDeductedQty,
            "Available Qty": pHist ? "Unavailable (Historical)" : p.availableQty,
            "Hold Qty": pHist ? "Unavailable (Historical)" : p.holdQty,
            "Display Qty": pHist ? "Unavailable (Historical)" : p.displayQty,
            "Damaged Qty": pHist ? "Unavailable (Historical)" : p.damageQty,
            "Total Stock (Available + Hold + Display + Damaged)": p.totalStock,
            Status: p.status,
            Batches: Array.from(p.batchNumbers).join("; "),
            Supplier: p.supplier,
            Description: p.description || "",
          };
        });
        exportCSV(data, `daily-closing-stock${catSuffix}-${d}.csv`);
        return;
      }
    }
    if (!data.length) {
      toast({
        title: "No Data Available",
        description: isCategoryFiltered
          ? `No ${type} records found for category "${selectedCategory}" on ${formatDateDDMMYYYY(d)}.`
          : `No ${type} records found on ${formatDateDDMMYYYY(d)}.`,
        variant: "destructive",
      });
      return;
    }
    exportCSV(data, `daily-${type}${catSuffix}-${d}.csv`);
  };

  // Ledger data is now computed on the backend via /api/daily-export/ledger


  // Count of products where Opening Stock + Net Change in range doesn't match the closing stock
  const mismatchCount = useMemo(() => {
    return ledgerData.filter((item) => item.isMismatch).length;
  }, [ledgerData]);

  // List of all categories available in the system
  const allCategories = useMemo(() => {
    const cats = new Set<string>();
    CATEGORIES.forEach((c) => cats.add(c));
    productIndex.productCategories.forEach((cat) => {
      if (cat?.trim()) cats.add(cat.trim());
    });
    return Array.from(cats).sort((a, b) => a.localeCompare(b));
  }, [productIndex]);

  // Comprehensive Category Report Data: Powered by the same backend ledgerService calculation
  // as the Daily Export screen so stock exports and screen totals never contradict.
  const categoryReportData = useMemo(() => {
    return mapBackendLedgerToSnapshots(categoryLedgerItems, productIndex);
  }, [categoryLedgerItems, productIndex]);

  const filteredCategoryProducts = useMemo(() => {
    if (!categorySearch.trim()) return categoryReportData.products;
    const q = categorySearch.toLowerCase().trim();
    return categoryReportData.products.filter(
      (p) =>
        p.productName.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q),
    );
  }, [categoryReportData.products, categorySearch]);

  const handleExportCategorySummary = () => {
    const { products, totals } = categoryReportData;
    if (products.length === 0) {
      toast({
        title: "No Data Found",
        description:
          selectedCategory !== "all"
            ? `No products found for category "${selectedCategory}" within ${formatDateDDMMYYYY(categoryStartDate)} to ${formatDateDDMMYYYY(categoryEndDate)}.`
            : `No products found within ${formatDateDDMMYYYY(categoryStartDate)} to ${formatDateDDMMYYYY(categoryEndDate)}.`,
        variant: "destructive",
      });
      return;
    }

    const catLabel =
      selectedCategory !== "all" ? selectedCategory : "All Categories";
    const isSingleDay = categoryStartDate === categoryEndDate;
    const csvContent = buildCategorySummaryCsv(products, totals, {
      selectedCategory,
      categoryStartDate,
      categoryEndDate,
      generatedOnDate: getLocalDateString(),
    });
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    const catSlug =
      selectedCategory !== "all"
        ? selectedCategory.replace(/[^a-zA-Z0-9_-]/g, "_")
        : "All_Categories";
    a.download = isSingleDay
      ? `category-closing-stock-${catSlug}-${categoryStartDate}.csv`
      : `category-closing-stock-${catSlug}-${categoryStartDate}-to-${categoryEndDate}.csv`;
    a.click();

    toast({
      title: "Export Successful",
      description: `Downloaded ${products.length} product records with Total Stock for ${catLabel}.`,
    });
  };

  // Filtered ledger data for live category & search preview
  const filteredLedger = useMemo(() => {
    let list = ledgerData;
    if (selectedCategory && selectedCategory !== "all") {
      list = list.filter(
        (item) =>
          item.category?.toLowerCase().trim() ===
          selectedCategory.toLowerCase().trim(),
      );
    }
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      list = list.filter((item) => {
        if (item.productName.toLowerCase().includes(q)) return true;
        if (item.batchNumbers && item.batchNumbers.length > 0) {
          if (item.batchNumbers.some((bn) => bn.toLowerCase().includes(q))) {
            return true;
          }
          return Boolean(item.isUnresolved && item.batchNo?.toLowerCase().includes(q));
        }
        return Boolean(item.batchNo && item.batchNo.toLowerCase().includes(q));
      });
    }
    if (showMismatchesOnly) {
      list = list.filter((item) => item.isMismatch);
    }
    return list;
  }, [ledgerData, selectedCategory, searchQuery, showMismatchesOnly]);

  const [ledgerPage, setLedgerPage] = useState(1);
  const ledgerPageSize = 50;

  useEffect(() => {
    setLedgerPage(1);
  }, [searchQuery, selectedCategory, appliedFromDate, appliedToDate, showMismatchesOnly, ledgerViewMode]);

  const totalLedgerPages = Math.max(1, Math.ceil(filteredLedger.length / ledgerPageSize));

  const paginatedLedger = useMemo(() => {
    const start = (ledgerPage - 1) * ledgerPageSize;
    return filteredLedger.slice(start, start + ledgerPageSize);
  }, [filteredLedger, ledgerPage, ledgerPageSize]);

  // Find the selected product's calculated details live from the displayed view mode so modal stays synced
  const selectedProductLedger = useMemo(() => {
    if (!activeLedgerItem) return null;
    if (activeLedgerItem.viewMode && activeLedgerItem.viewMode !== displayedLedgerViewMode) {
      return null;
    }
    return (
      ledgerData.find((item) => {
        if (displayedLedgerViewMode === "product") {
          if (activeLedgerItem.productId && item.productId) {
            return item.productId === activeLedgerItem.productId;
          }
          return (
            item.productName.toLowerCase().trim() ===
            activeLedgerItem.productName.toLowerCase().trim()
          );
        }
        if (activeLedgerItem.batchId && item.batchId) {
          return item.batchId === activeLedgerItem.batchId;
        }
        if (
          item.productName.toLowerCase().trim() !==
          activeLedgerItem.productName.toLowerCase().trim()
        ) {
          return false;
        }
        if (activeLedgerItem.batchNo !== undefined) {
          return (
            (item.batchNo || "").toLowerCase().trim() ===
            (activeLedgerItem.batchNo || "").toLowerCase().trim()
          );
        }
        return true;
      }) || null
    );
  }, [ledgerData, activeLedgerItem, displayedLedgerViewMode]);

  const ledgerTotals = useMemo(() => {
    return computeLedgerTotals(filteredLedger, displayedLedgerViewMode, productIndex);
  }, [filteredLedger, displayedLedgerViewMode, productIndex]);

  const handleExportLedger = () => {
    if (!filteredLedger.length) {
      alert("No data available to export.");
      return;
    }
    const formatted = buildLedgerExportRows(
      filteredLedger,
      appliedFromDate,
      appliedToDate,
      displayedLedgerViewMode,
      productIndex,
    );
    exportCSV(
      formatted as any[],
      `stock-ledger-${displayedLedgerViewMode === "product_batch" ? "batches" : "totals"}-${appliedFromDate}-to-${appliedToDate}.csv`,
    );
  };

  // Revert and delete a single transaction from the ledger
  const handleDeleteTransaction = async (t: LedgerTransaction) => {
    const password = window.prompt(
      "Please enter admin password to delete this transaction:",
    );
    if (password !== "admin") {
      if (password !== null)
        toast({ title: "Incorrect password", variant: "destructive" });
      return;
    }

    const typeStr =
      t.type === "Addition" ? "Stock Addition" : "Stock Subtraction";
    const formattedDate = formatDateDDMMYYYY(t.date);
    if (
      window.confirm(
        `Are you sure you want to delete this transaction?\n[${formattedDate}] - ${typeStr}: ${t.qty} units\nDescription: "${t.description}"\n\nThis will permanently update/revert stock values.`,
      )
    ) {
      try {
        if (t.source === "purchase") {
          await deletePurchase(t.id);
        } else if (t.source === "sale") {
          await deleteSale(t.id);
        } else if (t.source === "batch") {
          const targetBatch = allBatches.find((b) => b.id === t.id);
          if (targetBatch) {
            await updateBatch(t.id, {
              quantity: Number(targetBatch.quantity || 0) - Number(t.qty || 0),
              availableQty: Number(targetBatch.availableQty || 0) - Number(t.qty || 0),
              date: targetBatch.date,
            });
          } else {
            await deleteBatch(t.id);
          }
        }

        window.dispatchEvent(new CustomEvent("erp-stock-updated"));

        toast({
          title: "Transaction Deleted",
          description:
            "The transaction record has been removed and stock reverted.",
        });
        await loadLedgerData();
      } catch (err: any) {
        toast({
          title: "Failed to Delete",
          description: err.message,
          variant: "destructive",
        });
      }
    }
  };

  const exports = [
    {
      key: "sales",
      title: "Daily Sales",
      desc: "Export all sales for the selected date",
    },
    {
      key: "purchases",
      title: "Daily Purchases",
      desc: "Export all purchases for the selected date",
    },
    {
      key: "stock",
      title: "Daily Stock Updates",
      desc: "Export stock entries for the selected date",
    },
  ];

  return (
    <div className="space-y-6 max-w-6xl mx-auto px-2 sm:px-4 pb-12">
      <div className="flex justify-between items-center">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">
            Daily Export & Category Summary
          </h1>
          <p className="text-xs text-slate-500 mt-0.5">
            Export daily sales, purchases, stock updates, or generate complete
            category inventory reports.
          </p>
        </div>
        <Button
          variant="ghost"
          size="icon"
          onClick={loadLedgerData}
          disabled={isLoading}
          title="Reload Data"
        >
          <RefreshCw className={`h-4 w-4 ${isLoading ? "animate-spin" : ""}`} />
        </Button>
      </div>

      <Card className="border border-slate-200/80 shadow-sm">
        <CardContent className="pt-6 space-y-5">
          {/* Top Filter Controls: Date, Category, Period Selection */}
          <div className="flex flex-wrap items-end gap-3 sm:gap-4 p-4 bg-slate-50/80 border rounded-xl">
            <div className="w-full sm:w-48 space-y-1.5">
              <Label className="font-semibold text-slate-800 text-xs">
                Select Date
              </Label>
              <Input
                type="date"
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="bg-white h-9"
              />
            </div>

            <div className="w-full sm:w-56 space-y-1.5">
              <Label className="font-semibold text-slate-800 text-xs">
                Select Category
              </Label>
              <Select
                value={selectedCategory}
                onValueChange={setSelectedCategory}
              >
                <SelectTrigger className="bg-white h-9">
                  <SelectValue placeholder="All Categories" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Categories</SelectItem>
                  {allCategories.map((cat) => (
                    <SelectItem key={cat} value={cat}>
                      {cat}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex-1 min-w-[220px] space-y-1.5">
              <Label className="font-semibold text-slate-800 text-xs">
                Category Calculation Period
              </Label>
              <div className="flex items-center gap-1.5 flex-wrap">
                <Button
                  type="button"
                  variant={periodMode === "singleDate" ? "default" : "outline"}
                  size="sm"
                  className={`h-9 text-xs px-3.5 font-semibold transition-colors ${
                    periodMode === "singleDate"
                      ? "bg-blue-600 text-white hover:bg-blue-700 shadow-xs"
                      : "bg-white hover:bg-slate-100 text-slate-700"
                  }`}
                  onClick={() => setPeriodMode("singleDate")}
                >
                  Single Date Only (24 Hrs)
                </Button>
                <Button
                  type="button"
                  variant={periodMode === "custom" ? "default" : "outline"}
                  size="sm"
                  className={`h-9 text-xs px-3.5 font-semibold transition-colors ${
                    periodMode === "custom"
                      ? "bg-blue-600 text-white hover:bg-blue-700 shadow-xs"
                      : "bg-white hover:bg-slate-100 text-slate-700"
                  }`}
                  onClick={() => setPeriodMode("custom")}
                >
                  Custom Range
                </Button>
              </div>
            </div>

            {periodMode === "custom" && (
              <div className="flex items-end gap-2 w-full sm:w-auto pt-1">
                <div className="space-y-1">
                  <Label className="text-[11px] text-slate-500 font-medium">
                    From Date
                  </Label>
                  <Input
                    type="date"
                    value={customFromDate}
                    onChange={(e) => setCustomFromDate(e.target.value)}
                    className="h-9 text-xs bg-white w-36"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-[11px] text-slate-500 font-medium">
                    To Date
                  </Label>
                  <Input
                    type="date"
                    value={customToDate}
                    onChange={(e) => setCustomToDate(e.target.value)}
                    className="h-9 text-xs bg-white w-36"
                  />
                </div>
              </div>
            )}
          </div>

          {/* 4 Export Action Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
            {/* 1. Daily Sales */}
            <Card className="bg-slate-50/50 border-slate-200 hover:border-slate-300 transition-all flex flex-col justify-between">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-bold flex items-center justify-between">
                  <span>Daily Sales</span>
                  {selectedCategory !== "all" && (
                    <Badge
                      variant="outline"
                      className="text-[10px] font-semibold text-blue-700 bg-blue-50 border-blue-200"
                    >
                      {selectedCategory}
                    </Badge>
                  )}
                </CardTitle>
              </CardHeader>
              <CardContent className="pt-0">
                <p className="text-xs text-muted-foreground mb-3">
                  {selectedCategory !== "all"
                    ? `Export sales of ${selectedCategory} for ${formatDateDDMMYYYY(date)}`
                    : `Export all sales for ${formatDateDDMMYYYY(date)}`}
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => doExport("sales")}
                  className="w-full"
                >
                  <Download className="mr-2 h-4 w-4" /> Export CSV
                </Button>
              </CardContent>
            </Card>

            {/* 2. Daily Purchases */}
            <Card className="bg-slate-50/50 border-slate-200 hover:border-slate-300 transition-all flex flex-col justify-between">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-bold flex items-center justify-between">
                  <span>Daily Purchases</span>
                  {selectedCategory !== "all" && (
                    <Badge
                      variant="outline"
                      className="text-[10px] font-semibold text-purple-700 bg-purple-50 border-purple-200"
                    >
                      {selectedCategory}
                    </Badge>
                  )}
                </CardTitle>
              </CardHeader>
              <CardContent className="pt-0">
                <p className="text-xs text-muted-foreground mb-3">
                  {selectedCategory !== "all"
                    ? `Export purchases of ${selectedCategory} for ${formatDateDDMMYYYY(date)}`
                    : `Export all purchases for ${formatDateDDMMYYYY(date)}`}
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => doExport("purchases")}
                  className="w-full"
                >
                  <Download className="mr-2 h-4 w-4" /> Export CSV
                </Button>
              </CardContent>
            </Card>

            {/* 3. Daily Stock Updates / Closing Stock */}
            <Card className="bg-slate-50/50 border-slate-200 hover:border-slate-300 transition-all flex flex-col justify-between">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-bold flex items-center justify-between">
                  <span>Daily Closing Stock</span>
                  {selectedCategory !== "all" && (
                    <Badge
                      variant="outline"
                      className="text-[10px] font-semibold text-emerald-700 bg-emerald-50 border-emerald-200"
                    >
                      {selectedCategory}
                    </Badge>
                  )}
                </CardTitle>
              </CardHeader>
              <CardContent className="pt-0">
                <p className="text-xs text-muted-foreground mb-3">
                  {selectedCategory !== "all"
                    ? `Export closing stock of ${selectedCategory} for ${formatDateDDMMYYYY(date)}`
                    : `Export closing stock for ${formatDateDDMMYYYY(date)}`}
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => doExport("stock")}
                  className="w-full"
                >
                  <Download className="mr-2 h-4 w-4" /> Export CSV
                </Button>
              </CardContent>
            </Card>

            {/* 4. Complete Category Summary Report */}
            <Card className="bg-gradient-to-br from-blue-50/70 via-indigo-50/40 to-white border-2 border-blue-300/80 shadow-xs hover:shadow-sm transition-all flex flex-col justify-between">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-bold text-blue-900 flex items-center justify-between">
                  <span>Category Summary</span>
                  <Badge className="bg-blue-600 hover:bg-blue-600 text-[10px] text-white font-bold">
                    Full Report
                  </Badge>
                </CardTitle>
              </CardHeader>
              <CardContent className="pt-0">
                <p className="text-xs text-slate-600 mb-3">
                  {periodMode === "singleDate"
                    ? `Complete Opening, Sold, Purchased & Closing stock statement for ${selectedCategory !== "all" ? selectedCategory : "all categories"} on ${formatDateDDMMYYYY(categoryStartDate)} (Closing Stock of Date).`
                    : `Complete Opening, Sold, Purchased & Closing stock statement for ${selectedCategory !== "all" ? selectedCategory : "all categories"} (${formatDateDDMMYYYY(categoryStartDate)} to ${formatDateDDMMYYYY(categoryEndDate)}).`}
                </p>
                <Button
                  size="sm"
                  onClick={handleExportCategorySummary}
                  className="w-full bg-blue-600 hover:bg-blue-700 text-white font-bold shadow-xs"
                >
                  <Download className="mr-2 h-4 w-4" /> Export Category CSV
                </Button>
              </CardContent>
            </Card>
          </div>

          {/* Live Category Summary Banner */}
          <div className="rounded-xl border border-blue-200 bg-blue-50/30 p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-blue-100 pb-2.5">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs font-bold text-slate-700">
                  Category Overview:
                </span>
                <Badge
                  variant="outline"
                  className="font-bold text-xs bg-white text-blue-800 border-blue-300 shadow-2xs"
                >
                  {selectedCategory !== "all"
                    ? selectedCategory
                    : "All Categories"}
                </Badge>
                <span className="text-xs text-slate-500 font-medium">
                  (
                  {categoryStartDate === categoryEndDate
                    ? `${formatDateDDMMYYYY(categoryStartDate)} • Total Stock`
                    : `${formatDateDDMMYYYY(categoryStartDate)} to ${formatDateDDMMYYYY(categoryEndDate)}`}
                  )
                </span>
                <span className="text-xs text-slate-400">
                  • {categoryReportData.products.length} products found
                </span>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setShowCategoryPreview(!showCategoryPreview)}
                  className="h-7 text-xs text-blue-700 hover:bg-blue-100/60 font-semibold"
                >
                  {showCategoryPreview ? (
                    <>
                      <ChevronUp className="mr-1 h-3.5 w-3.5" /> Hide Products
                    </>
                  ) : (
                    <>
                      <ChevronDown className="mr-1 h-3.5 w-3.5" /> View Products
                      ({categoryReportData.products.length})
                    </>
                  )}
                </Button>
                <Button
                  size="sm"
                  onClick={handleExportCategorySummary}
                  className="h-7 text-xs bg-blue-600 hover:bg-blue-700 text-white font-bold px-3"
                >
                  <Download className="mr-1 h-3.5 w-3.5" /> Download CSV
                </Button>
              </div>
            </div>

            {categoryReportData.totals.hasHistoricalBucketLimit && (
              <div className="rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-amber-900 flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
                <span>
                  Historical end date selected ({formatDateDDMMYYYY(categoryEndDate)}):{" "}
                  <strong>Total Stock</strong> is reconstructed from movements, whereas historical{" "}
                  <strong>Available / Hold / Display / Damaged</strong> bucket breakdowns cannot be reconstructed for past dates.
                </span>
              </div>
            )}

            {/* Grouped Metrics: Stock Position, Stock Added, Stock Deducted, Current Stock Breakdown */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3 pt-1">
              {/* Group 1: Stock Position */}
              <div className="p-3 rounded-lg bg-white/90 border border-slate-200 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-bold uppercase tracking-wide text-slate-600">
                    Stock Position
                  </span>
                  <span className="text-[10px] text-slate-500">
                    Opening + Added − Deducted
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 shadow-2xs">
                    <div className="text-[11px] font-medium text-slate-600">
                      Opening Stock
                    </div>
                    <div
                      className={`text-lg font-bold font-mono ${categoryReportData.totals.opening < 0 ? "text-red-700" : "text-slate-900"}`}
                    >
                      {categoryReportData.totals.opening.toLocaleString()}
                    </div>
                    <div className="text-[10px] text-slate-500 mt-0.5">
                      Before {formatDateDDMMYYYY(categoryStartDate)}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-lg bg-emerald-50/70 border border-emerald-200 shadow-2xs">
                    <div className="text-[11px] font-semibold text-emerald-700">
                      Total Stock
                    </div>
                    <div
                      className={`text-lg font-black font-mono ${categoryReportData.totals.totalStock < 0 ? "text-red-700" : "text-emerald-950"}`}
                    >
                      {categoryReportData.totals.totalStock.toLocaleString()}
                    </div>
                    <div className="text-[10px] text-emerald-800/80 font-medium mt-0.5">
                      Available + Hold + Display + Damaged
                    </div>
                  </div>
                </div>
              </div>

              {/* Group 2: Stock Added */}
              <div className="p-3 rounded-lg bg-white/90 border border-emerald-100 space-y-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-[11px] font-bold uppercase tracking-wide text-emerald-800">
                    Stock Added
                  </span>
                  <span className="text-[10px] text-slate-500">
                    {(() => {
                      const inwardSum =
                        categoryReportData.totals.openingStockImported +
                        categoryReportData.totals.purchased +
                        categoryReportData.totals.returns +
                        categoryReportData.totals.cancelRestored +
                        categoryReportData.totals.manualAdded +
                        categoryReportData.totals.otherAdd;
                      return `Inward: ${inwardSum >= 0 ? `+${inwardSum.toLocaleString()}` : inwardSum.toLocaleString()}`;
                    })()}
                  </span>
                </div>
                <div
                  className={`grid grid-cols-2 gap-2 ${
                    categoryReportData.totals.openingStockImported > 0
                      ? "sm:grid-cols-5"
                      : "sm:grid-cols-4"
                  }`}
                >
                  {categoryReportData.totals.openingStockImported > 0 && (
                    <div className="p-2 rounded-lg bg-white border border-sky-200 shadow-2xs">
                      <div className="text-[11px] font-medium text-sky-700">
                        Opening Imported (+)
                      </div>
                      <div className="text-base font-bold text-sky-950 font-mono">
                        {categoryReportData.totals.openingStockImported.toLocaleString()}
                      </div>
                    </div>
                  )}
                  <div className="p-2 rounded-lg bg-white border border-purple-100 shadow-2xs">
                    <div className="text-[11px] font-medium text-purple-700">
                      Total Purchased
                    </div>
                    <div className="text-base font-bold text-purple-950 font-mono">
                      {categoryReportData.totals.purchased.toLocaleString()}
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-white border border-cyan-100 shadow-2xs">
                    <div className="text-[11px] font-medium text-cyan-700">
                      Sales Returns
                    </div>
                    <div
                      className={`text-base font-bold font-mono ${categoryReportData.totals.returns < 0 ? "text-rose-700" : "text-cyan-950"}`}
                    >
                      {categoryReportData.totals.returns.toLocaleString()}
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-white border border-teal-100 shadow-2xs">
                    <div className="text-[11px] font-medium text-teal-700">
                      Cancelled Restored
                    </div>
                    <div className="text-base font-bold text-teal-950 font-mono">
                      {categoryReportData.totals.cancelRestored.toLocaleString()}
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-white border border-emerald-200 shadow-2xs">
                    <div className="text-[11px] font-medium text-emerald-700">
                      Manual Increase (+)
                    </div>
                    <div className="text-base font-bold text-emerald-950 font-mono">
                      {categoryReportData.totals.manualAdded.toLocaleString()}
                    </div>
                  </div>
                </div>
              </div>

              {/* Group 3: Stock Deducted */}
              <div className="p-3 rounded-lg bg-white/90 border border-rose-100 space-y-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-[11px] font-bold uppercase tracking-wide text-rose-800">
                    Stock Deducted
                  </span>
                  {(categoryReportData.totals.manualAdded > 0 ||
                    categoryReportData.totals.manualDeducted > 0) && (
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200">
                      Net Manual: +{categoryReportData.totals.manualAdded} / -
                      {categoryReportData.totals.manualDeducted} (
                      {categoryReportData.totals.netManual >= 0
                        ? `+${categoryReportData.totals.netManual}`
                        : categoryReportData.totals.netManual}
                      )
                    </span>
                  )}
                </div>
                <div
                  className={`grid gap-2 ${categoryReportData.totals.otherSub > 0 ? "grid-cols-3" : "grid-cols-2"}`}
                >
                  <div className="p-2.5 rounded-lg bg-white border border-blue-100 shadow-2xs">
                    <div className="text-[11px] font-medium text-blue-700">
                      Total Sold
                    </div>
                    <div className="text-lg font-bold text-blue-950 font-mono">
                      {categoryReportData.totals.sold.toLocaleString()}
                    </div>
                  </div>
                  <div className="p-2.5 rounded-lg bg-white border border-rose-200 shadow-2xs">
                    <div className="text-[11px] font-medium text-rose-700">
                      Manual Decrease (-)
                    </div>
                    <div className="text-lg font-bold text-rose-950 font-mono">
                      {categoryReportData.totals.manualDeducted.toLocaleString()}
                    </div>
                  </div>
                  {categoryReportData.totals.otherSub > 0 && (
                    <div className="p-2.5 rounded-lg bg-white border border-slate-200 shadow-2xs">
                      <div className="text-[11px] font-medium text-slate-600">
                        Purchase/Return Reverts (-)
                      </div>
                      <div className="text-lg font-bold text-slate-900 font-mono">
                        {categoryReportData.totals.otherSub.toLocaleString()}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Group 4: Current Stock Breakdown */}
              <div className="p-3 rounded-lg bg-white/90 border border-indigo-100 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-bold uppercase tracking-wide text-indigo-800">
                    Current Stock Breakdown
                  </span>
                  <span className="text-[10px] text-slate-500">
                    {categoryReportData.totals.hasHistoricalBucketLimit
                      ? "Unavailable for historical dates"
                      : "Available + Hold + Display + Damaged"}
                  </span>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <div className="p-2 rounded-lg bg-white border border-emerald-100 shadow-2xs">
                    <div className="text-[11px] font-medium text-emerald-700">
                      Available
                    </div>
                    <div
                      className={`text-base font-bold font-mono ${
                        categoryReportData.totals.hasHistoricalBucketLimit
                          ? "text-xs text-amber-700 pt-1"
                          : categoryReportData.totals.available < 0
                            ? "text-red-700"
                            : "text-emerald-950"
                      }`}
                    >
                      {categoryReportData.totals.hasHistoricalBucketLimit
                        ? "N/A (Historical)"
                        : categoryReportData.totals.available.toLocaleString()}
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-white border border-amber-100 shadow-2xs">
                    <div className="text-[11px] font-medium text-amber-700">
                      Total Hold
                    </div>
                    <div
                      className={`text-base font-bold font-mono ${
                        categoryReportData.totals.hasHistoricalBucketLimit
                          ? "text-xs text-amber-700 pt-1"
                          : "text-amber-950"
                      }`}
                    >
                      {categoryReportData.totals.hasHistoricalBucketLimit
                        ? "N/A (Historical)"
                        : categoryReportData.totals.hold.toLocaleString()}
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-white border border-indigo-100 shadow-2xs">
                    <div className="text-[11px] font-medium text-indigo-700">
                      Total Display
                    </div>
                    <div
                      className={`text-base font-bold font-mono ${
                        categoryReportData.totals.hasHistoricalBucketLimit
                          ? "text-xs text-amber-700 pt-1"
                          : "text-indigo-950"
                      }`}
                    >
                      {categoryReportData.totals.hasHistoricalBucketLimit
                        ? "N/A (Historical)"
                        : categoryReportData.totals.display.toLocaleString()}
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-white border border-rose-100 shadow-2xs">
                    <div className="text-[11px] font-medium text-rose-700">
                      Total Damaged
                    </div>
                    <div
                      className={`text-base font-bold font-mono ${
                        categoryReportData.totals.hasHistoricalBucketLimit
                          ? "text-xs text-amber-700 pt-1"
                          : "text-rose-950"
                      }`}
                    >
                      {categoryReportData.totals.hasHistoricalBucketLimit
                        ? "N/A (Historical)"
                        : categoryReportData.totals.damage.toLocaleString()}
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* Optional Collapsible Products Table Preview */}
            {showCategoryPreview && (
              <div className="border rounded-lg bg-white mt-3 overflow-hidden shadow-2xs">
                <div className="p-2 bg-slate-50 border-b flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-slate-700">
                    Product List Breakdown:
                  </span>
                  <div className="relative w-48">
                    <Search className="absolute left-2 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
                    <Input
                      placeholder="Search in category..."
                      value={categorySearch}
                      onChange={(e) => setCategorySearch(e.target.value)}
                      className="h-7 text-xs pl-7 bg-white"
                    />
                  </div>
                </div>
                <div className="max-h-[260px] overflow-y-auto">
                  <Table>
                    <TableHeader className="bg-slate-50/80 sticky top-0 z-10 text-[11px]">
                      <TableRow>
                        <TableHead>Product Name</TableHead>
                        <TableHead>Category</TableHead>
                        <TableHead className="text-right">Opening</TableHead>
                        <TableHead className="text-right">
                          Purchased (+)
                        </TableHead>
                        <TableHead className="text-right">
                          Returns (+)
                        </TableHead>
                        <TableHead className="text-right">
                          Cancelled (+)
                        </TableHead>
                        <TableHead className="text-right text-emerald-700">
                          Manual (+)
                        </TableHead>
                        <TableHead className="text-right">Sold (-)</TableHead>
                        <TableHead className="text-right text-rose-700">
                          Manual (-)
                        </TableHead>
                        <TableHead className="text-right font-bold text-emerald-700">
                          Available
                        </TableHead>
                        <TableHead className="text-right">Hold</TableHead>
                        <TableHead className="text-right">Display</TableHead>
                        <TableHead className="text-right">Damaged</TableHead>
                        <TableHead className="text-right font-bold">
                          Total Stock
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody className="text-xs">
                      {filteredCategoryProducts.length === 0 ? (
                        <TableRow>
                          <TableCell
                            colSpan={14}
                            className="text-center text-muted-foreground py-6"
                          >
                            No products found in this category.
                          </TableCell>
                        </TableRow>
                      ) : (
                        filteredCategoryProducts.map((p) => {
                          const pHist = !p.historicalCategoriesAvailable;
                          return (
                            <TableRow
                              key={p.productName}
                              className="hover:bg-slate-50/80"
                            >
                              <TableCell className="font-semibold text-slate-800">
                                {p.productName}
                              </TableCell>
                              <TableCell className="text-muted-foreground text-[11px]">
                                {p.category}
                              </TableCell>
                              <TableCell
                                className={`text-right font-mono ${p.openingStock < 0 ? "text-red-600 font-semibold" : "text-slate-600"}`}
                              >
                                {p.openingStock}
                              </TableCell>
                              <TableCell className="text-right font-mono text-purple-700">
                                {p.purchasedQty > 0 ? `+${p.purchasedQty}` : "-"}
                              </TableCell>
                              <TableCell
                                className={`text-right font-mono ${p.salesReturnQty < 0 ? "text-rose-700" : "text-cyan-700"}`}
                              >
                                {p.salesReturnQty > 0
                                  ? `+${p.salesReturnQty}`
                                  : p.salesReturnQty < 0
                                    ? String(p.salesReturnQty)
                                    : "-"}
                              </TableCell>
                              <TableCell className="text-right font-mono text-teal-700">
                                {p.cancelRestoredQty > 0 ? `+${p.cancelRestoredQty}` : "-"}
                              </TableCell>
                              <TableCell className="text-right font-mono text-emerald-700">
                                {p.manualAddedQty > 0 ? `+${p.manualAddedQty}` : "-"}
                              </TableCell>
                              <TableCell className="text-right font-mono text-blue-700">
                                {p.soldQty > 0 ? `-${p.soldQty}` : "-"}
                              </TableCell>
                              <TableCell className="text-right font-mono text-rose-700">
                                {p.manualDeductedQty > 0 ? `-${p.manualDeductedQty}` : "-"}
                              </TableCell>
                              <TableCell
                                className={`text-right font-mono font-bold ${pHist ? "text-amber-700 text-[10px]" : p.availableQty < 0 ? "text-red-600" : "text-emerald-700"}`}
                              >
                                {pHist ? "N/A" : p.availableQty}
                              </TableCell>
                              <TableCell className="text-right font-mono text-amber-700">
                                {pHist ? "N/A" : p.holdQty || "-"}
                              </TableCell>
                              <TableCell className="text-right font-mono text-indigo-700">
                                {pHist ? "N/A" : p.displayQty || "-"}
                              </TableCell>
                              <TableCell className="text-right font-mono text-rose-700">
                                {pHist ? "N/A" : p.damageQty || "-"}
                              </TableCell>
                              <TableCell
                                className={`text-right font-mono font-bold ${p.totalStock < 0 ? "text-red-700" : "text-slate-900"}`}
                              >
                                {p.totalStock}
                              </TableCell>
                            </TableRow>
                          );
                        })
                      )}
                    </TableBody>
                  </Table>
                </div>
              </div>
            )}
          </div>
        </CardContent>
      </Card>

      <div className="border-t my-6" />

      {/* Date Range Stock Ledger & Totals Section */}
      <Card className="border-2 border-primary/20 shadow-md">
        <CardHeader>
          <div className="flex items-center gap-2 text-primary">
            <Layers className="h-5 w-5" />
            <CardTitle>Date Range Stock Ledger & Totals</CardTitle>
          </div>
          <CardDescription>
            Compute chronological additions (+), subtractions (-), net changes,
            and current available stocks for all products within a custom date
            range. Enter Start Date & End Date, then click{" "}
            <strong>Filter</strong>.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          {/* Filters Bar */}
          <div className="flex flex-wrap items-end gap-4 p-4 bg-muted/30 rounded-lg border">
            <div className="space-y-1.5 flex-1 min-w-[140px]">
              <Label className="font-semibold text-slate-800">From Date</Label>
              <Input
                type="date"
                value={fromDate}
                onChange={(e) => setFromDate(e.target.value)}
              />
            </div>
            <div className="space-y-1.5 flex-1 min-w-[140px]">
              <Label className="font-semibold text-slate-800">To Date</Label>
              <Input
                type="date"
                value={toDate}
                onChange={(e) => setToDate(e.target.value)}
              />
            </div>
            <Button
              onClick={handleApplyLedgerFilter}
              className="w-full sm:w-auto bg-blue-600 hover:bg-blue-700 text-white font-bold px-5 shadow-sm gap-2"
            >
              <Filter className="h-4 w-4" /> Filter
            </Button>
            <div className="space-y-1.5 flex-1 min-w-[180px]">
              <Label className="font-semibold text-slate-800">Category</Label>
              <Select
                value={selectedCategory}
                onValueChange={setSelectedCategory}
              >
                <SelectTrigger className="w-full bg-white">
                  <SelectValue placeholder="All Categories" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Categories</SelectItem>
                  {allCategories.map((cat) => (
                    <SelectItem key={cat} value={cat}>
                      {cat}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {/* View Mode Toggle: Product vs Product + Batch */}
            <div className="space-y-1.5 w-full sm:w-auto sm:min-w-[230px]">
              <Label id="ledger-view-label" className="font-semibold text-slate-800">
                Ledger View
              </Label>
              <div
                role="group"
                aria-labelledby="ledger-view-label"
                data-testid="ledger-view-selector"
                className="grid grid-cols-2 items-center rounded-lg border border-slate-300 bg-slate-100 p-1 gap-1 shadow-xs min-h-[38px]"
              >
                <button
                  type="button"
                  aria-pressed={ledgerViewMode === "product"}
                  onClick={() => setLedgerViewMode("product")}
                  className={`text-xs py-1.5 px-3 rounded-md border transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 ${
                    ledgerViewMode === "product"
                      ? "bg-primary text-primary-foreground border-primary shadow-sm font-bold"
                      : "bg-transparent text-slate-700 border-transparent hover:bg-white/80 hover:text-slate-900 font-medium"
                  }`}
                >
                  Product
                </button>
                <button
                  type="button"
                  aria-pressed={ledgerViewMode === "product_batch"}
                  onClick={() => setLedgerViewMode("product_batch")}
                  className={`text-xs py-1.5 px-3 rounded-md border transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 ${
                    ledgerViewMode === "product_batch"
                      ? "bg-primary text-primary-foreground border-primary shadow-sm font-bold"
                      : "bg-transparent text-slate-700 border-transparent hover:bg-white/80 hover:text-slate-900 font-medium"
                  }`}
                >
                  Product + Batch
                </button>
              </div>
            </div>
            <div className="space-y-1.5 flex-1 min-w-[180px] relative">
              <Label className="font-semibold text-slate-800">
                {ledgerViewMode === "product_batch" ? "Search Product / Batch" : "Search Product"}
              </Label>
              <div className="relative">
                <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input
                  placeholder={
                    ledgerViewMode === "product_batch"
                      ? "Search product or batch..."
                      : selectedCategory && selectedCategory !== "all"
                        ? `Search product in ${selectedCategory}...`
                        : "Search product..."
                  }
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="pl-8 bg-white"
                />
              </div>
            </div>
            <Button
              type="button"
              variant={showMismatchesOnly ? "destructive" : "outline"}
              onClick={() => setShowMismatchesOnly(!showMismatchesOnly)}
              className={`w-full sm:w-auto font-semibold shadow-sm gap-2 transition-all ${
                showMismatchesOnly
                  ? "bg-amber-600 hover:bg-amber-700 text-white border-amber-600 ring-2 ring-amber-300"
                  : mismatchCount > 0
                    ? "border-amber-500 text-amber-800 bg-amber-50 hover:bg-amber-100 font-bold"
                    : "text-muted-foreground border-slate-200"
              }`}
            >
              <AlertTriangle className={`h-4 w-4 ${showMismatchesOnly ? "text-white" : "text-amber-600"}`} />
              {showMismatchesOnly
                ? `Showing Mismatches (${filteredLedger.length})`
                : `Mismatch Only (${mismatchCount})`}
            </Button>
            <Button
              onClick={handleExportLedger}
              className="w-full sm:w-auto bg-primary hover:bg-primary/95 text-primary-foreground font-semibold shadow-sm"
            >
              <Download className="mr-2 h-4 w-4" /> {ledgerViewMode === "product_batch" ? "Export Batch Ledger" : "Export Ledger Totals"}
            </Button>
          </div>

          {/* Clear Date Range Bar & Four-Column Definitions */}
          <div className="rounded-lg border border-slate-200 bg-slate-50/90 p-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-bold text-slate-700">Active Period:</span>
                <Badge
                  variant="outline"
                  className="bg-white border-blue-200 text-blue-900 font-mono text-xs"
                  data-testid="ledger-from-date-badge"
                >
                  From Date: {formatDateDDMMYYYY(appliedFromDate)} ({appliedFromDate})
                </Badge>
                <span className="text-slate-400">→</span>
                <Badge
                  variant="outline"
                  className="bg-white border-blue-200 text-blue-900 font-mono text-xs"
                  data-testid="ledger-to-date-badge"
                >
                  To Date: {formatDateDDMMYYYY(appliedToDate)} ({appliedToDate})
                </Badge>
              </div>
              {(appliedFromDate !== fromDate || appliedToDate !== toDate) && (
                <span className="text-xs text-amber-700 font-semibold animate-pulse">
                  ⚠️ Click &quot;Filter&quot; to apply selected dates
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 text-[11px] text-slate-600 pt-1 border-t border-slate-200/80">
              <div>
                <strong className="text-slate-900">Opening Stock:</strong> Balance
                before From Date ({formatDateDDMMYYYY(appliedFromDate)}).
              </div>
              <div>
                <strong className="text-emerald-800">Inward (+):</strong> All
                qualifying additions between From Date and To Date, inclusive.
              </div>
              <div>
                <strong className="text-rose-800">Outward (-):</strong> All
                qualifying deductions between From Date and To Date, inclusive.
              </div>
              <div>
                <strong className="text-blue-900">Closing Stock:</strong>{" "}
                <span className="font-mono font-semibold">
                  Opening + Inward - Outward
                </span>
              </div>
            </div>

            {ledgerTotals.hasHistoricalRows && (
              <div className="rounded border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900 flex items-center gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                <span>
                  Historical To Date ({formatDateDDMMYYYY(appliedToDate)}) selected:
                  Closing Stock totals are reconstructed accurately, while historical{" "}
                  <strong>Available / Hold / Display / Damaged</strong> bucket breakdowns cannot be reconstructed for past dates.
                </span>
              </div>
            )}
          </div>

          {/* Interactive Preview Table */}
          <div className="border rounded-md">
            <div className="max-h-[420px] overflow-y-auto">
              <Table>
                <TableHeader className="bg-muted/50 sticky top-0 z-10">
                  <TableRow>
                    <TableHead>Product Name</TableHead>
                    <TableHead className="font-bold text-slate-800">Batch No</TableHead>
                    <TableHead>Category</TableHead>
                    <TableHead className="text-right text-slate-700">
                      Opening Stock ({formatDateDDMMYYYY(appliedFromDate)})
                    </TableHead>
                    <TableHead className="text-center font-bold">
                      Movement Details
                    </TableHead>
                    <TableHead className="text-right text-emerald-700 font-semibold">
                      Inward (+)
                    </TableHead>
                    <TableHead className="text-right text-rose-700 font-semibold">
                      Outward (-)
                    </TableHead>
                    <TableHead className="text-right">Net Movement</TableHead>
                    <TableHead className="text-right font-black text-blue-900">
                      Closing Stock ({formatDateDDMMYYYY(appliedToDate)})
                    </TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {isLoading || isLoadingLedger || ledgerViewMode !== displayedLedgerViewMode ? (
                    <TableRow>
                      <TableCell
                        colSpan={10}
                        className="text-center text-muted-foreground py-8"
                      >
                        Loading transaction data...
                      </TableCell>
                    </TableRow>
                  ) : filteredLedger.length === 0 ? (
                    <TableRow>
                      <TableCell
                        colSpan={10}
                        className="text-center text-muted-foreground py-8"
                      >
                        {ledgerViewMode === "product_batch"
                          ? "No product and batch matches found"
                          : "No product matches found"}
                      </TableCell>
                    </TableRow>
                  ) : (
                    paginatedLedger.map((item) => {
                      const isHistRow = item.historicalCategoriesAvailable === false;
                      const rowKey = getLedgerRowKey(item);
                      const isExpanded = expandedRowKeys.has(rowKey);
                      const isLoadingExpanded = loadingExpandedKeys.has(rowKey);
                      const expandedTxs = expandedTxByRow[rowKey] || [];
                      const movementSummary = buildCollapsedMovementSummary(item, displayedLedgerViewMode);
                      const netMovement = Number(item.totalAdditions || 0) - Number(item.totalSubtractions || 0);
                      return (
                        <Fragment key={rowKey}>
                          <TableRow
                            className={`transition-colors ${
                              item.isDeadStock
                                ? "bg-slate-400/90 text-slate-900 hover:bg-slate-500/90 border-slate-300"
                                : item.isCancelled
                                  ? "bg-red-200/90 text-red-950 hover:bg-red-300/90 border-red-300"
                                  : item.isNil
                                    ? "bg-blue-200/90 text-blue-950 hover:bg-blue-300/90 border-blue-300"
                                    : "hover:bg-slate-50/50"
                            }`}
                          >
                            <TableCell
                              className={`font-semibold ${item.isCancelled ? "text-red-950" : item.isNil ? "text-blue-950" : "text-slate-800"}`}
                            >
                              <div className="flex items-center gap-2">
                                <span>{item.productName}</span>
                              </div>
                            </TableCell>
                            <TableCell className="font-mono text-xs font-semibold text-slate-700">
                              {displayedLedgerViewMode === "product" &&
                              (item.batchCount ?? (item.batchNumbers?.length || 0)) > 1 ? (
                                <div
                                  className="flex flex-col items-start gap-0.5"
                                  title={item.batchNumbers?.join(", ") || item.batchNo}
                                >
                                  <span className="px-1.5 py-0.5 rounded bg-blue-50 border border-blue-200 text-blue-900">
                                    {item.batchNo ||
                                      `All Batches (${item.batchCount || item.batchNumbers?.length})`}
                                  </span>
                                  {item.batchNumbers && item.batchNumbers.length > 0 && (
                                    <span className="text-[10px] font-normal text-slate-500 max-w-[160px] truncate">
                                      {item.batchNumbers.join(", ")}
                                    </span>
                                  )}
                                </div>
                              ) : (
                                <div className="flex items-center gap-1 flex-wrap">
                                  <span
                                    className={`px-1.5 py-0.5 rounded border ${
                                      item.isUnresolved
                                        ? "bg-amber-50 border-amber-300 text-amber-900"
                                        : "bg-slate-100 border-slate-200"
                                    }`}
                                  >
                                    {item.batchNo || "0"}
                                  </span>
                                  {item.isUnresolved && (
                                    <span className="text-[10px] font-bold uppercase text-amber-700">
                                      Unresolved
                                    </span>
                                  )}
                                </div>
                              )}
                            </TableCell>
                            <TableCell className="text-xs text-muted-foreground">
                              {item.category}
                            </TableCell>
                            <TableCell
                              className={`text-right font-medium font-mono ${item.openingStock < 0 ? "text-red-600 font-bold" : "text-slate-700"}`}
                            >
                              {item.openingStock}
                            </TableCell>
                            <TableCell className="text-left">
                              <button
                                type="button"
                                onClick={() => toggleMovementDetails(item)}
                                aria-expanded={isExpanded}
                                data-testid={
                                  displayedLedgerViewMode === "product_batch"
                                    ? `movement-details-toggle-${item.productName}--${item.batchNo || "0"}`
                                    : `movement-details-toggle-${item.productName}`
                                }
                                title="Click to expand transaction details"
                                className="w-full min-w-[205px] max-w-[300px] inline-flex items-start justify-between gap-1.5 px-2 py-1.5 rounded border bg-slate-50 hover:bg-slate-100 border-slate-200 transition-colors text-left"
                              >
                                <div className="flex-1 min-w-0 space-y-1 text-[11px] leading-snug">
                                  {!movementSummary.hasMovements ? (
                                    <span className="text-slate-500 font-medium">
                                      No movements
                                    </span>
                                  ) : displayedLedgerViewMode === "product" ? (
                                    <>
                                      {movementSummary.groups.map((grp, grpIdx) => (
                                        <div
                                          key={`${rowKey}-grp-${grp.batchId || grp.batchNo}-${grpIdx}`}
                                          className="flex flex-wrap items-center gap-x-1 gap-y-0.5"
                                        >
                                          <span className="font-semibold text-slate-800 whitespace-nowrap">
                                            Batch {grp.batchNo}:
                                          </span>
                                          {grp.entries.map((entry, idx) => (
                                            <Fragment key={`${rowKey}-g-${grp.batchId || grp.batchNo}-${grpIdx}-${idx}`}>
                                              {idx > 0 && (
                                                <span className="text-slate-400">·</span>
                                              )}
                                              <span
                                                className={`font-mono font-semibold whitespace-nowrap ${
                                                  entry.sign === "add"
                                                    ? "text-emerald-700"
                                                    : "text-rose-700"
                                                }`}
                                              >
                                                {entry.text}
                                              </span>
                                            </Fragment>
                                          ))}
                                        </div>
                                      ))}
                                      <div className="pt-0.5 border-t border-slate-200/70 font-mono text-[10px] font-bold text-slate-700 whitespace-nowrap">
                                        {movementSummary.footerText}
                                      </div>
                                    </>
                                  ) : (
                                    <>
                                      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                                        {movementSummary.groups
                                          .flatMap((grp) => grp.entries)
                                          .map((entry, idx) => (
                                            <Fragment key={`${rowKey}-pb-e-${idx}`}>
                                              {idx > 0 && (
                                                <span className="text-slate-400">·</span>
                                              )}
                                              <span
                                                className={`font-mono font-semibold whitespace-nowrap ${
                                                  entry.sign === "add"
                                                    ? "text-emerald-700"
                                                    : "text-rose-700"
                                                }`}
                                              >
                                                {entry.text}
                                              </span>
                                            </Fragment>
                                          ))}
                                      </div>
                                      <div className="pt-0.5 border-t border-slate-200/70 font-mono text-[10px] font-bold text-slate-700 whitespace-nowrap">
                                        {movementSummary.footerText}
                                      </div>
                                    </>
                                  )}
                                </div>
                                {isExpanded ? (
                                  <ChevronUp className="h-3.5 w-3.5 shrink-0 mt-0.5 text-slate-600" />
                                ) : (
                                  <ChevronDown className="h-3.5 w-3.5 shrink-0 mt-0.5 text-slate-500" />
                                )}
                              </button>
                            </TableCell>
                            <TableCell className="text-right font-medium font-mono text-green-600">
                              +{item.totalAdditions}
                            </TableCell>
                            <TableCell className="text-right font-medium font-mono text-red-600">
                              −{item.totalSubtractions}
                            </TableCell>
                            <TableCell
                              className={`text-right font-bold font-mono ${netMovement > 0 ? "text-green-600" : netMovement < 0 ? "text-red-600" : "text-slate-600"}`}
                            >
                              {netMovement > 0
                                ? `+${netMovement}`
                                : netMovement < 0
                                  ? `−${Math.abs(netMovement)}`
                                  : netMovement}
                            </TableCell>
                            <TableCell className="text-right font-mono bg-blue-50/50">
                              <div
                                className={`font-black text-sm ${item.closingStockAtEnd < 0 ? "text-red-700" : "text-blue-700"}`}
                              >
                                <span className="text-[10px] font-semibold uppercase text-slate-500 mr-1">
                                  Total:
                                </span>
                                {item.closingStockAtEnd}
                              </div>
                              <div className="text-[10px] font-semibold text-slate-600 whitespace-nowrap mt-0.5 flex items-center justify-end gap-1.5 flex-wrap">
                                {isHistRow ? (
                                  <span className="text-amber-700 font-semibold">
                                    N/A (Historical)
                                  </span>
                                ) : (
                                  <>
                                    <span>
                                      Avail:{" "}
                                      <span
                                        className={
                                          item.closingAvailableAtEnd < 0
                                            ? "text-red-600 font-bold"
                                            : "text-emerald-700 font-bold"
                                        }
                                      >
                                        {item.closingAvailableAtEnd}
                                      </span>
                                    </span>
                                    <span>
                                      Hold:{" "}
                                      <span className="text-amber-700 font-bold">
                                        {item.closingHoldAtEnd || 0}
                                      </span>
                                    </span>
                                    <span>
                                      Disp:{" "}
                                      <span className="text-indigo-700 font-bold">
                                        {item.currentDisplay || 0}
                                      </span>
                                    </span>
                                    <span>
                                      Dmg:{" "}
                                      <span className="text-rose-700 font-bold">
                                        {item.currentDamage || 0}
                                      </span>
                                    </span>
                                  </>
                                )}
                              </div>
                              {item.isMismatch && (
                                <div
                                  className="text-[10px] font-bold text-amber-700 flex items-center justify-end gap-0.5 mt-0.5"
                                  title={`Discrepancy: Closing Stock (${item.closingStockAtEnd}) - Live Total (${item.currentAvailable + (item.closingHoldAtEnd || 0)}) = ${item.discrepancy}`}
                                >
                                  <AlertTriangle className="h-3 w-3 inline text-amber-600" />
                                  <span>
                                    Diff:{" "}
                                    {item.discrepancy > 0
                                      ? `+${item.discrepancy}`
                                      : item.discrepancy}
                                  </span>
                                </div>
                              )}
                            </TableCell>
                            <TableCell className="text-right">
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-8 text-primary hover:bg-primary/10 gap-1"
                                onClick={() =>
                                  setActiveLedgerItem({
                                    productId: item.productId,
                                    batchId:
                                      displayedLedgerViewMode === "product_batch"
                                        ? item.batchId
                                        : null,
                                    productName: item.productName,
                                    batchNo: item.batchNo,
                                    unresolvedOnly:
                                      displayedLedgerViewMode === "product_batch" &&
                                      !item.batchId,
                                    viewMode: displayedLedgerViewMode,
                                  })
                                }
                              >
                                <Eye className="h-4 w-4" /> View / Clean
                              </Button>
                            </TableCell>
                          </TableRow>
                          {isExpanded && (
                            <TableRow
                              data-testid={
                                displayedLedgerViewMode === "product_batch"
                                  ? `movement-details-panel-${item.productName}--${item.batchNo || "0"}`
                                  : `movement-details-panel-${item.productName}`
                              }
                              className="bg-slate-50/90 hover:bg-slate-50/90"
                            >
                              <TableCell colSpan={10} className="p-3 bg-slate-50/90">
                                <div className="rounded-md border border-slate-200 bg-white overflow-hidden">
                                  <div className="px-3 py-1.5 bg-slate-100/80 border-b flex items-center justify-between text-[11px] font-semibold text-slate-700">
                                    <span>
                                      Movement Details — {item.productName} (
                                      {displayedLedgerViewMode === "product" &&
                                      item.batchNumbers &&
                                      item.batchNumbers.length > 1
                                        ? `All Batches: ${item.batchNumbers.join(", ")}`
                                        : `Batch: ${item.batchNo || "0"}`}
                                      )
                                    </span>
                                    <span className="font-mono text-slate-500">
                                      {formatDateDDMMYYYY(appliedFromDate)} to{" "}
                                      {formatDateDDMMYYYY(appliedToDate)}
                                    </span>
                                  </div>
                                  {isLoadingExpanded ? (
                                    <div className="p-3 text-xs text-muted-foreground text-center">
                                      Loading movement details...
                                    </div>
                                  ) : expandedTxs.length === 0 ? (
                                    <div className="p-3 text-xs text-muted-foreground text-center">
                                      No individual movements recorded in this date range.
                                    </div>
                                  ) : (
                                    <Table>
                                      <TableHeader className="bg-slate-50/60 text-[11px]">
                                        <TableRow>
                                          <TableHead className="h-8 py-1">Date</TableHead>
                                          <TableHead className="h-8 py-1">Batch</TableHead>
                                          <TableHead className="h-8 py-1">Type</TableHead>
                                          <TableHead className="h-8 py-1">
                                            Reference / Doc No
                                          </TableHead>
                                          <TableHead className="h-8 py-1">
                                            Description
                                          </TableHead>
                                          <TableHead className="h-8 py-1 text-right">
                                            Qty (+/-)
                                          </TableHead>
                                        </TableRow>
                                      </TableHeader>
                                      <TableBody className="text-xs">
                                        {expandedTxs.map((tx) => (
                                          <TableRow key={tx.id}>
                                            <TableCell className="py-1.5 font-mono whitespace-nowrap">
                                              {formatDateDDMMYYYY(tx.date)}
                                            </TableCell>
                                            <TableCell className="py-1.5 font-mono whitespace-nowrap">
                                              <span className="px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 text-[11px] font-semibold text-slate-800">
                                                {tx.batchNo ||
                                                  (displayedLedgerViewMode === "product_batch"
                                                    ? item.batchNo || "0"
                                                    : "N/A")}
                                              </span>
                                            </TableCell>
                                            <TableCell className="py-1.5 font-medium">
                                              <div className="flex items-center gap-1 flex-wrap">
                                                <span>{formatMovementTypeLabel(tx)}</span>
                                                {tx.stockCategory && (
                                                  <span className="px-1 py-0.2 rounded text-[10px] font-mono bg-slate-100 text-slate-700 border border-slate-200">
                                                    {tx.stockCategory}
                                                  </span>
                                                )}
                                              </div>
                                            </TableCell>
                                            <TableCell className="py-1.5 font-mono text-slate-700">
                                              {extractDocumentReference(tx.description)}
                                            </TableCell>
                                            <TableCell className="py-1.5 text-slate-600">
                                              {tx.description || "—"}
                                            </TableCell>
                                            <TableCell
                                              className={`py-1.5 text-right font-mono font-bold ${
                                                tx.type === "Addition"
                                                  ? "text-emerald-700"
                                                  : "text-rose-700"
                                              }`}
                                            >
                                              {tx.type === "Addition"
                                                ? `+${tx.qty}`
                                                : `−${tx.qty}`}
                                            </TableCell>
                                          </TableRow>
                                        ))}
                                      </TableBody>
                                    </Table>
                                  )}
                                </div>
                              </TableCell>
                            </TableRow>
                          )}
                        </Fragment>
                      );
                    })
                  )}
                </TableBody>
                {filteredLedger.length > 0 && (
                  <TableFooter
                    data-testid="ledger-totals-row"
                    className="bg-blue-50/95 border-t-2 border-blue-400 sticky bottom-0 z-10 font-bold shadow-xs"
                  >
                    <TableRow className="bg-blue-50/95 hover:bg-blue-50/95">
                      <TableCell colSpan={3} className="text-slate-900 font-bold">
                        <div className="flex flex-col gap-0.5">
                          <span>TOTALS (Complete Filtered Dataset)</span>
                          <div className="flex flex-wrap items-center gap-2 text-[11px] font-semibold">
                            <span
                              data-testid="ledger-total-products"
                              title="Distinct products matching active filters (multi-batch products counted once)"
                              className="px-1.5 py-0.5 rounded bg-white border border-blue-200 text-blue-900"
                            >
                              Products: {ledgerTotals.productCount}
                            </span>
                            <span
                              data-testid="ledger-total-batches"
                              title={
                                ledgerViewMode === "product_batch"
                                  ? "Batch rows matching active filters"
                                  : "Active batches across the listed filtered products"
                              }
                              className="px-1.5 py-0.5 rounded bg-white border border-slate-300 text-slate-800"
                            >
                              Batches: {ledgerTotals.batchCount}
                            </span>
                          </div>
                          <span className="text-[10px] font-normal text-slate-600">
                            Opening + Inward - Outward = Closing Stock (Net Movement: Inward − Outward)
                          </span>
                        </div>
                      </TableCell>
                      <TableCell
                        className={`text-right font-mono font-bold ${ledgerTotals.opening < 0 ? "text-red-700" : "text-slate-900"}`}
                        data-testid="ledger-total-opening"
                      >
                        {ledgerTotals.opening}
                      </TableCell>
                      <TableCell className="text-center text-[11px] font-mono text-slate-600">
                        Op + In − Out
                      </TableCell>
                      <TableCell
                        className="text-right font-mono font-bold text-emerald-700"
                        data-testid="ledger-total-inward"
                      >
                        +{ledgerTotals.inward}
                      </TableCell>
                      <TableCell
                        className="text-right font-mono font-bold text-rose-700"
                        data-testid="ledger-total-outward"
                      >
                        −{ledgerTotals.outward}
                      </TableCell>
                      <TableCell
                        className={`text-right font-mono font-bold ${ledgerTotals.netMovement > 0 ? "text-emerald-700" : ledgerTotals.netMovement < 0 ? "text-rose-700" : "text-slate-700"}`}
                        data-testid="ledger-total-net"
                      >
                        {ledgerTotals.netMovement > 0
                          ? `+${ledgerTotals.netMovement}`
                          : ledgerTotals.netMovement < 0
                            ? `−${Math.abs(ledgerTotals.netMovement)}`
                            : ledgerTotals.netMovement}
                      </TableCell>
                      <TableCell
                        className="text-right font-mono bg-blue-100/90"
                        data-testid="ledger-total-closing"
                      >
                        <div
                          className={`text-sm font-black ${ledgerTotals.closing < 0 ? "text-red-700" : "text-blue-950"}`}
                        >
                          <span className="text-[10px] font-semibold uppercase text-slate-600 mr-1">
                            Total:
                          </span>
                          {ledgerTotals.closing}
                        </div>
                        <div className="text-[10px] font-semibold text-slate-700 whitespace-nowrap">
                          {ledgerTotals.hasHistoricalRows ? (
                            <span className="text-amber-700 font-semibold">
                              N/A (Historical)
                            </span>
                          ) : (
                            <span>
                              Avail: {ledgerTotals.available} · Hold: {ledgerTotals.hold} · Disp:{" "}
                              {ledgerTotals.display} · Dmg: {ledgerTotals.damage}
                            </span>
                          )}
                        </div>
                      </TableCell>
                      <TableCell />
                    </TableRow>
                  </TableFooter>
                )}
              </Table>
            </div>
            <div className="flex flex-wrap items-center justify-between p-2.5 bg-muted/20 text-xs text-muted-foreground border-t gap-2">
              <span>
                Showing <strong>{filteredLedger.length === 0 ? 0 : (ledgerPage - 1) * ledgerPageSize + 1}</strong> to{" "}
                <strong>{Math.min(ledgerPage * ledgerPageSize, filteredLedger.length)}</strong> of{" "}
                <strong>{filteredLedger.length}</strong> {ledgerViewMode === "product_batch" ? "product-batch combinations" : "unique products"}
              </span>
              {filteredLedger.length > ledgerPageSize && (
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 px-2.5 text-xs"
                    onClick={() => setLedgerPage((p) => Math.max(1, p - 1))}
                    disabled={ledgerPage === 1}
                  >
                    Previous
                  </Button>
                  <span className="font-semibold text-slate-700">
                    Page {ledgerPage} of {totalLedgerPages}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 px-2.5 text-xs"
                    onClick={() => setLedgerPage((p) => Math.min(totalLedgerPages, p + 1))}
                    disabled={ledgerPage >= totalLedgerPages}
                  >
                    Next
                  </Button>
                </div>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Transaction History & Cleaning Dialog */}
      <Dialog
        open={!!activeLedgerItem}
        onOpenChange={(open) => !open && setActiveLedgerItem(null)}
      >
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 flex-wrap">
              <Eye className="h-5 w-5 text-primary" />
              <span>Transaction Ledger: {selectedProductLedger?.productName}</span>
              {selectedProductLedger?.batchNo && (
                <span className="text-xs font-mono font-bold px-2 py-0.5 rounded bg-blue-100 text-blue-800 border border-blue-200">
                  Batch: {selectedProductLedger.batchNo}
                </span>
              )}
            </DialogTitle>
            <DialogDescription>
              Chronological log of transactions in the selected date range.
              Revert incorrect entries securely using the red delete buttons.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs bg-muted/50 p-2.5 rounded border">
              <div>
                <span className="font-bold">Inward (+):</span>{" "}
                <span className="font-mono text-green-600 font-bold">
                  +{selectedProductLedger?.totalAdditions}
                </span>
              </div>
              <div>
                <span className="font-bold">Outward (-):</span>{" "}
                <span className="font-mono text-red-600 font-bold">
                  -{selectedProductLedger?.totalSubtractions}
                </span>
              </div>
              <div>
                <span className="font-bold">
                  Total Stock / Closing ({formatDateDDMMYYYY(appliedToDate)}):
                </span>{" "}
                <span className="font-mono text-blue-700 font-bold">
                  {selectedProductLedger?.closingStockAtEnd}
                </span>
                <span className="text-[11px] text-muted-foreground block mt-0.5">
                  {selectedProductLedger?.historicalCategoriesAvailable === false ? (
                    <span className="text-amber-700 font-medium">
                      N/A (Historical)
                    </span>
                  ) : (
                    <>
                      Avail:{" "}
                      <span
                        className={
                          Number(selectedProductLedger?.closingAvailableAtEnd || 0) < 0
                            ? "text-red-600 font-bold"
                            : "text-emerald-700 font-bold"
                        }
                      >
                        {selectedProductLedger?.closingAvailableAtEnd}
                      </span>{" "}
                      · Hold:{" "}
                      <span className="text-amber-700 font-bold">
                        {selectedProductLedger?.closingHoldAtEnd || 0}
                      </span>{" "}
                      · Disp:{" "}
                      <span className="text-indigo-700 font-bold">
                        {selectedProductLedger?.currentDisplay || 0}
                      </span>{" "}
                      · Dmg:{" "}
                      <span className="text-rose-700 font-bold">
                        {selectedProductLedger?.currentDamage || 0}
                      </span>
                    </>
                  )}
                </span>
              </div>
              <div>
                <span className="font-bold">Current Physical Stock:</span>{" "}
                <span className="font-mono text-slate-700 font-bold">
                  {selectedProductLedger?.currentAvailable}
                </span>
              </div>
            </div>

            <div className="border rounded-md max-h-[300px] overflow-y-auto">
              <Table>
                <TableHeader className="bg-muted/30 sticky top-0">
                  <TableRow>
                    <TableHead className="w-28 whitespace-nowrap">
                      Date
                    </TableHead>
                    <TableHead className="w-24 text-center">Change</TableHead>
                    <TableHead>Description</TableHead>
                    <TableHead className="text-right w-16">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {isLoadingModalTx ? (
                    <TableRow>
                      <TableCell colSpan={4} className="text-center text-muted-foreground py-6">
                        Loading transactions...
                      </TableCell>
                    </TableRow>
                  ) : !modalTransactions.length ? (
                    <TableRow>
                      <TableCell
                        colSpan={4}
                        className="text-center text-muted-foreground py-6"
                      >
                        No transactions found inside this date range
                      </TableCell>
                    </TableRow>
                  ) : (
                    modalTransactions.map((t) => {
                      const isCanc =
                        t.isCancelled ||
                        t.description.includes("[Dead Stock]") ||
                        t.description.includes("Status: Dead Stock");
                      const isNilItem =
                        t.isNil ||
                        t.description.includes("[Not next Folder]") ||
                        t.description.includes("Status: Not next Folder");
                      const isDeadItem =
                        t.isDeadStock ||
                        t.description.includes("[Nil]") ||
                        t.description.includes("Status: Nil");
                      return (
                        <TableRow
                          key={t.id}
                          className={`transition-colors ${
                            isCanc
                              ? "bg-red-50/80 hover:bg-red-100/80"
                              : isNilItem
                                ? "bg-blue-50/80 hover:bg-blue-100/80"
                                : isDeadItem
                                  ? "bg-slate-100/80 hover:bg-slate-200/80"
                                  : "hover:bg-muted/10"
                          }`}
                        >
                          <TableCell className="text-xs font-medium font-mono whitespace-nowrap">
                            {formatDateDDMMYYYY(t.date)}
                          </TableCell>
                          <TableCell className="text-center font-mono font-bold">
                            <span
                              className={`px-2 py-0.5 rounded text-xs ${t.type === "Addition" ? "bg-green-100 text-green-700 border border-green-200" : "bg-red-100 text-red-700 border border-red-200"}`}
                            >
                              {t.type === "Addition"
                                ? `+${t.qty}`
                                : `-${t.qty}`}
                            </span>
                          </TableCell>
                          <TableCell className="text-xs leading-snug">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              {t.batchNo && (
                                <span className="px-1.5 py-0.5 text-[10px] font-mono font-bold rounded bg-slate-100 text-slate-800 border border-slate-200">
                                  Batch: {t.batchNo}
                                </span>
                              )}
                              {t.stockCategory && (
                                <span className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-indigo-50 text-indigo-800 border border-indigo-200">
                                  {t.stockCategory}
                                </span>
                              )}
                              {isCanc && (
                                <span className="px-1.5 py-0.5 text-[10px] font-bold rounded bg-red-100 text-red-800 border border-red-200">
                                  Dead Stock
                                </span>
                              )}
                              {isNilItem && !isCanc && (
                                <span className="px-1.5 py-0.5 text-[10px] font-bold rounded bg-blue-100 text-blue-800 border border-blue-200">
                                  Not next Folder
                                </span>
                              )}
                              {isDeadItem && !isCanc && !isNilItem && (
                                <span className="px-1.5 py-0.5 text-[10px] font-bold rounded bg-slate-200 text-slate-800 border border-slate-300">
                                  Nil
                                </span>
                              )}
                              <span
                                className={
                                  isCanc
                                    ? "text-red-950 font-medium"
                                    : isNilItem
                                      ? "text-blue-950 font-medium"
                                      : isDeadItem
                                        ? "text-slate-900 font-medium"
                                        : "text-slate-700"
                                }
                              >
                                {t.description}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell className="text-right">
                            <span className="text-[11px] text-muted-foreground italic px-2">
                              System-locked
                            </span>
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}