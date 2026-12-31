import * as XLSX from "xlsx";

export interface Product {
  id: string;
  name: string;
  category: string;
  size: string;
  barcode: string;
  status?: string;
}
export interface PeriodSaleDetail {
  orderNo: string;
  customer: string;
  clientPhone?: string;
  orderedQty: number;
  deliveredQty: number;
  pendingQty: number;
  cancelledQty?: number;
  orderDate: string;
  estimatedDeliveryDate?: string;
  status: string;
  rate?: number;
  totalPrice?: number;
  remarks?: string;
}

export interface StockBatch {
  id: string;
  productId: string;
  productCode?: string;
  productName: string;
  category: string;
  batchNumber: string;
  supplier: string;
  quantity: number;
  rate: number;
  date: string;
  availableQty: number;
  damageQty: number;
  displayQty?: number;
  holdQty?: number;
  stockMaintain?: number;
  description?: string;
  status?: string;
  isNil?: boolean;
  isCancelled?: boolean;
  isDeadStock?: boolean;
  independentReturnedQty?: number;
  periodSoldQty?: number;
  periodSalesCount?: number;
  periodSalesDetails?: PeriodSaleDetail[];
}
export interface Hold {
  id: string;
  clientName: string;
  clientPhone: string;
  productName: string;
  category: string;
  quantity: number;
  batchNo: string;
  holdDate: string;
  status: string;
}
export interface Purchase {
  id: string;
  supplierName: string;
  supplierPhone: string;
  productName: string;
  category: string;
  quantity: number;
  rate: number;
  totalAmount: number;
  batchNumber: string;
  date: string;
  description?: string;
}
export interface Sale {
  id: string;
  productId?: string | null;
  batchId?: string | null;
  orderNo: string;
  customer: string;
  clientPhone: string;
  product: string;
  category: string;
  orderedQty: number;
  deliveredQty: number;
  pendingQty: number;
  cancelledQty?: number;
  rate?: number;
  GST?: number;
  totalPrice?: number;
  orderDate: string;
  valueCategory: string;
  batchNo?: string;
  damageQty?: number;
  isDamageSale?: boolean;
  remarks?: string;
  description?: string;
  status: "Pending" | "Confirmed" | "Partial" | "Delivered" | "Cancelled";
  stockCategory?: "Available" | "Display" | "Damage";
  createdAt?: string;
  updatedAt?: string;
  deliveredAt?: string;
  deliveryDate?: string;
  estimatedDeliveryDate?: string;
  isOrder?: boolean;
}
export interface SalesReturnAllocation {
  id: string;
  salesReturnId: string;
  salesId: string;
  challanId: string;
  challanNo: string;
  orderNo?: string | null;
  allocatedQty: number;
  notes?: string | null;
  allocatedBy?: string | null;
  challanCancelled?: boolean;
  createdAt?: string;
}
export interface CancelOrderAllocationInput {
  salesReturnId: string;
  challanId: string;
  allocatedQty: number;
  idempotencyKey?: string;
  notes?: string;
}
export interface CancelOrderPreview {
  orderNo: string;
  customer: string;
  orderedQty: number;
  deliveredQty: number;
  pendingQty: number;
  cancelledQty: number;
  unchallanedPendingQty: number;
  allocationSupported: boolean;
  challans: Array<{
    id: string;
    salesId: string;
    challanNo: string;
    product: string;
    productId?: string | null;
    batchNo: string;
    batchId?: string | null;
    quantity: number;
    status: string;
    stockCategory: string;
    alreadyLinkedQty: number;
    alreadyAllocatedQty: number;
    remainingEligibleQty: number;
  }>;
  existingReturns: Array<{
    id: string;
    salesReturnId?: string;
    source: "sales_linked" | "allocated_independent";
    receiveDate: string;
    clientName: string;
    productName: string;
    batchNo: string;
    quantity: number;
    challanId?: string | null;
    challanNo?: string | null;
  }>;
  candidateIndependentReturns: Array<{
    id: string;
    clientName: string;
    clientPhone?: string;
    receiveDate: string;
    productName: string;
    productId?: string | null;
    batchNo: string;
    batchId?: string | null;
    totalQuantity: number;
    allocatedQty: number;
    remainingIndependentQty: number;
    notes?: string;
    clientMatches: boolean;
    matchingChallans: Array<{
      challanId: string;
      challanNo: string;
      status: string;
      remainingEligibleQty: number;
    }>;
  }>;
  calculation: {
    totalActiveOrderQty: number;
    totalActiveChallanQty: number;
    unchallanedPendingQty: number;
    existingLinkedAndAllocatedQty: number;
    outstandingRestoreWithoutNewAlloc: number;
  };
}
export interface SaleReturn {
  id: string;
  returnType?: "sales_linked" | "independent" | "legacy_unallocated";
  status?: "Active" | "Cancelled";
  isCancelled?: boolean;
  cancelledAt?: string | null;
  cancelledBy?: string | null;
  cancelNotes?: string | null;
  salesId?: string | null;
  challanId?: string | null;
  challanNo?: string | null;
  idempotencyKey?: string;
  clientName: string;
  clientPhone: string;
  priceCategory: string;
  receiveDate: string;
  productName: string;
  quantity: number;
  batchNo?: string;
  notes?: string;
  createdAt?: string;
  allocatedQty?: number;
  remainingIndependentQty?: number;
  allocations?: SalesReturnAllocation[];
}
export interface Challan {
  id: string;
  productId?: string | null;
  batchId?: string | null;
  challanNo: string;
  salesId: string;
  customer: string;
  clientPhone: string;
  product: string;
  batchNo: string;
  quantity: number;
  createdAt: string;
  updatedAt?: string;
  deliveredAt?: string;
  deliveryDate?: string;
  notes?: string;
  isPrinted?: boolean;
  isBuilt?: boolean;
  billNo?: string;
  isChallanGenerated?: boolean;
  isCancelled?: boolean;
  cancelledAt?: string;
  stockCategory?: "Available" | "Display" | "Damage";
  returnedQty?: number;
  restoredQty?: number;
  isOrder?: boolean;
  status: "Pending" | "Confirmed" | "Delivered" | "Cancelled";
}

export interface ChallanGroupItem {
  id?: string | number;
  salesId?: string | number;
  mergedIds?: string[];
  mergedSalesIds?: string[];
  productName?: string;
  product?: string;
  quantity: number;
  batchNo?: string;
  notes?: string;
  stockCategory?: "Available" | "Display" | "Damage";
  stock_category?: "Available" | "Display" | "Damage";
}

export interface ChallanGroupUpdate {
  orderNo?: string;
  challanNumber?: string;
  clientName?: string;
  customer?: string;
  clientPhone?: string;
  client_phone?: string;
  date?: string;
  originalSalesIds?: string[];
  removedSalesIds?: string[];
  originalChallanIds?: string[];
  removedChallanIds?: string[];
  items: ChallanGroupItem[];
}
export interface User {
  id: string;
  name: string;
  role: "Admin" | "Staff";
  email: string;
  password: string;
}
export interface Client {
  id: string;
  name: string;
  nameGujarati?: string;
  phone: string;
  priceCategory: string;
  createdAt: string;
}
export interface ChallanNote {
  id: string;
  note: string;
  status: "Pending" | "Completed";
  createdBy?: string;
  createdAt: string;
  updatedAt?: string;
}

const API_URL = "/api";

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const currentUser = getCurrentUser();
  const userHeaders: Record<string, string> = {};
  if (currentUser) {
    if (currentUser.id) userHeaders["x-user-id"] = String(currentUser.id);
    const userIdentifier = currentUser.email || currentUser.name;
    if (userIdentifier) userHeaders["x-username"] = encodeURIComponent(String(userIdentifier));
    if (currentUser.role) userHeaders["x-user-role"] = encodeURIComponent(String(currentUser.role));
  }

  const res = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...userHeaders,
      ...options.headers,
    },
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ error: "Unknown error" }));
    const err = new Error(error.error || `HTTP error! status: ${res.status}`) as Error & {
      status?: number;
      validationErrors?: OpeningStockImportIssue[];
      conflicts?: OpeningStockImportIssue[];
    };
    err.status = res.status;
    if (error.validationErrors) err.validationErrors = error.validationErrors;
    if (error.conflicts) err.conflicts = error.conflicts;
    throw err;
  }
  return res.json();
}

// Mapping helpers (snake_case from DB to camelCase for frontend)
const mapBatch = (b: any): StockBatch => ({
  id: b.id,
  productId: b.product_id,
  productCode: b.product_code,
  productName: b.product_name,
  category: b.category,
  batchNumber:
    b.batch_number && String(b.batch_number).trim()
      ? String(b.batch_number).trim()
      : "0",
  supplier: b.supplier,
  quantity: b.quantity,
  rate: Number(b.rate),
  date: b.date,
  availableQty: b.available_qty,
  damageQty: b.damage_qty,
  displayQty: b.display_qty || b.nil_qty,
  holdQty: b.hold_qty,
  stockMaintain: Number(b.stock_maintain || 0),
  description: b.description,
  status: b.status || "Active",
  isNil: b.is_nil,
  isCancelled: b.is_cancelled,
  isDeadStock: b.is_dead_stock,
  independentReturnedQty: Number(b.independent_returned_qty || 0),
  periodSoldQty: b.period_sold_qty !== undefined ? Number(b.period_sold_qty) : undefined,
  periodSalesCount: b.period_sales_count !== undefined ? Number(b.period_sales_count) : undefined,
  periodSalesDetails: Array.isArray(b.period_sales_details) ? b.period_sales_details : [],
});

const mapSale = (s: any): Sale => ({
  id: s.id,
  productId: s.product_id || null,
  batchId: s.batch_id || null,
  orderNo: s.order_no,
  customer: s.customer,
  clientPhone: s.client_phone,
  product: s.product,
  category: s.category,
  orderedQty: Number(s.ordered_qty || 0),
  deliveredQty: Number(s.delivered_qty || 0),
  pendingQty: Number(s.pending_qty || 0),
  cancelledQty: Number(s.cancelled_qty || 0),
  rate: Number(s.rate || 0),
  GST: Number(s.GST || 0),
  totalPrice: Number(s.total_price || 0),
  orderDate: s.order_date,
  valueCategory: s.value_category,
  batchNo: s.batch_no,
  damageQty: s.damage_qty,
  isDamageSale: Number(s.damage_qty || 0) > 0,
  remarks: s.remarks,
  status: s.status,
  stockCategory: s.stock_category,
  createdAt: s.created_at,
  updatedAt: s.updated_at,
  deliveredAt: s.delivered_at,
  deliveryDate: s.delivery_date ? String(s.delivery_date).slice(0, 10) : (s.delivered_at ? String(s.delivered_at).slice(0, 10) : undefined),
  estimatedDeliveryDate: s.estimated_delivery_date ? String(s.estimated_delivery_date).slice(0, 10) : undefined,
  isOrder: Boolean(s.is_order),
});

const mapSaleReturn = (r: any): SaleReturn => ({
  id: r.id,
  returnType: r.return_type || "independent",
  status: r.status || "Active",
  isCancelled: r.status === "Cancelled",
  cancelledAt: r.cancelled_at || null,
  cancelledBy: r.cancelled_by || null,
  cancelNotes: r.cancel_notes || null,
  salesId: r.sales_id || null,
  challanId: r.challan_id || null,
  challanNo: r.challan_no || null,
  idempotencyKey: r.idempotency_key || undefined,
  clientName: r.client_name,
  clientPhone: r.client_phone,
  priceCategory: r.price_category,
  receiveDate: r.receive_date,
  productName: r.product_name,
  quantity: Number(r.quantity),
  batchNo: r.batch_no,
  notes: r.notes,
  createdAt: r.created_at,
  allocatedQty: r.allocated_qty !== undefined ? Number(r.allocated_qty) : 0,
  remainingIndependentQty:
    r.status === "Cancelled"
      ? 0
      : r.remaining_independent_qty !== undefined
        ? Number(r.remaining_independent_qty)
        : r.return_type === "independent"
          ? Number(r.quantity || 0)
          : 0,
  allocations: Array.isArray(r.allocations) ? r.allocations : [],
});

const mapChallan = (c: any): Challan => ({
  id: c.id,
  productId: c.product_id || null,
  batchId: c.batch_id || null,
  challanNo: c.challan_no,
  salesId: c.sales_id,
  customer: c.customer,
  clientPhone: c.client_phone,
  product: c.product,
  batchNo: c.batch_no,
  quantity: Number(c.quantity || 0),
  createdAt: c.created_at,
  updatedAt: c.updated_at || c.created_at,
  deliveredAt: c.delivered_at,
  deliveryDate: c.delivery_date ? String(c.delivery_date).slice(0, 10) : (c.delivered_at ? String(c.delivered_at).slice(0, 10) : undefined),
  notes: c.notes,
  isPrinted: c.is_printed,
  isBuilt: c.is_built,
  billNo: c.bill_no || "",
  isChallanGenerated: c.is_challan_generated,
  isCancelled: c.is_cancelled,
  cancelledAt: c.cancelled_at,
  stockCategory: c.stock_category,
  returnedQty: c.returned_qty,
  restoredQty: c.restored_qty,
  isOrder: Boolean(c.is_order),
  status: c.status,
});

const mapPurchase = (p: any): Purchase => ({
  id: p.id,
  supplierName: p.supplier_name,
  supplierPhone: p.supplier_phone,
  productName: p.product_name,
  category: p.category,
  quantity: p.quantity,
  rate: Number(p.rate),
  totalAmount: Number(p.total_amount),
  batchNumber:
    p.batch_number && String(p.batch_number).trim()
      ? String(p.batch_number).trim()
      : "0",
  date: p.date,
});

const mapChallanNote = (n: any): ChallanNote => ({
  id: n.id,
  note: n.note,
  status: n.status,
  createdBy: n.created_by,
  createdAt: n.created_at,
  updatedAt: n.updated_at,
});

export const getProducts = () => request<Product[]>("/products");
export const addProduct = (p: Omit<Product, "id">) =>
  request<Product>("/products", { method: "POST", body: JSON.stringify(p) });

// Batches
export interface GetBatchesParams {
  page?: number;
  limit?: number;
  search?: string;
  category?: string;
  stockStatus?: string;
  isCancelled?: boolean | string;
  isDeadStock?: boolean | string;
  isNil?: boolean | string;
  product?: string;
  batch?: string;
  minSold?: number | string;
  maxSold?: number | string;
  soldType?: string;
  minAvailable?: number | string;
  maxAvailable?: number | string;
  availableType?: string;
  minStockMaintain?: number | string;
  maxStockMaintain?: number | string;
  stockMaintainType?: string;
  minHold?: number | string;
  maxHold?: number | string;
  holdType?: string;
  minDisplay?: number | string;
  maxDisplay?: number | string;
  displayType?: string;
  minDamage?: number | string;
  maxDamage?: number | string;
  damageType?: string;
  description?: string;
  updatedDate?: string;
  soldStartDate?: string;
  soldEndDate?: string;
}

export interface StockStats {
  totalSales: number;
  availableStock: number;
  totalHold?: number;
  totalDisplay: number;
  totalDamage: number;
}

export interface PaginatedBatchesResponse {
  data: StockBatch[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  stats?: StockStats;
}

export const getBatches = async (
  params: { soldStartDate?: string; soldEndDate?: string; category?: string } = {},
): Promise<StockBatch[]> => {
  const query = new URLSearchParams();
  if (params.soldStartDate) query.set("soldStartDate", params.soldStartDate);
  if (params.soldEndDate) query.set("soldEndDate", params.soldEndDate);
  if (params.category && params.category !== "all") query.set("category", params.category);
  const qStr = query.toString();
  const data = await request<any[]>(`/batches${qStr ? `?${qStr}` : ""}`);
  return data.map(mapBatch);
};

export const getDistinctColumnValues = async (
  column: "product_name" | "category" | "batch_number" | "supplier" | "description",
  search?: string,
): Promise<{ value: string; count: number }[]> => {
  const query = new URLSearchParams();
  query.set("column", column);
  if (search) query.set("search", search);
  return request<any[]>(`/batches/distinct-column-values?${query.toString()}`);
};

export const getBatchesPaginated = async (
  params: GetBatchesParams = {},
): Promise<PaginatedBatchesResponse> => {
  const query = new URLSearchParams();
  if (params.page !== undefined) query.set("page", String(params.page));
  if (params.limit !== undefined) query.set("limit", String(params.limit));
  if (params.search) query.set("search", params.search);
  if (params.category && params.category !== "all")
    query.set("category", params.category);
  if (params.stockStatus && params.stockStatus !== "all")
    query.set("stockStatus", params.stockStatus);
  if (params.isCancelled !== undefined)
    query.set("isCancelled", String(params.isCancelled));
  if (params.isDeadStock !== undefined)
    query.set("isDeadStock", String(params.isDeadStock));
  if (params.isNil !== undefined)
    query.set("isNil", String(params.isNil));
  if (params.product) query.set("product", params.product);
  if (params.batch) query.set("batch", params.batch);
  if (params.minSold !== undefined && params.minSold !== "")
    query.set("minSold", String(params.minSold));
  if (params.maxSold !== undefined && params.maxSold !== "")
    query.set("maxSold", String(params.maxSold));
  if (params.soldType) query.set("soldType", params.soldType);
  if (params.minAvailable !== undefined && params.minAvailable !== "")
    query.set("minAvailable", String(params.minAvailable));
  if (params.maxAvailable !== undefined && params.maxAvailable !== "")
    query.set("maxAvailable", String(params.maxAvailable));
  if (params.availableType) query.set("availableType", params.availableType);
  if (params.minStockMaintain !== undefined && params.minStockMaintain !== "")
    query.set("minStockMaintain", String(params.minStockMaintain));
  if (params.maxStockMaintain !== undefined && params.maxStockMaintain !== "")
    query.set("maxStockMaintain", String(params.maxStockMaintain));
  if (params.stockMaintainType) query.set("stockMaintainType", params.stockMaintainType);
  if (params.minHold !== undefined && params.minHold !== "")
    query.set("minHold", String(params.minHold));
  if (params.maxHold !== undefined && params.maxHold !== "")
    query.set("maxHold", String(params.maxHold));
  if (params.holdType) query.set("holdType", params.holdType);
  if (params.minDisplay !== undefined && params.minDisplay !== "")
    query.set("minDisplay", String(params.minDisplay));
  if (params.maxDisplay !== undefined && params.maxDisplay !== "")
    query.set("maxDisplay", String(params.maxDisplay));
  if (params.displayType) query.set("displayType", params.displayType);
  if (params.minDamage !== undefined && params.minDamage !== "")
    query.set("minDamage", String(params.minDamage));
  if (params.maxDamage !== undefined && params.maxDamage !== "")
    query.set("maxDamage", String(params.maxDamage));
  if (params.damageType) query.set("damageType", params.damageType);
  if (params.description) query.set("description", params.description);
  if (params.updatedDate) query.set("updatedDate", params.updatedDate);
  if (params.soldStartDate) query.set("soldStartDate", params.soldStartDate);
  if (params.soldEndDate) query.set("soldEndDate", params.soldEndDate);

  const res = await request<any>(`/batches?${query.toString()}`);
  return {
    data: (res.data || []).map(mapBatch),
    total: res.total || 0,
    page: res.page || 1,
    limit: res.limit || 50,
    totalPages: res.totalPages || 1,
    stats: res.stats,
  };
};
export const addBatch = (b: Omit<StockBatch, "id">) => {
  const body = {
    product_id: b.productId,
    product_code: b.productCode,
    product_name: b.productName,
    category: b.category,
    batch_number: b.batchNumber,
    supplier: b.supplier,
    quantity: b.quantity,
    rate: b.rate,
    date: b.date,
    available_qty: b.availableQty,
    damage_qty: b.damageQty,
    display_qty: b.displayQty,
    stock_maintain: b.stockMaintain || 0,
    description: b.description,
    status: b.status || "Active",
    is_nil: b.isNil || false,
    is_cancelled: b.isCancelled || false,
    is_dead_stock: b.isDeadStock || false,
  };
  return request<any>("/batches", {
    method: "POST",
    body: JSON.stringify(body),
  }).then(mapBatch);
};
export const updateBatch = (id: string, updates: Partial<StockBatch>) => {
  const body: any = {};
  if (updates.availableQty !== undefined)
    body.available_qty = updates.availableQty;
  if (updates.damageQty !== undefined) body.damage_qty = updates.damageQty;
  if (updates.displayQty !== undefined) body.display_qty = updates.displayQty;
  if (updates.stockMaintain !== undefined)
    body.stock_maintain = updates.stockMaintain;
  if (updates.quantity !== undefined) body.quantity = updates.quantity;
  if (updates.rate !== undefined) body.rate = updates.rate;
  if (updates.productName) body.product_name = updates.productName;
  if (updates.category) body.category = updates.category;
  if (updates.batchNumber !== undefined)
    body.batch_number = updates.batchNumber || "0";
  if (updates.supplier) body.supplier = updates.supplier;
  if (updates.description !== undefined) body.description = updates.description;
  if (updates.status !== undefined) body.status = updates.status;
  if (updates.isNil !== undefined) body.is_nil = updates.isNil;
  if (updates.isCancelled !== undefined)
    body.is_cancelled = updates.isCancelled;
  if (updates.isDeadStock !== undefined)
    body.is_dead_stock = updates.isDeadStock;
  if (updates.date !== undefined) body.date = updates.date;

  return request<any>(`/batches/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  }).then(mapBatch);
};
export const deleteBatch = (id: string) =>
  request(`/batches/${id}`, { method: "DELETE" });

export interface OpeningStockImportRowInput {
  rowNumber: number;
  productName: string;
  category: string;
  batchNum: string;
  supplier: string;
  date: string;
  availableQty: number | string;
  damageQty: number | string;
  displayQty: number | string;
  description: string;
  isNil: boolean | string;
  isCancelled: boolean | string;
}

export interface OpeningStockImportIssue {
  rowNumber: number;
  productName: string;
  batchNum: string;
  message: string;
  reasonCode?: string;
}

export interface OpeningStockCategorySummary {
  category: string;
  products: number;
  batches: number;
  availableQty: number;
  damageQty: number;
  displayQty: number;
  totalQty: number;
}

export interface OpeningStockPreviewResponse {
  canImport: boolean;
  totalRows: number;
  validRowCount: number;
  totalProducts: number;
  totalBatches: number;
  totals: {
    availableQty: number;
    damageQty: number;
    displayQty: number;
    totalQty: number;
  };
  totalsByCategory: OpeningStockCategorySummary[];
  rows: Array<{
    rowNumber: number;
    productName: string;
    category: string;
    batchNum: string;
    supplier: string;
    date: string;
    availableQty: number;
    damageQty: number;
    displayQty: number;
    quantity: number;
    description: string;
    isNil: boolean;
    isCancelled: boolean;
  }>;
  validationErrors: OpeningStockImportIssue[];
  conflicts: OpeningStockImportIssue[];
}

export interface OpeningStockImportResponse {
  success: boolean;
  importedCount: number;
  totalProducts: number;
  totalBatches: number;
  totals: {
    availableQty: number;
    damageQty: number;
    displayQty: number;
    totalQty: number;
  };
  totalsByCategory: OpeningStockCategorySummary[];
  batches: StockBatch[];
}

export const previewOpeningStockImport = (rows: OpeningStockImportRowInput[]) =>
  request<OpeningStockPreviewResponse>("/opening-stock/preview", {
    method: "POST",
    body: JSON.stringify({ rows }),
  });

export const importOpeningStock = (rows: OpeningStockImportRowInput[]) =>
  request<OpeningStockImportResponse>("/opening-stock/import", {
    method: "POST",
    body: JSON.stringify({ rows }),
  });

// Purchases
export const getPurchases = async () =>
  (await request<any[]>("/purchases")).map(mapPurchase);
export const addPurchase = (p: Omit<Purchase, "id">) => {
  const body = {
    supplier_name: p.supplierName,
    supplier_phone: p.supplierPhone,
    product_name: p.productName,
    category: p.category,
    quantity: p.quantity,
    rate: p.rate,
    total_amount: p.totalAmount,
    batch_number: p.batchNumber,
    date: p.date,
  };
  return request<any>("/purchases", {
    method: "POST",
    body: JSON.stringify(body),
  }).then(mapPurchase);
};
export const updatePurchase = (id: string, updates: Partial<Purchase>) => {
  const body: any = {};
  if (updates.supplierName !== undefined) body.supplier_name = updates.supplierName;
  if (updates.supplierPhone !== undefined) body.supplier_phone = updates.supplierPhone;
  if (updates.productName !== undefined) body.product_name = updates.productName;
  if (updates.quantity !== undefined) body.quantity = updates.quantity;
  if (updates.batchNumber !== undefined) body.batch_number = updates.batchNumber;
  if (updates.category !== undefined) body.category = updates.category;
  if (updates.date !== undefined) body.date = updates.date;
  return request<any>(`/purchases/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  }).then(mapPurchase);
};
export const deletePurchase = (id: string) =>
  request(`/purchases/${id}`, { method: "DELETE" });

// Holds
const mapHold = (h: any): Hold => ({
  id: h.id,
  clientName: h.client_name,
  clientPhone: h.client_phone,
  productName: h.product_name,
  category: h.category,
  quantity: h.quantity,
  batchNo: h.batch_no,
  holdDate: h.hold_date,
  status: h.status,
});
export const getHolds = async () =>
  (await request<any[]>("/holds")).map(mapHold);
export const addHold = (h: Omit<Hold, "id" | "status">) => {
  const body = {
    client_name: h.clientName,
    client_phone: h.clientPhone,
    product_name: h.productName,
    category: h.category,
    quantity: h.quantity,
    batch_no: h.batchNo,
    hold_date: h.holdDate,
  };
  return request<any>("/holds", {
    method: "POST",
    body: JSON.stringify(body),
  }).then(mapHold);
};
export const releaseHold = (id: string) =>
  request(`/holds/${id}`, { method: "DELETE" });
export const cancelHold = (id: string) =>
  request(`/holds/cancel/${id}`, { method: "DELETE" });
export const updateHoldGroup = (payload: {
  holdIds: string | string[];
  clientName: string;
  clientPhone?: string;
  category?: string;
  holdDate?: string;
  items: {
    productName: string;
    quantity: number;
    batchNo?: string;
  }[];
}) =>
  request<{ success: boolean; holds: any[] }>("/holds/group", {
    method: "PUT",
    body: JSON.stringify(payload),
  });

// Dashboard
export interface DashboardStats {
  totalStock: number;
  pendingDeliveries: number;
  todaySalesQty?: number;
  todayPurchasesQty?: number;
  todaySales: number;
  todayPurchases: number;
  todaySalesAmount?: number;
  todayPurchasesAmount?: number;
  todayChallans: number;
  catDist: { name: string; value: number }[];
  monthlyComparison?: { month: string; salesQty: number; purchaseQty: number; sales?: number; purchase?: number }[];
  monthlySales: { month: string; sales: number; salesQty?: number; purchaseQty?: number }[];
}

export const getDashboardStats = () => request<DashboardStats>("/dashboard/stats");

// Sales
export const getSales = async (options?: { pendingOnly?: boolean }) => {
  const query = options?.pendingOnly ? "?pendingOnly=true" : "";
  return (await request<any[]>(`/sales${query}`)).map(mapSale);
};
export const addSale = (
  s: Omit<Sale, "id" | "pendingQty" | "deliveredQty" | "orderNo"> & { status?: string },
) => {
  const body = {
    customer: s.customer,
    client_phone: s.clientPhone,
    product: s.product,
    category: s.category,
    ordered_qty: s.orderedQty,
    remarks: s.remarks,
    value_category: s.valueCategory,
    batch_no: s.batchNo,
    damage_qty: s.damageQty || 0,
    stock_category: s.stockCategory || "Available",
    order_date: s.orderDate,
    status: s.status,
  };
  return request<any>("/sales", {
    method: "POST",
    body: JSON.stringify(body),
  }).then(mapSale);
};
export const addSaleBulk = (payload: {
  customer: string;
  clientPhone: string;
  orderDate: string;
  status: string;
  remarks?: string;
  category: string;
  items: any[];
}) => {
  return request<any[]>("/sales/bulk", {
    method: "POST",
    body: JSON.stringify(payload),
  });
};
export const updateSale = (id: string, updates: Partial<Sale>) => {
  const body: any = {};
  if (updates.customer !== undefined) body.customer = updates.customer;
  if (updates.clientPhone !== undefined)
    body.client_phone = updates.clientPhone;
  if (updates.product !== undefined) body.product = updates.product;
  if (updates.orderedQty !== undefined) body.ordered_qty = updates.orderedQty;
  if (updates.category !== undefined) body.category = updates.category;
  if (updates.damageQty !== undefined) body.damage_qty = updates.damageQty;
  if (updates.remarks !== undefined) body.remarks = updates.remarks;
  if (updates.stockCategory !== undefined)
    body.stock_category = updates.stockCategory;
  if (updates.batchNo !== undefined) body.batch_no = updates.batchNo;
  if (updates.status !== undefined) body.status = updates.status;
  if (updates.estimatedDeliveryDate !== undefined)
    body.estimated_delivery_date = updates.estimatedDeliveryDate;
  if (updates.isOrder !== undefined)
    body.is_order = updates.isOrder;
  return request<any>(`/sales/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  }).then(mapSale);
};
export const deleteSale = (id: string) =>
  request(`/sales/${id}`, { method: "DELETE" });

// Sales Returns
export const getSalesReturns = async () =>
  (await request<any[]>("/sales-returns")).map(mapSaleReturn);
export const addSalesReturn = (r: Omit<SaleReturn, "id" | "createdAt">) => {
  const body: any = {
    client_name: r.clientName,
    client_phone: r.clientPhone,
    price_category: r.priceCategory,
    receive_date: r.receiveDate,
    product_name: r.productName,
    quantity: r.quantity,
    batch_no: r.batchNo,
    notes: r.notes,
    return_type: r.returnType || (r.challanId || r.salesId ? "sales_linked" : "independent"),
  };
  if (r.challanId !== undefined) body.challan_id = r.challanId;
  if (r.salesId !== undefined) body.sales_id = r.salesId;
  if (r.challanNo !== undefined) body.challan_no = r.challanNo;
  if (r.idempotencyKey !== undefined) body.idempotency_key = r.idempotencyKey;
  return request<any>("/sales-returns", {
    method: "POST",
    body: JSON.stringify(body),
  }).then(mapSaleReturn);
};

export const updateSalesReturn = (
  id: string,
  updates: Partial<SaleReturn> & { batchId?: string | null; editIdempotencyKey?: string },
) => {
  const body: any = {};
  if (updates.clientName !== undefined) body.client_name = updates.clientName;
  if (updates.clientPhone !== undefined) body.client_phone = updates.clientPhone;
  if (updates.priceCategory !== undefined) body.price_category = updates.priceCategory;
  if (updates.receiveDate !== undefined) body.receive_date = updates.receiveDate;
  if (updates.productName !== undefined) body.product_name = updates.productName;
  if (updates.quantity !== undefined) body.quantity = updates.quantity;
  if (updates.batchNo !== undefined) body.batch_no = updates.batchNo;
  if (updates.batchId !== undefined) body.batch_id = updates.batchId;
  if (updates.notes !== undefined) body.notes = updates.notes;
  if (updates.returnType !== undefined) body.return_type = updates.returnType;
  if (updates.challanId !== undefined) body.challan_id = updates.challanId;
  if (updates.salesId !== undefined) body.sales_id = updates.salesId;
  if (updates.editIdempotencyKey !== undefined) body.edit_idempotency_key = updates.editIdempotencyKey;

  return request<any>(`/sales-returns/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  }).then(mapSaleReturn);
};

export const deleteSalesReturn = (id: string) =>
  request(`/sales-returns/${id}`, { method: "DELETE" });

export const cancelSalesReturn = (
  id: string,
  payload?: { cancelDate?: string; notes?: string },
) =>
  request<{
    success: boolean;
    alreadyCancelled: boolean;
    salesReturn: SaleReturn;
    reversedQty: number;
  }>(`/sales-returns/${id}/cancel`, {
    method: "POST",
    body: JSON.stringify(payload || {}),
  }).then((res) => ({
    ...res,
    salesReturn: mapSaleReturn(res.salesReturn),
  }));

export const allocateIndependentReturn = (
  salesReturnId: string,
  payload: {
    salesId?: string;
    orderNo?: string;
    challanId: string;
    allocatedQty: number;
    idempotencyKey?: string;
    notes?: string;
  },
) =>
  request<any>(`/sales-returns/${encodeURIComponent(salesReturnId)}/allocate`, {
    method: "POST",
    body: JSON.stringify(payload),
  });

// Challans
export const getChallans = async () =>
  (await request<any[]>("/challans")).map(mapChallan);
export const generatePendingGroupChallan = (orderNo: string, salesIds?: (number | string)[]) =>
  request<any[]>("/challans/group/generate-pending", {
    method: "POST",
    body: JSON.stringify({ orderNo, salesIds }),
  }).then(list => list.map(mapChallan));
export const classifyPendingOrder = (params: {
  orderNo?: string;
  challanNo?: string;
  salesIds?: (string | number)[];
  isOrder: boolean;
}) =>
  request<{ success: boolean; isOrder: boolean }>("/sales/classify-order", {
    method: "PUT",
    body: JSON.stringify(params),
  });
export const addChallan = (
  c: Omit<Challan, "id" | "challanNo"> & { status?: string },
) => {
  const body = {
    sales_id: c.salesId,
    quantity: c.quantity,
    batch_no: c.batchNo,
    notes: c.notes,
    stock_category: c.stockCategory || "Available",
    status: c.status || "Pending",
  };
  return request<any>("/challans", {
    method: "POST",
    body: JSON.stringify(body),
  }).then(mapChallan);
};
export const updateChallan = (id: string, updates: Partial<Challan>) => {
  const body: any = {};
  if (updates.customer !== undefined) body.customer = updates.customer;
  if (updates.product !== undefined) body.product = updates.product;
  if (updates.quantity !== undefined) body.quantity = updates.quantity;
  if (updates.batchNo !== undefined) body.batch_no = updates.batchNo;
  if (updates.notes !== undefined) body.notes = updates.notes;
  if (updates.isPrinted !== undefined) body.is_printed = updates.isPrinted;
  if (updates.isBuilt !== undefined) body.is_built = updates.isBuilt;
  if (updates.billNo !== undefined) body.bill_no = updates.billNo;
  if (updates.isChallanGenerated !== undefined) body.is_challan_generated = updates.isChallanGenerated;
  if (updates.stockCategory !== undefined)
    body.stock_category = updates.stockCategory;
  if (updates.status !== undefined) body.status = updates.status;
  return request<any>(`/challans/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  }).then(mapChallan);
};
export const updateOrderGroup = (
  orderNo: string,
  payload: ChallanGroupUpdate,
) =>
  request<any>(`/orders/group/${encodeURIComponent(orderNo)}`, {
    method: "PUT",
    body: JSON.stringify({
      customer: payload.customer || payload.clientName,
      client_phone: payload.client_phone || payload.clientPhone,
      date: payload.date,
      ...(payload.originalSalesIds !== undefined ? { originalSalesIds: payload.originalSalesIds } : {}),
      ...(payload.removedSalesIds !== undefined ? { removedSalesIds: payload.removedSalesIds } : {}),
      items: payload.items.map((item) => ({
        id: item.id,
        salesId: item.salesId,
        ...(item.mergedIds && item.mergedIds.length > 0 ? { mergedIds: item.mergedIds } : {}),
        ...(item.mergedSalesIds && item.mergedSalesIds.length > 0 ? { mergedSalesIds: item.mergedSalesIds } : {}),
        product: item.productName || item.product,
        quantity: item.quantity,
        batch_no: item.batchNo,
        notes: item.notes,
        stock_category:
          item.stockCategory || item.stock_category || "Available",
      })),
    }),
  });
export const updateChallanGroup = (
  challanNumber: string,
  payload: ChallanGroupUpdate,
) =>
  request<any>(`/challans/group/${encodeURIComponent(challanNumber)}`, {
    method: "PUT",
    body: JSON.stringify({
      customer: payload.customer || payload.clientName,
      client_phone: payload.client_phone || payload.clientPhone,
      date: payload.date,
      ...(payload.originalSalesIds !== undefined ? { originalSalesIds: payload.originalSalesIds } : {}),
      ...(payload.removedSalesIds !== undefined ? { removedSalesIds: payload.removedSalesIds } : {}),
      ...(payload.originalChallanIds !== undefined ? { originalChallanIds: payload.originalChallanIds } : {}),
      ...(payload.removedChallanIds !== undefined ? { removedChallanIds: payload.removedChallanIds } : {}),
      items: payload.items.map((item) => ({
        id: item.id,
        salesId: item.salesId,
        ...(item.mergedIds && item.mergedIds.length > 0 ? { mergedIds: item.mergedIds } : {}),
        ...(item.mergedSalesIds && item.mergedSalesIds.length > 0 ? { mergedSalesIds: item.mergedSalesIds } : {}),
        product: item.productName || item.product,
        quantity: item.quantity,
        batch_no: item.batchNo,
        notes: item.notes,
        stock_category:
          item.stockCategory || item.stock_category || "Available",
      })),
    }),
  });
export const updateDeliveredOrderGroup = (
  challanNumber: string,
  payload: ChallanGroupUpdate,
) =>
  request<any>(`/delivered-orders/group/${encodeURIComponent(challanNumber)}`, {
    method: "PUT",
    body: JSON.stringify({
      customer: payload.customer || payload.clientName,
      client_phone: payload.client_phone || payload.clientPhone,
      date: payload.date,
      ...(payload.originalChallanIds !== undefined ? { originalChallanIds: payload.originalChallanIds } : {}),
      ...(payload.removedChallanIds !== undefined ? { removedChallanIds: payload.removedChallanIds } : {}),
      ...(payload.originalSalesIds !== undefined ? { originalSalesIds: payload.originalSalesIds } : {}),
      ...(payload.removedSalesIds !== undefined ? { removedSalesIds: payload.removedSalesIds } : {}),
      items: payload.items.map((item) => ({
        id: item.id,
        salesId: item.salesId,
        ...(item.mergedIds && item.mergedIds.length > 0 ? { mergedIds: item.mergedIds } : {}),
        ...(item.mergedSalesIds && item.mergedSalesIds.length > 0 ? { mergedSalesIds: item.mergedSalesIds } : {}),
        product: item.productName || item.product,
        quantity: item.quantity,
        batch_no: item.batchNo,
        notes: item.notes,
        stock_category:
          item.stockCategory || item.stock_category || "Available",
      })),
    }),
  });
export const deleteChallan = (id: string) =>
  request(`/challans/${id}`, { method: "DELETE" });
export const deleteChallanGroup = (challanNumber: string) =>
  request(`/challans/group/${encodeURIComponent(challanNumber)}`, { method: "DELETE" });
export const cancelChallanGroup = (challanNumber: string) =>
  request<any>(`/challans/cancel/${encodeURIComponent(challanNumber)}`, {
    method: "PUT",
  });
export const getCancelOrderPreview = (idOrOrderNo: string) =>
  request<CancelOrderPreview>(
    `/sales/${encodeURIComponent(idOrOrderNo)}/cancel-preview`,
  );

export const cancelSalesOrder = (
  idOrOrderNo: string,
  payload?: { allocations?: CancelOrderAllocationInput[] },
) =>
  request<any>(`/sales/${encodeURIComponent(idOrOrderNo)}/cancel`, {
    method: "PUT",
    ...(payload && payload.allocations && payload.allocations.length > 0
      ? { body: JSON.stringify({ allocations: payload.allocations }) }
      : {}),
  });
export const cancelPendingDeliveryGroup = (groupKey: string) =>
  request<any>(`/pending-orders/group/${encodeURIComponent(groupKey)}/cancel`, {
    method: "PUT",
  });
export const deliverPendingChallan = (id: string) =>
  request<any>(`/challans/deliver/${id}`, { method: "PUT" });
export const confirmSale = (id: string) =>
  request<any>(`/sales/${id}/confirm`, { method: "PUT" });
export const deliverSale = (id: string) =>
  request<any>(`/sales/${id}/deliver`, { method: "PUT" });
export const confirmChallanGroup = (challanNo: string) =>
  request<any>(`/challans/group/${encodeURIComponent(challanNo)}/confirm`, { method: "PUT" });
export const deliverChallanGroup = (challanNo: string, deliveryDate?: string) =>
  request<any>(`/challans/group/${encodeURIComponent(challanNo)}/deliver`, {
    method: "PUT",
    body: deliveryDate ? JSON.stringify({ deliveryDate }) : undefined,
  });
export const updateChallanGroupBillNo = (challanNo: string, billNo: string) =>
  request<any>(`/challans/group/${encodeURIComponent(challanNo)}/bill`, {
    method: "PUT",
    body: JSON.stringify({ billNo }),
  });
// Users
export const getUsers = () => request<User[]>("/users");
export const addUser = (u: Omit<User, "id">) =>
  request<User>("/users", { method: "POST", body: JSON.stringify(u) });
export const deleteUser = (id: string) =>
  request(`/users/${id}`, { method: "DELETE" });

// --- Clients ---
const mapClient = (c: any): Client => ({
  id: c.id,
  name: c.name,
  nameGujarati: c.name_gujarati || c.nameGujarati || "",
  phone: c.phone,
  priceCategory: c.price_category,
  createdAt: c.created_at,
});
export const getClients = () =>
  request<any[]>("/clients").then((data) => data.map(mapClient));
export const addClient = (c: Partial<Client>) =>
  request<any>("/clients", {
    method: "POST",
    body: JSON.stringify({
      name: c.name,
      name_gujarati: c.nameGujarati,
      phone: c.phone,
      price_category: c.priceCategory,
    }),
  }).then(mapClient);
export const updateClient = (id: string, c: Partial<Client>) =>
  request<any>(`/clients/${id}`, {
    method: "PUT",
    body: JSON.stringify({
      name: c.name,
      name_gujarati: c.nameGujarati,
      phone: c.phone,
      price_category: c.priceCategory,
    }),
  }).then(mapClient);
export const deleteClient = (id: string) =>
  request(`/clients/${id}`, { method: "DELETE" });

export const addClientBulk = (
  clients: Array<{ name: string; phone?: string; priceCategory?: string }>
) =>
  request<{ success: boolean; count: number; skippedCount: number; clients: any[]; skipped: any[] }>("/clients/bulk", {
    method: "POST",
    body: JSON.stringify(
      clients.map((c) => ({
        name: c.name,
        phone: c.phone || "",
        price_category: c.priceCategory || "Regular",
      }))
    ),
  });

export const downloadClientTemplate = () => {
  const sampleData = [
    {
      "Name": "Sample Client Ltd",
      "Phone": "9876543210",
      "Price Category": "Regular",
    },
    {
      "Name": "Quality Timber Co.",
      "Phone": "9123456789",
      "Price Category": "Premium",
    },
  ];
  const worksheet = XLSX.utils.json_to_sheet(sampleData);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, "Clients Template");
  XLSX.writeFile(workbook, "client_import_template.xlsx");
};

// Challan Notes
export const getChallanNotes = (status?: "Pending" | "Completed") => {
  const query = status ? `?status=${status}` : "";
  return request<any[]>(`/challan-notes${query}`).then((rows) =>
    rows.map(mapChallanNote),
  );
};

export const addChallanNote = (note: string, createdBy?: string) =>
  request<any>("/challan-notes", {
    method: "POST",
    body: JSON.stringify({ note, createdBy }),
  }).then(mapChallanNote);

export const updateChallanNoteStatus = (
  id: string,
  status: "Pending" | "Completed",
) =>
  request<any>(`/challan-notes/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ status }),
  }).then(mapChallanNote);

export const deleteChallanNote = (id: string) =>
  request<{ success: boolean; deleted: any }>(`/challan-notes/${id}`, {
    method: "DELETE",
  });

// Auth
export const login = async (
  email: string,
  password: string,
): Promise<User | null> => {
  try {
    const user = await request<User>("/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
    localStorage.setItem("erp_currentUser", JSON.stringify(user));
    return user;
  } catch {
    return null;
  }
};
export const logout = () => localStorage.removeItem("erp_currentUser");
export const getCurrentUser = (): User | null => {
  try {
    return JSON.parse(localStorage.getItem("erp_currentUser") || "null");
  } catch {
    return null;
  }
};

// Export CSV
export const getRecentBatchUpdateProducts = () =>
  request<{ productIds: string[]; productNames: string[] }>(
    "/sales/recent-batch-updates",
  );

export const getDailyExportLedger = (params: {
  startDate: string;
  endDate: string;
  viewMode?: "product" | "product_batch";
  category?: string;
  search?: string;
}) => {
  const qs = new URLSearchParams();
  qs.set("startDate", params.startDate);
  qs.set("endDate", params.endDate);
  if (params.viewMode) qs.set("viewMode", params.viewMode);
  if (params.category && params.category !== "all") qs.set("category", params.category);
  if (params.search && params.search.trim()) qs.set("search", params.search.trim());
  return request<{
    startDate: string;
    endDate: string;
    viewMode: string;
    isHistoricalEnd: boolean;
    items: any[];
  }>(`/daily-export/ledger?${qs.toString()}`);
};

export const getDailyExportLedgerTransactions = (params: {
  batchId?: string | null;
  batchNo?: string | null;
  productId?: string | null;
  productName?: string;
  unresolvedOnly?: boolean;
  startDate: string;
  endDate: string;
}) => {
  const qs = new URLSearchParams();
  qs.set("startDate", params.startDate);
  qs.set("endDate", params.endDate);
  if (params.batchId) qs.set("batchId", params.batchId);
  if (params.batchNo) qs.set("batchNo", params.batchNo);
  if (params.productId) qs.set("productId", params.productId);
  if (params.productName) qs.set("productName", params.productName);
  if (params.unresolvedOnly) qs.set("unresolvedOnly", "true");
  return request<any[]>(`/daily-export/ledger/transactions?${qs.toString()}`);
};

export const exportCSV = (
  data: Record<string, unknown>[],
  filename: string,
) => {
  if (!data.length) return;
  const headers = Object.keys(data[0]);
  const csv = [
    headers.map((h) => `"${String(h).replace(/"/g, '""')}"`).join(","),
    ...data.map((r) =>
      headers
        .map((h) => `"${String(r[h] ?? "").replace(/"/g, '""')}"`)
        .join(","),
    ),
  ].join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
};

// Date timezone-safe helper
export const getLocalDateString = (date = new Date()) => {
  return date.toLocaleDateString('en-CA'); // formats as YYYY-MM-DD
};

export const formatLocalDate = (dateStr: string | null | undefined): string => {
  if (!dateStr) return '';
  const clean = String(dateStr).trim().slice(0, 10);
  if (clean.length === 10 && clean.includes('-')) {
    const parts = clean.split('-');
    if (parts.length === 3) {
      if (parts[0].length === 4) {
        // YYYY-MM-DD
        return `${parts[2]}-${parts[1]}-${parts[0]}`;
      } else if (parts[2].length === 4) {
        // DD-MM-YYYY
        return `${parts[0]}-${parts[1]}-${parts[2]}`;
      }
    }
  }
  return clean;
};

// WhatsApp
export const generateWhatsAppLink = (phone: string, message: string) => {
  const cleaned = phone.replace(/\D/g, "");
  return `https://wa.me/${cleaned}?text=${encodeURIComponent(message)}`;
};

// Categories
export const CATEGORIES = [
  "FINE TOUCH",
  "FINE TOUCH LITE",
  "FINOBLE",
  "REAL PLUS",
  "REAL TOUCH",
  "ROXX LAM",
  "KIWI DECOR",
  "ELITE LAM",
  "ACRIKA",
  "KALAA",
  "YOUR DECOR",
];
