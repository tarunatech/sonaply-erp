import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import SalesPage from "@/pages/SalesPage";
import SalesReturnPage, { buildSalesReturnCsvRows } from "@/pages/SalesReturnPage";
import StockList from "@/pages/StockList";
import DeliveredDeliveries from "@/pages/DeliveredDeliveries";
import PendingDeliveries from "@/pages/PendingDeliveries";
import PurchasePage from "@/pages/PurchasePage";
import ChallanPage from "@/pages/ChallanPage";
import { mapBackendLedgerToSnapshots, buildProductIndex } from "@/pages/DailyExport";
import type { CancelOrderAllocationInput, CancelOrderPreview, Challan, ChallanGroupItem, ChallanGroupUpdate, PaginatedBatchesResponse, Sale, SaleReturn, StockBatch } from "@/lib/store";

const mockNavigate = vi.fn();

vi.mock("react-router-dom", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

const mockToast = vi.fn();
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

const mockUpdateOrderGroup = vi.fn<(orderNo: string, payload: ChallanGroupUpdate) => Promise<{ success: boolean }>>();
const mockGetSales = vi.fn<() => Promise<Sale[]>>();
const mockGetBatches = vi.fn<() => Promise<StockBatch[]>>();
const mockGetBatchesPaginated = vi.fn<() => Promise<PaginatedBatchesResponse>>();
const mockGetDistinctColumnValues = vi.fn<() => Promise<{ value: string; count: number }[]>>();
const mockGetClients = vi.fn();
const mockGetChallans = vi.fn<() => Promise<Challan[]>>();
const mockGetProducts = vi.fn();
const mockGetPurchases = vi.fn();
const mockGetRecentBatchUpdateProducts = vi.fn();
const mockGetSalesReturns = vi.fn<() => Promise<SaleReturn[]>>();
const mockUpdateSalesReturn = vi.fn<(id: string, updates: Partial<SaleReturn>) => Promise<SaleReturn>>();
const mockCancelSalesReturn = vi.fn<(id: string, payload?: { cancelDate?: string; notes?: string }) => Promise<{ success: boolean; alreadyCancelled: boolean; salesReturn: SaleReturn; reversedQty: number }>>();
const mockAllocateIndependentReturn = vi.fn();
const mockAddChallan = vi.fn();
const mockCancelPendingDeliveryGroup = vi.fn();
const mockGetCancelOrderPreview = vi.fn<(idOrOrderNo: string) => Promise<CancelOrderPreview>>();
const mockCancelSalesOrder = vi.fn<(idOrOrderNo: string, payload?: { allocations?: CancelOrderAllocationInput[] }) => Promise<{ success: boolean; totalRestoredQty?: number; alreadyCancelled?: boolean }>>();
const mockExportCSV = vi.fn<(data: Record<string, unknown>[], filename: string) => void>();
const mockUpdateChallan = vi.fn<() => Promise<unknown>>();
const mockGetChallanNotes = vi.fn<() => Promise<unknown[]>>();

vi.mock("@/lib/utils", async () => {
  const actual = await vi.importActual<typeof import("@/lib/utils")>("@/lib/utils");
  return {
    ...actual,
    transliterateToGujarati: vi.fn(async (text: string) => (text === "savli" ? "સાવલી" : text)),
  };
});

vi.mock("@/lib/store", async () => {
  const actual = await vi.importActual<typeof import("@/lib/store")>("@/lib/store");
  return {
    ...actual,
    getSales: () => mockGetSales(),
    getBatches: () => mockGetBatches(),
    getBatchesPaginated: () => mockGetBatchesPaginated(),
    getDistinctColumnValues: () => mockGetDistinctColumnValues(),
    getClients: () => mockGetClients(),
    getChallans: () => mockGetChallans(),
    getProducts: () => mockGetProducts(),
    getPurchases: () => mockGetPurchases(),
    getRecentBatchUpdateProducts: () => mockGetRecentBatchUpdateProducts(),
    getSalesReturns: () => mockGetSalesReturns(),
    updateSalesReturn: (id: string, updates: Partial<SaleReturn>) => mockUpdateSalesReturn(id, updates),
    cancelSalesReturn: (id: string, payload?: { cancelDate?: string; notes?: string }) => mockCancelSalesReturn(id, payload),
    allocateIndependentReturn: (id: string, payload: unknown) => mockAllocateIndependentReturn(id, payload),
    addChallan: (payload: unknown) => mockAddChallan(payload),
    cancelPendingDeliveryGroup: (groupKey: string) => mockCancelPendingDeliveryGroup(groupKey),
    getCancelOrderPreview: (idOrOrderNo: string) => mockGetCancelOrderPreview(idOrOrderNo),
    cancelSalesOrder: (idOrOrderNo: string, payload?: { allocations?: CancelOrderAllocationInput[] }) => mockCancelSalesOrder(idOrOrderNo, payload),
    updateOrderGroup: (orderNo: string, payload: ChallanGroupUpdate) => mockUpdateOrderGroup(orderNo, payload),
    exportCSV: (data: Record<string, unknown>[], filename: string) => mockExportCSV(data, filename),
    updateChallan: () => mockUpdateChallan(),
    getChallanNotes: () => mockGetChallanNotes(),
  };
});

const fixtureSales: Sale[] = [
  {
    id: "sale-e202",
    orderNo: "ORD-MXZNZAD6",
    customer: "ansh",
    clientPhone: "7485667589",
    product: "E 202",
    category: "ELITE LAM",
    orderedQty: 10,
    deliveredQty: 0,
    pendingQty: 10,
    orderDate: "2026-12-23",
    valueCategory: "Standard",
    batchNo: "0",
    stockCategory: "Available",
    status: "Pending",
    remarks: "",
  },
  {
    id: "sale-acr145",
    orderNo: "ORD-MXZNZAD6",
    customer: "ansh",
    clientPhone: "7485667589",
    product: "ACR 145",
    category: "ACRIKA",
    orderedQty: 10,
    deliveredQty: 0,
    pendingQty: 10,
    orderDate: "2026-12-23",
    valueCategory: "Standard",
    batchNo: "S-33",
    stockCategory: "Available",
    status: "Pending",
    remarks: "",
  },
];

const fixtureBatches: StockBatch[] = [
  {
    id: "batch-e202",
    productId: "prod-e202",
    productName: "E 202",
    category: "ELITE LAM",
    batchNumber: "0",
    supplier: "PALEX",
    quantity: 75,
    rate: 0,
    date: "2026-08-08",
    availableQty: 65,
    damageQty: 0,
    displayQty: 0,
    holdQty: 0,
    status: "Active",
  },
  {
    id: "batch-acr145",
    productId: "prod-acr145",
    productName: "ACR 145",
    category: "ACRIKA",
    batchNumber: "S-33",
    supplier: "SUN",
    quantity: 20,
    rate: 0,
    date: "2026-10-26",
    availableQty: 10,
    damageQty: 0,
    displayQty: 0,
    holdQty: 0,
    status: "Active",
  },
];

const fixtureChallans: Challan[] = [
  {
    id: "ch-e202",
    challanNo: "CH-0184",
    salesId: "sale-e202",
    customer: "ansh",
    clientPhone: "7485667589",
    product: "E 202",
    batchNo: "0",
    quantity: 10,
    createdAt: "2026-12-23",
    stockCategory: "Available",
    status: "Pending",
    isCancelled: false,
  },
  {
    id: "ch-acr145",
    challanNo: "CH-0184",
    salesId: "sale-acr145",
    customer: "ansh",
    clientPhone: "7485667589",
    product: "ACR 145",
    batchNo: "S-33",
    quantity: 10,
    createdAt: "2026-12-23",
    stockCategory: "Available",
    status: "Pending",
    isCancelled: false,
  },
];

function switchToTab(tab: HTMLElement) {
  fireEvent.mouseDown(tab, { button: 0 });
  fireEvent.click(tab);
}

describe("Sales Order Edit & Filter Safety", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSales.mockResolvedValue(fixtureSales);
    mockGetBatches.mockResolvedValue(fixtureBatches);
    mockGetBatchesPaginated.mockResolvedValue({
      data: fixtureBatches,
      total: fixtureBatches.length,
      page: 1,
      limit: 50,
      totalPages: 1,
    });
    mockGetDistinctColumnValues.mockResolvedValue([]);
    mockGetClients.mockResolvedValue([
      { id: "client-1", name: "ansh", phone: "7485667589", priceCategory: "Regular", createdAt: "2026-08-08" },
    ]);
    mockGetChallans.mockResolvedValue(fixtureChallans);
    mockGetProducts.mockResolvedValue([]);
    mockGetPurchases.mockResolvedValue([]);
    mockGetRecentBatchUpdateProducts.mockResolvedValue({ productIds: [], productNames: [] });
    mockGetSalesReturns.mockResolvedValue([]);
    mockAllocateIndependentReturn.mockResolvedValue({ success: true });
    mockAddChallan.mockResolvedValue({ challanNo: "P-9001" });
    mockCancelPendingDeliveryGroup.mockResolvedValue({ success: true });
    mockGetCancelOrderPreview.mockResolvedValue({
      orderNo: "ORD-MY1OVYKN",
      customer: "Taruan",
      orderedQty: 5,
      deliveredQty: 5,
      pendingQty: 0,
      cancelledQty: 0,
      unchallanedPendingQty: 0,
      allocationSupported: true,
      challans: [
        { id: "ch-0194-id", salesId: "sale-my1ovykn", challanNo: "CH-0194", product: "ACR 108", batchNo: "S-33", quantity: 1, status: "Delivered", stockCategory: "Available", alreadyLinkedQty: 0, alreadyAllocatedQty: 0, remainingEligibleQty: 1 },
        { id: "p-0194-id", salesId: "sale-my1ovykn", challanNo: "P-0194", product: "ACR 108", batchNo: "S-33", quantity: 4, status: "Delivered", stockCategory: "Available", alreadyLinkedQty: 2, alreadyAllocatedQty: 0, remainingEligibleQty: 2 },
      ],
      existingReturns: [
        { id: "ret-1", source: "sales_linked", receiveDate: "2026-12-24", clientName: "Taruan", productName: "ACR 108", batchNo: "S-33", quantity: 2, challanId: "p-0194-id", challanNo: "P-0194" },
      ],
      candidateIndependentReturns: [],
      calculation: { totalActiveOrderQty: 5, totalActiveChallanQty: 5, unchallanedPendingQty: 0, existingLinkedAndAllocatedQty: 2, outstandingRestoreWithoutNewAlloc: 3 },
    });
    mockCancelSalesOrder.mockResolvedValue({ success: true, totalRestoredQty: 3 });
    mockUpdateOrderGroup.mockResolvedValue({ success: true });
    vi.spyOn(window, "confirm").mockReturnValue(true);
  });

  it("Scenario 1 & 3: Filtering Sales History by product (ACR 145) preserves E 202 and sends both lines on Edit", async () => {
    render(
      <MemoryRouter>
        <SalesPage />
      </MemoryRouter>,
    );

    const historyTab = await screen.findByRole("tab", { name: /History/i });
    switchToTab(historyTab);

    await screen.findByText("ORD-MXZNZAD6");

    const searchInput = screen.getByPlaceholderText(/Filter by customer, product or category/i);
    fireEvent.change(searchInput, { target: { value: "ACR 145" } });

    expect(screen.getByText("E 202")).toBeInTheDocument();
    expect(screen.getByText("ACR 145")).toBeInTheDocument();

    fireEvent.click(screen.getByTitle("Edit Order in Sales Form"));

    await waitFor(() => {
      expect(screen.getByDisplayValue("E 202")).toBeInTheDocument();
      expect(screen.getByDisplayValue("ACR 145")).toBeInTheDocument();
    });

    const qtyInput = document.getElementById("quantity-input-1") as HTMLInputElement;
    expect(qtyInput.value).toBe("10");
    fireEvent.change(qtyInput, { target: { value: "5" } });

    fireEvent.click(screen.getByRole("button", { name: /Save Order Changes/i }));

    await waitFor(() => expect(mockUpdateOrderGroup).toHaveBeenCalledTimes(1));

    const [orderNo, payload] = mockUpdateOrderGroup.mock.calls[0];
    expect(orderNo).toBe("ORD-MXZNZAD6");
    expect(payload.originalSalesIds).toEqual(["sale-e202", "sale-acr145"]);
    expect(payload.removedSalesIds).toEqual([]);
    expect(payload.items).toHaveLength(2);
    expect(payload.items.find((i: ChallanGroupItem) => i.productName === "E 202")?.quantity).toBe(10);
    expect(payload.items.find((i: ChallanGroupItem) => i.productName === "ACR 145")?.quantity).toBe(5);
  });

  it("Scenario 2 & 4: Filtering by customer and explicitly removing E 202 sends removedSalesIds", async () => {
    render(
      <MemoryRouter>
        <SalesPage />
      </MemoryRouter>,
    );

    const historyTab = await screen.findByRole("tab", { name: /History/i });
    switchToTab(historyTab);
    await screen.findByText("ORD-MXZNZAD6");

    const searchInput = screen.getByPlaceholderText(/Filter by customer, product or category/i);
    fireEvent.change(searchInput, { target: { value: "ansh" } });

    fireEvent.click(screen.getByTitle("Edit Order in Sales Form"));

    await waitFor(() => {
      expect(screen.getByDisplayValue("E 202")).toBeInTheDocument();
      expect(screen.getByDisplayValue("ACR 145")).toBeInTheDocument();
    });

    const deleteButtons = screen.getAllByTitle("Delete / Clear row");
    fireEvent.click(deleteButtons[0]);

    await waitFor(() => {
      expect(screen.queryByDisplayValue("E 202")).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /Save Order Changes/i }));

    await waitFor(() => expect(mockUpdateOrderGroup).toHaveBeenCalledTimes(1));
    const [, payload] = mockUpdateOrderGroup.mock.calls[0];
    expect(payload.originalSalesIds).toEqual(["sale-e202", "sale-acr145"]);
    expect(payload.removedSalesIds).toEqual(["sale-e202"]);
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0].productName).toBe("ACR 145");
  });

  it("DeliveredDeliveries: Filtering by product (ACR 145) retains sibling E 202 when clicking Edit", async () => {
    mockGetChallans.mockResolvedValue(
      fixtureChallans.map((c) => ({ ...c, status: "Delivered" as const, deliveryDate: "2026-12-23" })),
    );

    render(
      <MemoryRouter>
        <DeliveredDeliveries />
      </MemoryRouter>,
    );

    await screen.findByText("CH-0184");

    const searchInput = screen.getByPlaceholderText(/Search customer, product or challan/i);
    fireEvent.change(searchInput, { target: { value: "ACR 145" } });

    expect(screen.getByText("E 202")).toBeInTheDocument();
    expect(screen.getByText("ACR 145")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Edit/i }));

    expect(mockNavigate).toHaveBeenCalledWith(
      "/sales",
      expect.objectContaining({
        state: expect.objectContaining({
          editDeliveredOrder: expect.objectContaining({
            challanNumber: "CH-0184",
            originalChallanIds: ["ch-e202", "ch-acr145"],
            items: expect.arrayContaining([
              expect.objectContaining({ id: "ch-e202", productName: "E 202" }),
              expect.objectContaining({ id: "ch-acr145", productName: "ACR 145" }),
            ]),
          }),
        }),
      }),
    );
  });

  it("PendingDeliveries: Filtering by product (ACR 145) retains sibling E 202 when clicking Edit", async () => {
    mockGetChallans.mockResolvedValue(
      fixtureChallans.map((c) => ({ ...c, challanNo: "P-0184", status: "Pending" as const })),
    );

    render(
      <MemoryRouter>
        <PendingDeliveries />
      </MemoryRouter>,
    );

    await screen.findByText("P-0184");

    const searchInput = screen.getByPlaceholderText(/Search customer, product or order/i);
    fireEvent.change(searchInput, { target: { value: "ACR 145" } });

    expect(screen.getByText("E 202")).toBeInTheDocument();
    expect(screen.getByText("ACR 145")).toBeInTheDocument();

    fireEvent.click(screen.getByTitle("Edit Order in Sales Module"));

    expect(mockNavigate).toHaveBeenCalledWith(
      "/sales",
      expect.objectContaining({
        state: expect.objectContaining({
          editOrder: expect.objectContaining({
            orderNo: "ORD-MXZNZAD6",
            originalSalesIds: ["sale-e202", "sale-acr145"],
            items: expect.arrayContaining([
              expect.objectContaining({ salesId: "sale-e202", productName: "E 202" }),
              expect.objectContaining({ salesId: "sale-acr145", productName: "ACR 145" }),
            ]),
          }),
        }),
      }),
    );
  });

  it("DailyExport: mapBackendLedgerToSnapshots aligns stock snapshots with backend ledger items", () => {
    const emptyReturns: SaleReturn[] = [];
    const index = buildProductIndex(fixtureBatches, [], fixtureSales, emptyReturns);
    const snapshots = mapBackendLedgerToSnapshots(
      [
        {
          productId: "prod-acr145",
          productName: "ACR 145",
          batchNo: "S-33",
          category: "ACRIKA",
          openingStock: 20,
          totalAdditions: 0,
          totalSubtractions: 5,
          purchasedQty: 0,
          salesReturnQty: 0,
          closingStockAtEnd: 15,
          closingAvailableAtEnd: 15,
          closingHoldAtEnd: 0,
          currentDisplay: 0,
          currentDamage: 0,
          currentAvailable: 15,
        },
      ],
      index,
    );

    expect(snapshots.products).toHaveLength(1);
    expect(snapshots.products[0].openingStock).toBe(20);
    expect(snapshots.products[0].soldQty).toBe(5);
    expect(snapshots.products[0].totalStock).toBe(15);
    expect(snapshots.totals.totalStock).toBe(15);
  });

  it("DailyExport: cancelRestoredQty keeps cancelled sale deductions & restorations separately identifiable and reconciles Closing", () => {
    const emptyReturns: SaleReturn[] = [];
    const index = buildProductIndex(fixtureBatches, [], fixtureSales, emptyReturns);
    const snapshots = mapBackendLedgerToSnapshots(
      [
        {
          productId: "prod-acr145",
          productName: "ACR 145",
          category: "ACRIKA",
          openingStock: 20,
          purchasedQty: 0,
          salesReturnQty: 0,
          cancelRestoredQty: 5,
          totalAdditions: 5,
          totalSubtractions: 5,
          closingStockAtEnd: 20,
          closingAvailableAtEnd: 20,
          closingHoldAtEnd: 0,
          currentDisplay: 0,
          currentDamage: 0,
          currentAvailable: 20,
        },
        {
          productId: "prod-e202",
          productName: "E 202",
          category: "ELITE LAM",
          openingStock: 10,
          purchasedQty: 0,
          salesReturnQty: 0,
          cancelRestoredQty: 10,
          totalAdditions: 10,
          totalSubtractions: 0,
          closingStockAtEnd: 20,
          closingAvailableAtEnd: 20,
          closingHoldAtEnd: 0,
          currentDisplay: 0,
          currentDamage: 0,
          currentAvailable: 20,
        },
      ],
      index,
    );

    expect(snapshots.products).toHaveLength(2);
    const acr = snapshots.products.find((p) => p.productName === "ACR 145")!;
    const e202 = snapshots.products.find((p) => p.productName === "E 202")!;
    expect(acr.openingStock + acr.purchasedQty + acr.salesReturnQty + acr.cancelRestoredQty - acr.soldQty).toBe(acr.totalStock);
    expect(e202.openingStock + e202.purchasedQty + e202.salesReturnQty + e202.cancelRestoredQty - e202.soldQty).toBe(e202.totalStock);
    expect(snapshots.totals.cancelRestored).toBe(15);
    expect(snapshots.totals.sold).toBe(5);
  });

  it("SalesPage: preserves both mergedSalesIds when two duplicate rows share product, batch and stockCategory", async () => {
    const dupSales: Sale[] = [
      { ...fixtureSales[1], id: "sale-dup-1", orderedQty: 4, pendingQty: 4 },
      { ...fixtureSales[1], id: "sale-dup-2", orderedQty: 6, pendingQty: 6 },
    ];
    mockGetSales.mockResolvedValue(dupSales);
    mockGetSalesReturns.mockResolvedValue([]);
    mockAllocateIndependentReturn.mockResolvedValue({ success: true });
    mockAddChallan.mockResolvedValue({ challanNo: "P-9001" });
    mockCancelPendingDeliveryGroup.mockResolvedValue({ success: true });
    mockGetCancelOrderPreview.mockResolvedValue({
      orderNo: "ORD-MY1OVYKN",
      customer: "Taruan",
      orderedQty: 5,
      deliveredQty: 5,
      pendingQty: 0,
      cancelledQty: 0,
      unchallanedPendingQty: 0,
      allocationSupported: true,
      challans: [
        { id: "ch-0194-id", salesId: "sale-my1ovykn", challanNo: "CH-0194", product: "ACR 108", batchNo: "S-33", quantity: 1, status: "Delivered", stockCategory: "Available", alreadyLinkedQty: 0, alreadyAllocatedQty: 0, remainingEligibleQty: 1 },
        { id: "p-0194-id", salesId: "sale-my1ovykn", challanNo: "P-0194", product: "ACR 108", batchNo: "S-33", quantity: 4, status: "Delivered", stockCategory: "Available", alreadyLinkedQty: 2, alreadyAllocatedQty: 0, remainingEligibleQty: 2 },
      ],
      existingReturns: [
        { id: "ret-1", source: "sales_linked", receiveDate: "2026-12-24", clientName: "Taruan", productName: "ACR 108", batchNo: "S-33", quantity: 2, challanId: "p-0194-id", challanNo: "P-0194" },
      ],
      candidateIndependentReturns: [],
      calculation: { totalActiveOrderQty: 5, totalActiveChallanQty: 5, unchallanedPendingQty: 0, existingLinkedAndAllocatedQty: 2, outstandingRestoreWithoutNewAlloc: 3 },
    });
    mockCancelSalesOrder.mockResolvedValue({ success: true, totalRestoredQty: 3 });
    mockUpdateOrderGroup.mockResolvedValue({ success: true });

    render(
      <MemoryRouter>
        <SalesPage />
      </MemoryRouter>,
    );

    const historyTab = await screen.findByRole("tab", { name: /History/i });
    switchToTab(historyTab);
    await screen.findByText("ORD-MXZNZAD6");

    fireEvent.click(screen.getByTitle("Edit Order in Sales Form"));

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Save Order Changes/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /Save Order Changes/i }));

    await waitFor(() => {
      expect(mockUpdateOrderGroup).toHaveBeenCalledTimes(1);
    });
    const payload = mockUpdateOrderGroup.mock.calls[0][1];
    expect(payload.originalSalesIds).toEqual(expect.arrayContaining(["sale-dup-1", "sale-dup-2"]));
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0].quantity).toBe(10);
    expect(payload.items[0].mergedSalesIds).toEqual(expect.arrayContaining(["sale-dup-1", "sale-dup-2"]));
  });

  it("SalesPage: waits for async getSales before initializing location.state editOrder so delayed siblings are never dropped", async () => {
    let resolveSales!: (rows: Sale[]) => void;
    mockGetSales.mockImplementation(
      () =>
        new Promise<Sale[]>((res) => {
          resolveSales = res;
        }),
    );
    mockGetSalesReturns.mockResolvedValue([]);
    mockAllocateIndependentReturn.mockResolvedValue({ success: true });
    mockAddChallan.mockResolvedValue({ challanNo: "P-9001" });
    mockCancelPendingDeliveryGroup.mockResolvedValue({ success: true });
    mockGetCancelOrderPreview.mockResolvedValue({
      orderNo: "ORD-MY1OVYKN",
      customer: "Taruan",
      orderedQty: 5,
      deliveredQty: 5,
      pendingQty: 0,
      cancelledQty: 0,
      unchallanedPendingQty: 0,
      allocationSupported: true,
      challans: [
        { id: "ch-0194-id", salesId: "sale-my1ovykn", challanNo: "CH-0194", product: "ACR 108", batchNo: "S-33", quantity: 1, status: "Delivered", stockCategory: "Available", alreadyLinkedQty: 0, alreadyAllocatedQty: 0, remainingEligibleQty: 1 },
        { id: "p-0194-id", salesId: "sale-my1ovykn", challanNo: "P-0194", product: "ACR 108", batchNo: "S-33", quantity: 4, status: "Delivered", stockCategory: "Available", alreadyLinkedQty: 2, alreadyAllocatedQty: 0, remainingEligibleQty: 2 },
      ],
      existingReturns: [
        { id: "ret-1", source: "sales_linked", receiveDate: "2026-12-24", clientName: "Taruan", productName: "ACR 108", batchNo: "S-33", quantity: 2, challanId: "p-0194-id", challanNo: "P-0194" },
      ],
      candidateIndependentReturns: [],
      calculation: { totalActiveOrderQty: 5, totalActiveChallanQty: 5, unchallanedPendingQty: 0, existingLinkedAndAllocatedQty: 2, outstandingRestoreWithoutNewAlloc: 3 },
    });
    mockCancelSalesOrder.mockResolvedValue({ success: true, totalRestoredQty: 3 });
    mockUpdateOrderGroup.mockResolvedValue({ success: true });

    render(
      <MemoryRouter
        initialEntries={[
          {
            pathname: "/sales",
            state: {
              editOrder: {
                orderNo: "ORD-MXZNZAD6",
                customer: "ansh",
                clientPhone: "7485667589",
                orderDate: "2026-12-23",
                category: "Regular",
                originalSalesIds: ["sale-acr145"],
                items: [
                  {
                    id: "sale-acr145",
                    salesId: "sale-acr145",
                    productName: "ACR 145",
                    quantity: 10,
                    batchNo: "S-33",
                    stockCategory: "Available",
                  },
                ],
              },
            },
          },
        ]}
      >
        <SalesPage />
      </MemoryRouter>,
    );

    expect(screen.queryByRole("button", { name: /Save Order Changes/i })).not.toBeInTheDocument();

    resolveSales(fixtureSales);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Save Order Changes/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /Save Order Changes/i }));

    await waitFor(() => {
      expect(mockUpdateOrderGroup).toHaveBeenCalledTimes(1);
    });
    const payload = mockUpdateOrderGroup.mock.calls[0][1];
    expect(payload.originalSalesIds).toEqual(expect.arrayContaining(["sale-acr145", "sale-e202"]));
    expect(payload.items).toHaveLength(2);
  });

  it("SalesPage: shows error toast and aborts incomplete edit initialization if getSales fails", async () => {
    mockGetSales.mockRejectedValue(new Error("Network timeout"));

    render(
      <MemoryRouter
        initialEntries={[
          {
            pathname: "/sales",
            state: {
              editOrder: {
                orderNo: "ORD-MXZNZAD6",
                customer: "ansh",
                clientPhone: "7485667589",
                orderDate: "2026-12-23",
                category: "Regular",
                items: [
                  {
                    id: "sale-acr145",
                    salesId: "sale-acr145",
                    productName: "ACR 145",
                    quantity: 10,
                    batchNo: "S-33",
                    stockCategory: "Available",
                  },
                ],
              },
            },
          },
        ]}
      >
        <SalesPage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Failed to load complete order",
          variant: "destructive",
        }),
      );
    });
    expect(screen.queryByRole("button", { name: /Save Order Changes/i })).not.toBeInTheDocument();
  });

  it("store.ts serialization: forwards mergedIds and mergedSalesIds in HTTP request bodies", async () => {
    const actualStore = await vi.importActual<typeof import("@/lib/store")>("@/lib/store");
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true }),
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await actualStore.updateOrderGroup("ORD-TEST", {
        customer: "ansh",
        date: "2026-12-23",
        originalSalesIds: ["s1", "s2"],
        removedSalesIds: [],
        items: [
          {
            id: "s1",
            salesId: "s1",
            mergedIds: ["s1", "s2"],
            mergedSalesIds: ["s1", "s2"],
            productName: "ACR 145",
            quantity: 10,
            batchNo: "S-33",
            stockCategory: "Available",
          },
        ],
      });
      await actualStore.updateChallanGroup("CH-0100", {
        customer: "ansh",
        date: "2026-12-23",
        originalChallanIds: ["c1", "c2"],
        originalSalesIds: ["s1", "s2"],
        items: [
          {
            id: "c1",
            salesId: "s1",
            mergedIds: ["c1", "c2"],
            mergedSalesIds: ["s1", "s2"],
            productName: "ACR 145",
            quantity: 10,
            batchNo: "S-33",
          },
        ],
      });
      await actualStore.updateDeliveredOrderGroup("CH-0100", {
        customer: "ansh",
        date: "2026-12-23",
        originalChallanIds: ["c1", "c2"],
        items: [
          {
            id: "c1",
            salesId: "s1",
            mergedIds: ["c1", "c2"],
            mergedSalesIds: ["s1", "s2"],
            productName: "ACR 145",
            quantity: 10,
            batchNo: "S-33",
          },
        ],
      });

      expect(fetchMock).toHaveBeenCalledTimes(3);
      for (const call of fetchMock.mock.calls) {
        const parsed = JSON.parse(call[1].body);
        expect(parsed.items[0].mergedIds).toEqual(
          call[0].includes("/orders/group/") ? ["s1", "s2"] : ["c1", "c2"],
        );
        expect(parsed.items[0].mergedSalesIds).toEqual(["s1", "s2"]);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("store.addSalesReturn & updateSalesReturn preserve sales_linked vs independent fields and idempotency_key", async () => {
    const actualStore = await vi.importActual<typeof import("@/lib/store")>("@/lib/store");
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        id: "ret-1",
        return_type: "sales_linked",
        sales_id: "sale-1",
        challan_id: "ch-1",
        challan_no: "CH-001",
        client_name: "Taruan",
        client_phone: "",
        price_category: "Regular",
        receive_date: "2026-12-24",
        product_name: "E 405",
        quantity: 30,
        batch_no: "0",
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await actualStore.addSalesReturn({
        returnType: "sales_linked",
        challanId: "ch-1",
        salesId: "sale-1",
        challanNo: "CH-001",
        idempotencyKey: "idem-123",
        clientName: "Taruan",
        clientPhone: "",
        priceCategory: "Regular",
        receiveDate: "2026-12-24",
        productName: "E 405",
        quantity: 30,
        batchNo: "0",
      });
      await actualStore.addSalesReturn({
        returnType: "independent",
        clientName: "Taruan",
        clientPhone: "",
        priceCategory: "Regular",
        receiveDate: "2026-12-24",
        productName: "E 405",
        quantity: 15,
        batchNo: "0",
      });
      await actualStore.updateSalesReturn("ret-1", {
        returnType: "sales_linked",
        challanId: "ch-1",
        quantity: 25,
      });

      const firstBody = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(firstBody.return_type).toBe("sales_linked");
      expect(firstBody.challan_id).toBe("ch-1");
      expect(firstBody.sales_id).toBe("sale-1");
      expect(firstBody.idempotency_key).toBe("idem-123");

      const secondBody = JSON.parse(fetchMock.mock.calls[1][1].body);
      expect(secondBody.return_type).toBe("independent");
      expect(secondBody.challan_id).toBeUndefined();

      const thirdBody = JSON.parse(fetchMock.mock.calls[2][1].body);
      expect(thirdBody.return_type).toBe("sales_linked");
      expect(thirdBody.challan_id).toBe("ch-1");
      expect(thirdBody.quantity).toBe(25);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("SalesReturnPage: excludes cancelled challans from New Return selector while allowing historical resolution of legacy_unallocated returns", async () => {
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = vi.fn();
    }
    const legacyReturn: SaleReturn = {
      id: "21925c1a-bd8b-4c7f-af29-2c92590d8343",
      returnType: "legacy_unallocated",
      salesId: null,
      challanId: null,
      challanNo: null,
      clientName: "Taruan",
      clientPhone: "7548452102",
      priceCategory: "Regular",
      receiveDate: "2026-12-24",
      productName: "e 405",
      quantity: 30,
      batchNo: "0",
      notes: "",
    };
    const cancelledCh0190: Challan = {
      id: "b608f5a5-6287-45ba-8179-43ddd87eda0f",
      challanNo: "CH-0190",
      salesId: "6aa19d24-c844-4f25-b58a-d32068581a85",
      customer: "Taruan",
      clientPhone: "7548452102",
      product: "E 405",
      batchNo: "0",
      quantity: 100,
      restoredQty: 100,
      createdAt: "2026-12-24",
      isCancelled: true,
      status: "Cancelled",
    };
    const activeCh0200: Challan = {
      id: "ch-active-0200",
      challanNo: "CH-0200",
      salesId: "sale-active-0200",
      customer: "Taruan",
      clientPhone: "7548452102",
      product: "E 405",
      batchNo: "0",
      quantity: 50,
      createdAt: "2026-12-24",
      isCancelled: false,
      status: "Pending",
    };

    mockGetClients.mockResolvedValue([{ id: "c-taruan", name: "Taruan", phone: "7548452102", priceCategory: "Regular", createdAt: "2026-12-24" }]);
    mockGetBatches.mockResolvedValue([{ ...fixtureBatches[0], id: "b-e405", productId: "p-e405", productName: "E 405", batchNumber: "0", quantity: 125, availableQty: 155 }]);
    mockGetChallans.mockResolvedValue([cancelledCh0190, activeCh0200]);
    mockGetSalesReturns.mockResolvedValue([legacyReturn]);
    mockUpdateSalesReturn.mockResolvedValue({ ...legacyReturn, returnType: "sales_linked", challanId: cancelledCh0190.id, salesId: cancelledCh0190.salesId, challanNo: "CH-0190" });

    render(
      <MemoryRouter>
        <SalesReturnPage />
      </MemoryRouter>,
    );

    // 1. New Return workflow dropdown must NEVER show cancelled CH-0190
    const newChallanTrigger = await screen.findByText(/Enter client first or select challan/i);
    fireEvent.click(newChallanTrigger.closest("button")!);
    await waitFor(() => {
      expect(screen.getByText(/CH-0200 \| E 405/i)).toBeInTheDocument();
    });
    expect(screen.queryByText(/CH-0190/i)).not.toBeInTheDocument();
    fireEvent.keyDown(document.activeElement || document.body, { key: "Escape" });

    // 2. Switch to Return History -> click Resolve Historical Return -> CH-0190 is available under Historical Resolution Mode & qty is frozen
    const histTab = await screen.findByRole("tab", { name: /Return History/i });
    switchToTab(histTab);
    expect(await screen.findByText("Unallocated (Legacy)")).toBeInTheDocument();

    fireEvent.click(screen.getByTitle("Resolve Historical Return"));
    expect(await screen.findByText("Resolve Historical Sales Return")).toBeInTheDocument();
    expect(screen.getByText(/Historical Resolution Mode/i)).toBeInTheDocument();

    // Quantity must remain frozen (30) when resolving legacy return against a cancelled challan
    const workflowTrigger = screen.getAllByRole("combobox")[1];
    fireEvent.click(workflowTrigger);
    const linkedOpt = await screen.findByText("Sales / Challan Return (Linked)");
    fireEvent.click(linkedOpt);

    const histChallanTrigger = await screen.findByText(/Select challan/i);
    fireEvent.click(histChallanTrigger.closest("button")!);
    const cancelledOption = await screen.findByText(/\[Cancelled\] CH-0190 \| E 405/i);
    fireEvent.click(cancelledOption);

    const qtyInput = screen.getByDisplayValue("30") as HTMLInputElement;
    expect(qtyInput.disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));
    await waitFor(() => {
      expect(mockUpdateSalesReturn).toHaveBeenCalledTimes(1);
    });
    expect(mockUpdateSalesReturn).toHaveBeenCalledWith(
      legacyReturn.id,
      expect.objectContaining({
        returnType: "sales_linked",
        challanId: cancelledCh0190.id,
        salesId: cancelledCh0190.salesId,
        challanNo: "CH-0190",
        quantity: 30,
      }),
    );
  });

  it("maps independent_returned_qty and renders non-negative Sold in StockList", async () => {
    const actualStore = await vi.importActual<typeof import("@/lib/store")>("@/lib/store");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify([
          {
            id: "batch-glorio-502",
            product_id: "prod-glorio-502",
            product_name: "17904 (502)",
            category: "GLORIO",
            batch_number: "0",
            supplier: "Opening Stock",
            quantity: 10,
            rate: 100,
            date: "2026-12-24",
            available_qty: 15,
            damage_qty: 0,
            display_qty: 0,
            hold_qty: 0,
            independent_returned_qty: 5,
            status: "Active",
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    const mapped = await actualStore.getBatches();
    expect(mapped[0].independentReturnedQty).toBe(5);
    fetchSpy.mockRestore();

    const batchesForUi: StockBatch[] = [
      {
        id: "b-glorio-case1",
        productId: "p-1",
        productName: "17904 (502)",
        category: "GLORIO",
        batchNumber: "0",
        supplier: "Opening Stock",
        quantity: 10,
        rate: 100,
        date: "2026-12-24",
        availableQty: 15,
        damageQty: 0,
        displayQty: 0,
        holdQty: 0,
        independentReturnedQty: 5,
        status: "Active",
      },
      {
        id: "b-glorio-case2",
        productId: "p-2",
        productName: "17905 (503)",
        category: "GLORIO",
        batchNumber: "0",
        supplier: "Opening Stock",
        quantity: 10,
        rate: 100,
        date: "2026-12-24",
        availableQty: 9,
        damageQty: 0,
        displayQty: 0,
        holdQty: 0,
        independentReturnedQty: 5,
        status: "Active",
      },
      {
        id: "b-glorio-case3",
        productId: "p-3",
        productName: "17906 (504)",
        category: "GLORIO",
        batchNumber: "0",
        supplier: "Opening Stock",
        quantity: 10,
        rate: 100,
        date: "2026-12-24",
        availableQty: 6,
        damageQty: 0,
        displayQty: 0,
        holdQty: 0,
        independentReturnedQty: 0,
        status: "Active",
      },
    ];

    mockGetBatchesPaginated.mockResolvedValue({
      data: batchesForUi,
      total: batchesForUi.length,
      page: 1,
      limit: 50,
      totalPages: 1,
      stats: {
        totalSales: 10,
        availableStock: 30,
        totalHold: 0,
        totalDisplay: 0,
        totalDamage: 0,
      },
    });
    mockGetSales.mockResolvedValue([]);

    render(
      <MemoryRouter>
        <StockList />
      </MemoryRouter>,
    );

    const row1 = (await screen.findByText("17904 (502)")).closest("tr")!;
    expect(row1.textContent).not.toContain("-5");
    expect(row1.textContent).toContain("15");

    const row2 = screen.getByText("17905 (503)").closest("tr")!;
    expect(row2.textContent).toContain("6");
    expect(row2.textContent).toContain("9");

    const row3 = screen.getByText("17906 (504)").closest("tr")!;
    expect(row3.textContent).toContain("4");
    expect(row3.textContent).toContain("6");
  });

  it("SalesPage & DeliveredDeliveries expose Cancel Order with CH/P confirmation dialog and call cancelSalesOrder", async () => {
    const splitSale: Sale = {
      id: "sale-my1ovykn",
      orderNo: "ORD-MY1OVYKN",
      customer: "Taruan",
      clientPhone: "7548452102",
      product: "ACR 108",
      category: "Regular",
      orderedQty: 5,
      deliveredQty: 5,
      pendingQty: 0,
      cancelledQty: 0,
      orderDate: "2026-12-24",
      valueCategory: "Standard",
      batchNo: "S-33",
      stockCategory: "Available",
      status: "Delivered",
      remarks: "",
    };
    const splitChallans: Challan[] = [
      {
        id: "ch-0194-id",
        challanNo: "CH-0194",
        salesId: "sale-my1ovykn",
        customer: "Taruan",
        clientPhone: "7548452102",
        product: "ACR 108",
        batchNo: "S-33",
        quantity: 1,
        createdAt: "2026-12-24",
        deliveredAt: "2026-12-24T15:19:19.883Z",
        deliveryDate: "2026-12-24",
        stockCategory: "Available",
        status: "Delivered",
        isCancelled: false,
      },
      {
        id: "p-0194-id",
        challanNo: "P-0194",
        salesId: "sale-my1ovykn",
        customer: "Taruan",
        clientPhone: "7548452102",
        product: "ACR 108",
        batchNo: "S-33",
        quantity: 4,
        createdAt: "2026-12-24",
        deliveredAt: "2026-12-24T15:19:24.684Z",
        deliveryDate: "2026-12-24",
        stockCategory: "Available",
        status: "Delivered",
        isCancelled: false,
      },
    ];

    mockGetSales.mockResolvedValue([splitSale]);
    mockGetChallans.mockResolvedValue(splitChallans);

    // 1. DeliveredDeliveries shows Cancel Order + lists both CH-0194 & P-0194 and ORD-MY1OVYKN
    const { unmount } = render(
      <MemoryRouter>
        <DeliveredDeliveries />
      </MemoryRouter>,
    );

    const cancelBtns = await screen.findAllByRole("button", { name: /Cancel Order/i });
    expect(cancelBtns.length).toBe(2);
    fireEvent.click(cancelBtns[0]);

    expect(await screen.findByText(/Cancel Complete Sales Order/i)).toBeInTheDocument();
    expect(screen.getAllByText(/ORD-MY1OVYKN/).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/CH-0194 \(1 - Delivered\), P-0194 \(4 - Delivered\)/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Confirm Cancel Order/i }));
    await waitFor(() => {
      expect(mockCancelSalesOrder).toHaveBeenCalledWith("ORD-MY1OVYKN", undefined);
    });
    unmount();

    // 2. SalesPage History exposes Cancel Order for Delivered order & displays Partial when partially cancelled
    mockCancelSalesOrder.mockClear();
    render(
      <MemoryRouter>
        <SalesPage />
      </MemoryRouter>,
    );
    const historyTab = await screen.findByRole("tab", { name: /History/i });
    switchToTab(historyTab);
    expect(await screen.findByText("ORD-MY1OVYKN")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Cancel Order ORD-MY1OVYKN/i }));
    expect(await screen.findByText(/Cancel Complete Sales Order/i)).toBeInTheDocument();
    expect(await screen.findByText(/CH-0194 \(1 - Delivered\), P-0194 \(4 - Delivered\)/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Confirm Cancel Order/i }));
    await waitFor(() => {
      expect(mockCancelSalesOrder).toHaveBeenCalledWith("ORD-MY1OVYKN", undefined);
    });
  });

  it("CancelOrderDialog surfaces candidate independent returns without auto-selecting and passes partial allocation on confirm", async () => {
    const saleA: Sale = {
      id: "sale-1001",
      orderNo: "ORD-1001",
      customer: "Taruan",
      clientPhone: "7548452102",
      product: "ACR 200",
      category: "Regular",
      orderedQty: 5,
      deliveredQty: 5,
      pendingQty: 0,
      cancelledQty: 0,
      orderDate: "2026-12-25",
      valueCategory: "Standard",
      batchNo: "B-1",
      stockCategory: "Available",
      status: "Delivered",
      remarks: "",
    };
    const chA: Challan = {
      id: "ch-1001",
      challanNo: "CH-0195",
      salesId: "sale-1001",
      customer: "Taruan",
      clientPhone: "7548452102",
      product: "ACR 200",
      batchNo: "B-1",
      quantity: 5,
      createdAt: "2026-12-25",
      deliveredAt: "2026-12-25T10:00:00Z",
      deliveryDate: "2026-12-25",
      stockCategory: "Available",
      status: "Delivered",
      isCancelled: false,
    };
    mockGetSales.mockResolvedValue([saleA]);
    mockGetChallans.mockResolvedValue([chA]);
    mockGetCancelOrderPreview.mockResolvedValue({
      orderNo: "ORD-1001",
      customer: "Taruan",
      orderedQty: 5,
      deliveredQty: 5,
      pendingQty: 0,
      cancelledQty: 0,
      unchallanedPendingQty: 0,
      allocationSupported: true,
      challans: [
        { id: "ch-1001", salesId: "sale-1001", challanNo: "CH-0195", product: "ACR 200", batchNo: "B-1", quantity: 5, status: "Delivered", stockCategory: "Available", alreadyLinkedQty: 0, alreadyAllocatedQty: 0, remainingEligibleQty: 5 },
      ],
      existingReturns: [],
      candidateIndependentReturns: [
        {
          id: "ret-cand-5",
          clientName: "Taruan",
          receiveDate: "2026-12-25",
          productName: "ACR 200",
          batchNo: "B-1",
          totalQuantity: 5,
          allocatedQty: 0,
          remainingIndependentQty: 5,
          clientMatches: true,
          matchingChallans: [{ challanId: "ch-1001", challanNo: "CH-0195", status: "Delivered", remainingEligibleQty: 5 }],
        },
      ],
      calculation: { totalActiveOrderQty: 5, totalActiveChallanQty: 5, unchallanedPendingQty: 0, existingLinkedAndAllocatedQty: 0, outstandingRestoreWithoutNewAlloc: 5 },
    });

    render(
      <MemoryRouter>
        <DeliveredDeliveries />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /Cancel Order/i }));
    expect(await screen.findByText(/Candidate Unallocated Independent Returns/i)).toBeInTheDocument();

    const checkbox = screen.getByRole("checkbox", { name: /Allocate independent return ret-cand-5/i });
    expect(checkbox).toHaveAttribute("data-state", "unchecked");
    fireEvent.click(checkbox);

    const allocQtyInput = screen.getByDisplayValue("5") as HTMLInputElement;
    fireEvent.change(allocQtyInput, { target: { value: "3" } });

    fireEvent.click(screen.getByRole("button", { name: /Confirm Cancel Order/i }));
    await waitFor(() => {
      expect(mockCancelSalesOrder).toHaveBeenCalledWith(
        "ORD-1001",
        expect.objectContaining({
          allocations: [
            expect.objectContaining({
              salesReturnId: "ret-cand-5",
              challanId: "ch-1001",
              allocatedQty: 3,
            }),
          ],
        }),
      );
    });
  });

  it("SalesReturnPage supports partial allocation of an independent return to an order challan without stock duplication", async () => {
    const partialIndepReturn: SaleReturn = {
      id: "ret-indep-5",
      returnType: "independent",
      clientName: "Taruan",
      clientPhone: "7548452102",
      priceCategory: "Regular",
      receiveDate: "2026-12-25",
      productName: "ACR 200",
      quantity: 5,
      batchNo: "B-1",
      allocatedQty: 0,
      remainingIndependentQty: 5,
      allocations: [],
    };
    const chTarget: Challan = {
      id: "ch-0195",
      challanNo: "CH-0195",
      salesId: "sale-1001",
      customer: "Taruan",
      clientPhone: "7548452102",
      product: "ACR 200",
      batchNo: "B-1",
      quantity: 5,
      returnedQty: 0,
      createdAt: "2026-12-25",
      stockCategory: "Available",
      status: "Delivered",
      isCancelled: false,
    };
    mockGetSalesReturns.mockResolvedValue([partialIndepReturn]);
    mockGetChallans.mockResolvedValue([chTarget]);
    mockGetSales.mockResolvedValue([
      {
        id: "sale-1001",
        orderNo: "ORD-1001",
        customer: "Taruan",
        clientPhone: "7548452102",
        product: "ACR 200",
        category: "Regular",
        orderedQty: 5,
        deliveredQty: 5,
        pendingQty: 0,
        orderDate: "2026-12-25",
        valueCategory: "Standard",
        batchNo: "B-1",
        status: "Delivered",
      },
    ]);

    render(
      <MemoryRouter>
        <SalesReturnPage />
      </MemoryRouter>,
    );

    const histTab = await screen.findByRole("tab", { name: /Return History/i });
    switchToTab(histTab);
    expect(await screen.findByText("Independent")).toBeInTheDocument();

    fireEvent.click(screen.getByTitle("Allocate Independent Return to Order / Challan"));
    expect(await screen.findByText("Allocate Independent Return")).toBeInTheDocument();

    const orderTrigger = screen.getByText(/Select original sales order/i).closest("button")!;
    fireEvent.click(orderTrigger);
    fireEvent.click(await screen.findByText(/ORD-1001 — Taruan/i));

    const qtyInput = screen.getByDisplayValue("5") as HTMLInputElement;
    fireEvent.change(qtyInput, { target: { value: "3" } });

    fireEvent.click(screen.getByRole("button", { name: /Confirm Allocation/i }));
    await waitFor(() => {
      expect(mockAllocateIndependentReturn).toHaveBeenCalledWith(
        "ret-indep-5",
        expect.objectContaining({
          salesId: "sale-1001",
          orderNo: "ORD-1001",
          challanId: "ch-0195",
          allocatedQty: 3,
        }),
      );
    });
  });

  it("PendingDeliveries excludes cancelled delivered P- challans from draft cleanup deletion", async () => {
    const cancelledDeliveredP: Challan = {
      id: "p-del-cancelled",
      challanNo: "P-0194",
      salesId: "sale-my1ovykn",
      customer: "Taruan",
      clientPhone: "7548452102",
      product: "ACR 108",
      batchNo: "S-33",
      quantity: 4,
      createdAt: "2026-12-24",
      deliveredAt: "2026-12-24T15:19:24.684Z",
      deliveryDate: "2026-12-24",
      stockCategory: "Available",
      status: "Cancelled",
      isCancelled: true,
    };
    const cancelledDraftP: Challan = {
      id: "p-draft-cancelled",
      challanNo: "P-0199",
      salesId: "sale-draft",
      customer: "Draft Client",
      clientPhone: "9999999999",
      product: "E 202",
      batchNo: "0",
      quantity: 2,
      createdAt: "2026-12-24",
      stockCategory: "Available",
      status: "Cancelled",
      isCancelled: true,
    };
    mockGetSales.mockResolvedValue([]);
    mockGetChallans.mockResolvedValue([cancelledDeliveredP, cancelledDraftP]);
    mockGetSalesReturns.mockResolvedValue([]);

    render(
      <MemoryRouter>
        <PendingDeliveries />
      </MemoryRouter>,
    );

    expect(await screen.findByText("P-0199")).toBeInTheDocument();
    expect(screen.queryByText("P-0194")).not.toBeInTheDocument();
  });

  it("CancelOrderDialog retains edited partial allocation quantity across clearing, Enter/blur, and preview refresh (ORD-MY2KJUJU / F-01)", async () => {
    const f01Sale: Sale = {
      id: "192b29b7-63bb-4a06-89ab-4cf18cefe938",
      orderNo: "ORD-MY2KJUJU",
      customer: "Taruan",
      clientPhone: "7548452102",
      product: "F-01",
      category: "Regular",
      orderedQty: 5,
      deliveredQty: 5,
      pendingQty: 0,
      cancelledQty: 0,
      orderDate: "2026-12-25",
      valueCategory: "Standard",
      batchNo: "0",
      stockCategory: "Available",
      status: "Delivered",
      remarks: "",
    };
    const ch0197: Challan = {
      id: "2986d8de-e309-493f-b087-41f21b1cdd9b",
      challanNo: "CH-0197",
      salesId: f01Sale.id,
      customer: "Taruan",
      clientPhone: "7548452102",
      product: "F-01",
      batchNo: "0",
      quantity: 5,
      createdAt: "2026-12-25",
      deliveredAt: "2026-12-25T05:48:07.820Z",
      deliveryDate: "2026-12-25",
      stockCategory: "Available",
      status: "Delivered",
      isCancelled: false,
    };
    const f01Preview: CancelOrderPreview = {
      orderNo: "ORD-MY2KJUJU",
      customer: "Taruan",
      orderedQty: 5,
      deliveredQty: 5,
      pendingQty: 0,
      cancelledQty: 0,
      unchallanedPendingQty: 0,
      allocationSupported: true,
      challans: [
        {
          id: ch0197.id,
          salesId: f01Sale.id,
          challanNo: "CH-0197",
          product: "F-01",
          batchNo: "0",
          quantity: 5,
          status: "Delivered",
          stockCategory: "Available",
          alreadyLinkedQty: 0,
          alreadyAllocatedQty: 0,
          remainingEligibleQty: 5,
        },
      ],
      existingReturns: [],
      candidateIndependentReturns: [
        {
          id: "646d7156-3828-4572-86f6-b067bf0a9d94",
          clientName: "Taruan",
          receiveDate: "2026-12-25",
          productName: "F-01",
          batchNo: "0",
          totalQuantity: 5,
          allocatedQty: 0,
          remainingIndependentQty: 5,
          clientMatches: true,
          matchingChallans: [
            {
              challanId: ch0197.id,
              challanNo: "CH-0197",
              status: "Delivered",
              remainingEligibleQty: 5,
            },
          ],
        },
      ],
      calculation: {
        totalActiveOrderQty: 5,
        totalActiveChallanQty: 5,
        unchallanedPendingQty: 0,
        existingLinkedAndAllocatedQty: 0,
        outstandingRestoreWithoutNewAlloc: 5,
      },
    };

    mockGetSales.mockResolvedValue([f01Sale]);
    mockGetChallans.mockResolvedValue([ch0197]);
    mockGetCancelOrderPreview.mockResolvedValue(f01Preview);

    render(
      <MemoryRouter>
        <DeliveredDeliveries />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: /Cancel Order/i }));
    const checkbox = await screen.findByRole("checkbox", {
      name: /Allocate independent return 646d7156-3828-4572-86f6-b067bf0a9d94/i,
    });
    const qtyInput = screen.getByRole("spinbutton", {
      name: /Allocate quantity for return 646d7156-3828-4572-86f6-b067bf0a9d94/i,
    }) as HTMLInputElement;

    // 1. Select candidate checkbox -> initializes to 5
    fireEvent.click(checkbox);
    expect(qtyInput.value).toBe("5");

    // 2. Simulate user clearing "5" via Backspace before typing "3" (must stay "" and NOT reset to "1" or "5")
    fireEvent.change(qtyInput, { target: { value: "" } });
    expect(qtyInput.value).toBe("");
    expect(screen.getByText(/Enter a whole number greater than 0/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Confirm Cancel Order/i })).toBeDisabled();

    // 3. Reject out-of-range quantity (> 5)
    fireEvent.change(qtyInput, { target: { value: "6" } });
    expect(screen.getByText(/Cannot exceed remaining return quantity \(5\)/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Confirm Cancel Order/i })).toBeDisabled();

    // 4. Enter valid partial quantity 3 + press Enter + blur -> retains "3" cleanly
    fireEvent.change(qtyInput, { target: { value: "3" } });
    fireEvent.keyDown(qtyInput, { key: "Enter" });
    fireEvent.blur(qtyInput);
    expect(qtyInput.value).toBe("3");

    // 5. Trigger a live preview refresh while open -> edited value 3 MUST remain intact!
    window.dispatchEvent(new CustomEvent("erp-stock-updated"));
    await waitFor(() => {
      expect(mockGetCancelOrderPreview).toHaveBeenCalledTimes(2);
    });
    expect(qtyInput.value).toBe("3");

    // 6. Verify exact live breakdown: Allocated = 3, Remaining indep = 2, Restoration = 2
    const calcHeading = screen.getByText("Cancellation Calculation").parentElement!;
    expect(calcHeading.textContent).toContain("Newly confirmed allocations:3");
    expect(calcHeading.textContent).toContain("Remaining independent:2");
    expect(calcHeading.textContent).toContain("Stock restoration upon cancel:2");

    // 7. Submitting passes exact allocatedQty: 3
    fireEvent.click(screen.getByRole("button", { name: /Confirm Cancel Order/i }));
    await waitFor(() => {
      expect(mockCancelSalesOrder).toHaveBeenCalledWith(
        "ORD-MY2KJUJU",
        expect.objectContaining({
          allocations: [
            expect.objectContaining({
              salesReturnId: "646d7156-3828-4572-86f6-b067bf0a9d94",
              challanId: ch0197.id,
              allocatedQty: 3,
            }),
          ],
        }),
      );
    });
  });

  it("PendingDeliveries Generate safety: hides Generate when remaining unhandled qty is 0 (Cases 1, 2, 3, 4, 5)", async () => {
    const baseSale: Sale = {
      id: "sale-my2llbw1",
      orderNo: "ORD-MY2LLBW1",
      customer: "Taruan",
      clientPhone: "7548452102",
      product: "R31/1000",
      category: "Regular",
      orderedQty: 30,
      deliveredQty: 24,
      pendingQty: 0,
      cancelledQty: 6,
      orderDate: "2026-12-25",
      valueCategory: "Standard",
      batchNo: "0",
      stockCategory: "Available",
      status: "Partial",
      remarks: "",
    };

    const deliveredCH: Challan = {
      id: "ch-0199-id",
      challanNo: "CH-0199",
      salesId: baseSale.id,
      customer: "Taruan",
      clientPhone: "7548452102",
      product: "R31/1000",
      batchNo: "0",
      quantity: 24,
      createdAt: "2026-12-25",
      stockCategory: "Available",
      status: "Delivered",
      isCancelled: false,
    };

    const cancelledP: Challan = {
      id: "p-0199-id",
      challanNo: "P-0199",
      salesId: baseSale.id,
      customer: "Taruan",
      clientPhone: "7548452102",
      product: "R31/1000",
      batchNo: "0",
      quantity: 6,
      createdAt: "2026-12-25",
      stockCategory: "Available",
      status: "Cancelled",
      isCancelled: true,
    };

    // Case 1: Delivered 24, cancelled 6, ordered 30 (and even stale pendingQty fallback must never revive it) -> Generate hidden
    mockGetSales.mockResolvedValue([
      baseSale,
      { ...baseSale, id: "sale-stale-pending", orderNo: "ORD-STALE-1", pendingQty: 6, cancelledQty: 6 },
      // Case 4: Fully cancelled order -> Generate hidden
      { ...baseSale, id: "sale-cancelled", orderNo: "ORD-CANCELLED-4", status: "Cancelled", pendingQty: 6, cancelledQty: 0 },
    ]);
    mockGetChallans.mockResolvedValue([deliveredCH, cancelledP]);

    const firstRender = render(
      <MemoryRouter>
        <PendingDeliveries />
      </MemoryRouter>,
    );

    await screen.findByText("P-0199"); // cancelled draft cleanup row still loads cleanly
    expect(screen.queryByText("ORD-MY2LLBW1")).not.toBeInTheDocument();
    expect(screen.queryByText("ORD-STALE-1")).not.toBeInTheDocument();
    expect(screen.queryByText("ORD-CANCELLED-4")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Generate/i })).not.toBeInTheDocument();
    firstRender.unmount();

    // Case 3: Delivered 24, cancelled 3, ordered 30 -> remaining 3 -> Generate visible with max=3
    const partialRemainingSale: Sale = {
      ...baseSale,
      id: "sale-rem-3",
      orderNo: "ORD-REM-3",
      deliveredQty: 24,
      cancelledQty: 3,
      pendingQty: 3,
      status: "Partial",
    };
    mockGetSales.mockResolvedValue([partialRemainingSale]);
    mockGetChallans.mockResolvedValue([{ ...deliveredCH, salesId: partialRemainingSale.id }]);

    const secondRender = render(
      <MemoryRouter>
        <PendingDeliveries />
      </MemoryRouter>,
    );

    const genBtn = await screen.findByRole("button", { name: /Generate/i });
    fireEvent.click(genBtn);

    const qtyInput = (await screen.findByRole("spinbutton")) as HTMLInputElement;
    expect(qtyInput.value).toBe("3");
    expect(qtyInput.max).toBe("3");

    // Attempting qty 4 is rejected client-side without calling addChallan
    fireEvent.change(qtyInput, { target: { value: "4" } });
    fireEvent.click(screen.getByRole("button", { name: /Create Pending Challan/i }));
    expect(mockAddChallan).not.toHaveBeenCalled();

    // Valid qty 3 calls addChallan
    fireEvent.change(qtyInput, { target: { value: "3" } });
    fireEvent.click(screen.getByRole("button", { name: /Create Pending Challan/i }));
    await waitFor(() => {
      expect(mockAddChallan).toHaveBeenCalledWith(
        expect.objectContaining({
          salesId: partialRemainingSale.id,
          quantity: 3,
          status: "Pending",
        }),
      );
    });
    secondRender.unmount();

    // Case 5: Active Pending P- challan already exists -> Confirm shown, Generate hidden
    mockGetSales.mockResolvedValue([
      { ...baseSale, id: "sale-has-p", orderNo: "ORD-HAS-P", cancelledQty: 0, pendingQty: 6 },
    ]);
    mockGetChallans.mockResolvedValue([
      { ...deliveredCH, salesId: "sale-has-p" },
      { ...cancelledP, id: "p-active", challanNo: "P-0205", salesId: "sale-has-p", status: "Pending", isCancelled: false },
    ]);

    render(
      <MemoryRouter>
        <PendingDeliveries />
      </MemoryRouter>,
    );

    expect(await screen.findByRole("button", { name: /Confirm/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Generate/i })).not.toBeInTheDocument();
  });

  it("PendingDeliveries lifecycle guards: covers A1, A2, A6 (explicit pendingQty 0), A7 invalid inputs, and A9 cancelled status combinations", async () => {
    const baseSale: Sale = {
      id: "sale-base",
      orderNo: "ORD-BASE",
      customer: "Taruan",
      clientPhone: "7548452102",
      product: "R31/1000",
      category: "Regular",
      orderedQty: 30,
      deliveredQty: 24,
      pendingQty: 6,
      cancelledQty: 0,
      orderDate: "2026-12-25",
      valueCategory: "Standard",
      batchNo: "0",
      stockCategory: "Available",
      status: "Partial",
      remarks: "",
    };

    // A1 (30 ordered, 30 delivered, 0 pending), A6 (30 ordered, 24 delivered, explicit pendingQty: 0 must stay 0!),
    // A2 (30 ordered, 24 delivered, pendingQty: 6 -> visible with Generate max=6),
    // A9 (challans with {isCancelled: true, status: "Pending"} and {isCancelled: false, status: "Cancelled"} are ignored as active challans)
    mockGetSales.mockResolvedValue([
      { ...baseSale, id: "sale-a1", orderNo: "ORD-A1-FULL", deliveredQty: 30, pendingQty: 0, status: "Delivered" },
      { ...baseSale, id: "sale-a6", orderNo: "ORD-A6-ZERO", deliveredQty: 24, cancelledQty: 0, pendingQty: 0 },
      { ...baseSale, id: "sale-a2", orderNo: "ORD-A2-REM6", deliveredQty: 24, cancelledQty: 0, pendingQty: 6 },
    ]);
    mockGetChallans.mockResolvedValue([
      {
        id: "ch-a9-1",
        challanNo: "P-9901",
        salesId: "sale-a2",
        customer: "Taruan",
        clientPhone: "7548452102",
        product: "R31/1000",
        batchNo: "0",
        quantity: 6,
        createdAt: "2026-12-25",
        stockCategory: "Available",
        status: "Pending",
        isCancelled: true,
      },
      {
        id: "ch-a9-2",
        challanNo: "CH-9902",
        salesId: "sale-a2",
        customer: "Taruan",
        clientPhone: "7548452102",
        product: "R31/1000",
        batchNo: "0",
        quantity: 6,
        createdAt: "2026-12-25",
        stockCategory: "Available",
        status: "Cancelled",
        isCancelled: false,
      },
    ]);

    render(
      <MemoryRouter>
        <PendingDeliveries />
      </MemoryRouter>,
    );

    // A2 is visible with remaining 6; A1 & A6 are hidden (A6 explicit pendingQty: 0 did not fall back via ||)
    expect(await screen.findByText("ORD-A2-REM6")).toBeInTheDocument();
    expect(screen.queryByText("ORD-A1-FULL")).not.toBeInTheDocument();
    expect(screen.queryByText("ORD-A6-ZERO")).not.toBeInTheDocument();

    // A9: cancelled CH-9902 / P-9901 did NOT reduce unhandled qty -> Generate opens with 6
    const genButtons = screen.getAllByRole("button", { name: /Generate/i });
    expect(genButtons).toHaveLength(1);
    fireEvent.click(genButtons[0]);

    const qtyInput = (await screen.findByRole("spinbutton")) as HTMLInputElement;
    expect(qtyInput.value).toBe("6");
    expect(qtyInput.max).toBe("6");

    // A7: zero, negative, and decimal quantities must be rejected without calling addChallan
    for (const badQty of ["0", "-3", "2.5"]) {
      fireEvent.change(qtyInput, { target: { value: badQty } });
      fireEvent.click(screen.getByRole("button", { name: /Create Pending Challan/i }));
      expect(mockAddChallan).not.toHaveBeenCalled();
    }

    // Valid qty 6 succeeds (A2)
    fireEvent.change(qtyInput, { target: { value: "6" } });
    fireEvent.click(screen.getByRole("button", { name: /Create Pending Challan/i }));
    await waitFor(() => {
      expect(mockAddChallan).toHaveBeenCalledWith(
        expect.objectContaining({
          salesId: "sale-a2",
          quantity: 6,
          status: "Pending",
        }),
      );
    });
  });

  it("PendingDeliveries dynamically updates across partial cancel (A11), pending cancel (A12), qty increase (A13), qty decrease (A14), and Cancel action (F11)", async () => {
    const dynSale: Sale = {
      id: "sale-dyn-1",
      orderNo: "ORD-DYN-1",
      customer: "Taruan",
      clientPhone: "7548452102",
      product: "R31/1000",
      category: "Regular",
      orderedQty: 30,
      deliveredQty: 24,
      cancelledQty: 3,
      pendingQty: 3,
      orderDate: "2026-12-25",
      valueCategory: "Standard",
      batchNo: "0",
      stockCategory: "Available",
      status: "Partial",
      remarks: "",
    };
    mockGetSales.mockResolvedValue([dynSale]);
    mockGetChallans.mockResolvedValue([]);

    render(
      <MemoryRouter>
        <PendingDeliveries />
      </MemoryRouter>,
    );

    // A11: After partial cancellation leaving 3, Generate is visible with 3
    expect(await screen.findByText("ORD-DYN-1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Generate/i })).toBeInTheDocument();

    // A12: After pending cancellation brings cancelledQty -> 6, pendingQty -> 0, Generate disappears dynamically on refresh
    mockGetSales.mockResolvedValue([{ ...dynSale, cancelledQty: 6, pendingQty: 0 }]);
    window.dispatchEvent(new CustomEvent("erp-stock-updated"));
    await waitFor(() => {
      expect(screen.queryByText("ORD-DYN-1")).not.toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: /Generate/i })).not.toBeInTheDocument();

    // A13: After order quantity increases 30 -> 35 (24 del, 6 canc, 5 pending), Generate shows newly available 5
    mockGetSales.mockResolvedValue([{ ...dynSale, orderedQty: 35, cancelledQty: 6, pendingQty: 5 }]);
    window.dispatchEvent(new CustomEvent("erp-stock-updated"));
    const genBtnInc = await screen.findByRole("button", { name: /Generate/i });
    fireEvent.click(genBtnInc);
    expect(((await screen.findByRole("spinbutton")) as HTMLInputElement).max).toBe("5");
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/i }));

    // A14: After order quantity decreases 35 -> 32 (24 del, 6 canc, 2 pending), Generate shows revised 2
    mockGetSales.mockResolvedValue([{ ...dynSale, orderedQty: 32, cancelledQty: 6, pendingQty: 2 }]);
    window.dispatchEvent(new CustomEvent("erp-stock-updated"));
    await waitFor(() => {
      const cells = screen.getAllByRole("cell");
      expect(cells.some((c) => c.textContent?.trim() === "2")).toBe(true);
    });

    // F11: Pending Delivery group Cancel invokes cancelPendingDeliveryGroup cleanly
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/i }));
    await waitFor(() => {
      expect(mockCancelPendingDeliveryGroup).toHaveBeenCalledWith("ORD-DYN-1");
    });
  });

  it("PendingDeliveries scopes stock readiness badge to the sold batch (including Batch 0) instead of summing all batches", async () => {
    const sunplySale: Sale = {
      id: "sale-sunply-0",
      batchId: "batch-sunply-0",
      orderNo: "ORD-MYBCFZ3R",
      customer: "Batch Client",
      clientPhone: "1234567890",
      product: "SUNPLY BOARD 8MM",
      category: "FINE TOUCH",
      orderedQty: 200,
      deliveredQty: 150,
      cancelledQty: 0,
      pendingQty: 50,
      orderDate: "2026-12-31",
      valueCategory: "VASTRAM",
      batchNo: "0",
      stockCategory: "Available",
      status: "Partial",
      remarks: "",
    };
    const sunplyPChallan: Challan = {
      id: "ch-p-0005",
      challanNo: "P-0005",
      salesId: "sale-sunply-0",
      customer: "Batch Client",
      clientPhone: "1234567890",
      product: "SUNPLY BOARD 8MM",
      batchNo: "0",
      batchId: "batch-sunply-0",
      quantity: 50,
      stockCategory: "Available",
      status: "Pending",
      isCancelled: false,
      createdAt: "2026-12-31",
    };
    mockGetSales.mockResolvedValue([sunplySale]);
    mockGetChallans.mockResolvedValue([sunplyPChallan]);
    mockGetBatches.mockResolvedValue([
      {
        id: "batch-sunply-0",
        productId: "prod-sunply",
        productName: "SUNPLY BOARD 8MM",
        category: "FINE TOUCH",
        batchNumber: "0",
        supplier: "Sup",
        quantity: 150,
        rate: 0,
        date: "2026-12-31",
        availableQty: -50,
        damageQty: 0,
        displayQty: 0,
        holdQty: 0,
      },
      {
        id: "batch-sunply-b1",
        productId: "prod-sunply",
        productName: "SUNPLY BOARD 8MM",
        category: "FINE TOUCH",
        batchNumber: "B-001",
        supplier: "Sup",
        quantity: 50,
        rate: 0,
        date: "2026-12-31",
        availableQty: 50,
        damageQty: 0,
        displayQty: 0,
        holdQty: 0,
      },
      {
        id: "batch-sunply-b2",
        productId: "prod-sunply",
        productName: "SUNPLY BOARD 8MM",
        category: "FINE TOUCH",
        batchNumber: "B-002",
        supplier: "Sup",
        quantity: 35,
        rate: 0,
        date: "2026-12-31",
        availableQty: 30,
        damageQty: 2,
        displayQty: 3,
        holdQty: 0,
      },
    ]);

    render(
      <MemoryRouter>
        <PendingDeliveries />
      </MemoryRouter>,
    );

    expect(await screen.findByText("P-0005")).toBeInTheDocument();
    expect(screen.getByText("Stock: Shortage (50)")).toBeInTheDocument();
    expect(screen.queryByText(/Stock: Ready/i)).not.toBeInTheDocument();

    // Even when batchId is omitted (legacy rows relying on batchNo = "0"), B-001 and B-002 must not leak in
    mockGetSales.mockResolvedValue([{ ...sunplySale, batchId: null }]);
    mockGetChallans.mockResolvedValue([{ ...sunplyPChallan, batchId: null }]);
    window.dispatchEvent(new CustomEvent("erp-stock-updated"));
    await waitFor(() => {
      expect(screen.getByText("Stock: Shortage (50)")).toBeInTheDocument();
    });
    expect(screen.queryByText(/Stock: Ready/i)).not.toBeInTheDocument();

    // Once Batch 0 itself is replenished by +70 (Available goes from -50 to +20), Ready shows 20 extra (excluding B-001/B-002)
    mockGetBatches.mockResolvedValue([
      {
        id: "batch-sunply-0",
        productId: "prod-sunply",
        productName: "SUNPLY BOARD 8MM",
        category: "FINE TOUCH",
        batchNumber: "0",
        supplier: "Sup",
        quantity: 220,
        rate: 0,
        date: "2026-12-31",
        availableQty: 20,
        damageQty: 0,
        displayQty: 0,
        holdQty: 0,
      },
      {
        id: "batch-sunply-b1",
        productId: "prod-sunply",
        productName: "SUNPLY BOARD 8MM",
        category: "FINE TOUCH",
        batchNumber: "B-001",
        supplier: "Sup",
        quantity: 50,
        rate: 0,
        date: "2026-12-31",
        availableQty: 50,
        damageQty: 0,
        displayQty: 0,
        holdQty: 0,
      },
    ]);
    window.dispatchEvent(new CustomEvent("erp-stock-updated"));
    await waitFor(() => {
      expect(screen.getByText("Stock: Ready (20 extra)")).toBeInTheDocument();
    });
  });

  it("PurchasePage displays Sales-style Category, Avail, Disp, Dmg, and Desc info card for selected product and batch", async () => {
    mockGetBatches.mockResolvedValue([
      {
        id: "batch-sunply-0",
        productId: "prod-sunply",
        productName: "SUNPLY BOARD 8MM",
        category: "FINE TOUCH",
        batchNumber: "0",
        supplier: "Sup",
        quantity: 160,
        rate: 0,
        date: "2026-12-31",
        availableQty: 160,
        damageQty: 0,
        displayQty: 0,
        holdQty: 0,
        description: "Opening stock - batch zero",
      },
      {
        id: "batch-sunply-b2",
        productId: "prod-sunply",
        productName: "SUNPLY BOARD 8MM",
        category: "FINE TOUCH",
        batchNumber: "B-002",
        supplier: "Sup",
        quantity: 35,
        rate: 0,
        date: "2026-12-31",
        availableQty: 30,
        damageQty: 2,
        displayQty: 3,
        holdQty: 0,
        description: "Second lot showroom",
      },
    ]);

    render(
      <MemoryRouter>
        <PurchasePage />
      </MemoryRouter>,
    );

    const productInput = await screen.findByPlaceholderText(/^Product$/i);
    fireEvent.focus(productInput);
    const suggestion = await screen.findByText("SUNPLY BOARD 8MM");
    fireEvent.mouseDown(suggestion);

    await waitFor(() => {
      expect(screen.getByText("Cat: FINE TOUCH")).toBeInTheDocument();
      expect(screen.getByText("Avail: 160 | Disp: 0 | Dmg: 0")).toBeInTheDocument();
      expect(screen.getByText("Desc: Opening stock - batch zero")).toBeInTheDocument();
    });

    // Switching Batch No to B-002 updates the card to B-002's stock counts & description
    const batchInput = screen.getByPlaceholderText(/Batch No/i);
    fireEvent.change(batchInput, { target: { value: "B-002" } });

    await waitFor(() => {
      expect(screen.getByText("Avail: 30 | Disp: 3 | Dmg: 2")).toBeInTheDocument();
      expect(screen.getByText("Desc: Second lot showroom")).toBeInTheDocument();
    });
  });

  it("SalesReturnPage Return History groups multi-product Independent returns cleanly instead of splitting into separate rows", async () => {
    const multiReturns: SaleReturn[] = [
      {
        id: "ret-ansh-1",
        returnType: "independent",
        clientName: "ansh",
        clientPhone: "7485667589",
        priceCategory: "Regular",
        receiveDate: "2026-12-31",
        productName: "MA 338",
        quantity: 2,
        batchNo: "0",
        notes: "",
        allocatedQty: 0,
        remainingIndependentQty: 2,
        allocations: [],
      },
      {
        id: "ret-ansh-2",
        returnType: "independent",
        clientName: "ansh",
        clientPhone: "7485667589",
        priceCategory: "Regular",
        receiveDate: "2026-12-31",
        productName: "SUNPLY BOARD 8MM",
        quantity: 10,
        batchNo: "0",
        notes: "",
        allocatedQty: 0,
        remainingIndependentQty: 10,
        allocations: [],
      },
    ];
    mockGetSalesReturns.mockResolvedValue(multiReturns);

    render(
      <MemoryRouter>
        <SalesReturnPage />
      </MemoryRouter>,
    );

    const historyTab = await screen.findByRole("tab", { name: /Return History/i });
    switchToTab(historyTab);

    expect(await screen.findByText("MA 338")).toBeInTheDocument();
    expect(screen.getByText("SUNPLY BOARD 8MM")).toBeInTheDocument();
    expect(screen.getByText(/2 products.*Total: 12 Qty/i)).toBeInTheDocument();

    // Verify all lines sit inside 1 consolidated data row (plus 1 header row = 2 rows total)
    const rows = screen.getAllByRole("row");
    expect(rows).toHaveLength(2);
    expect(screen.getAllByTitle("Edit Return")).toHaveLength(2);
    expect(screen.getAllByTitle("Allocate Independent Return to Order / Challan")).toHaveLength(2);

    // Searching for one product inside the group keeps the grouped entry & sibling product intact
    const searchInput = screen.getByPlaceholderText(/Search client, phone, product, batch or notes/i);
    fireEvent.change(searchInput, { target: { value: "MA 338" } });
    expect(screen.getByText("MA 338")).toBeInTheDocument();
    expect(screen.getByText("SUNPLY BOARD 8MM")).toBeInTheDocument();

    // Opening Edit on the first line loads only MA 338 inside the Edit dialog
    fireEvent.click(screen.getAllByTitle("Edit Return")[0]);
    const editDialog = await screen.findByRole("dialog");
    expect(within(editDialog).getByText("Edit Sales Return")).toBeInTheDocument();
    expect(within(editDialog).getByDisplayValue("MA 338")).toBeInTheDocument();
    expect(within(editDialog).queryByDisplayValue("SUNPLY BOARD 8MM")).not.toBeInTheDocument();
  });

  it("SalesReturnPage Return History keeps different dates separate for the same client while merging same-day products", async () => {
    const multiDayReturns: SaleReturn[] = [
      {
        id: "ret-day1-1",
        returnType: "independent",
        clientName: "ansh",
        clientPhone: "7485667589",
        priceCategory: "Regular",
        receiveDate: "2026-12-31",
        productName: "MA 338",
        quantity: 2,
        batchNo: "0",
        notes: "",
        allocatedQty: 0,
        remainingIndependentQty: 2,
        allocations: [],
      },
      {
        id: "ret-day1-2",
        returnType: "independent",
        clientName: "ansh",
        clientPhone: "7485667589",
        priceCategory: "Regular",
        receiveDate: "2026-12-31",
        productName: "SUNPLY BOARD 8MM",
        quantity: 10,
        batchNo: "0",
        notes: "",
        allocatedQty: 0,
        remainingIndependentQty: 10,
        allocations: [],
      },
      {
        id: "ret-day2-1",
        returnType: "independent",
        clientName: "ansh",
        clientPhone: "7485667589",
        priceCategory: "Regular",
        receiveDate: "2027-01-01",
        productName: "MA 338",
        quantity: 5,
        batchNo: "0",
        notes: "",
        allocatedQty: 0,
        remainingIndependentQty: 5,
        allocations: [],
      },
      {
        id: "ret-day2-2",
        returnType: "independent",
        clientName: "ansh",
        clientPhone: "7485667589",
        priceCategory: "Regular",
        receiveDate: "2027-01-01",
        productName: "E 405",
        quantity: 4,
        batchNo: "0",
        notes: "",
        allocatedQty: 0,
        remainingIndependentQty: 4,
        allocations: [],
      },
    ];
    mockGetSalesReturns.mockResolvedValue(multiDayReturns);

    render(
      <MemoryRouter>
        <SalesReturnPage />
      </MemoryRouter>,
    );

    const historyTab = await screen.findByRole("tab", { name: /Return History/i });
    switchToTab(historyTab);

    expect(await screen.findByText("01-01-2027")).toBeInTheDocument();
    expect(screen.getByText("31-12-2026")).toBeInTheDocument();
    expect(screen.getByText(/2 products.*Total: 9 Qty/i)).toBeInTheDocument();
    expect(screen.getByText(/2 products.*Total: 12 Qty/i)).toBeInTheDocument();

    // Header row + Day 2 grouped row + Day 1 grouped row = 3 rows total (today never merges with tomorrow)
    const rows = screen.getAllByRole("row");
    expect(rows).toHaveLength(3);
  });

  it("SalesReturnPage Return History keeps separate same-day submissions for the same client in separate rows", async () => {
    const twoSameDaySubmissions: SaleReturn[] = [
      {
        id: "ret-sub1-1",
        returnType: "independent",
        idempotencyKey: "retgrp:sub-1111:0",
        clientName: "Batch Client",
        clientPhone: "1234567890",
        priceCategory: "VASTRAM",
        receiveDate: "2026-12-31",
        productName: "E37 1185 HZ",
        quantity: 5,
        batchNo: "0",
        notes: "",
        createdAt: "2026-12-31T11:12:00.000Z",
        allocatedQty: 0,
        remainingIndependentQty: 5,
        allocations: [],
      },
      {
        id: "ret-sub1-2",
        returnType: "independent",
        idempotencyKey: "retgrp:sub-1111:1",
        clientName: "Batch Client",
        clientPhone: "1234567890",
        priceCategory: "VASTRAM",
        receiveDate: "2026-12-31",
        productName: "EDGE BAND 2MM",
        quantity: 5,
        batchNo: "S-2,REV",
        notes: "",
        createdAt: "2026-12-31T11:12:00.050Z",
        allocatedQty: 0,
        remainingIndependentQty: 5,
        allocations: [],
      },
      {
        id: "ret-sub2-1",
        returnType: "independent",
        idempotencyKey: "retgrp:sub-2222:0",
        clientName: "Batch Client",
        clientPhone: "1234567890",
        priceCategory: "VASTRAM",
        receiveDate: "2026-12-31",
        productName: "RP 1 HG",
        quantity: 5,
        batchNo: "0",
        notes: "",
        createdAt: "2026-12-31T11:13:00.000Z",
        allocatedQty: 0,
        remainingIndependentQty: 5,
        allocations: [],
      },
      {
        id: "ret-sub2-2",
        returnType: "independent",
        idempotencyKey: "retgrp:sub-2222:1",
        clientName: "Batch Client",
        clientPhone: "1234567890",
        priceCategory: "VASTRAM",
        receiveDate: "2026-12-31",
        productName: "TRIM 6MM",
        quantity: 5,
        batchNo: "0",
        notes: "",
        createdAt: "2026-12-31T11:13:00.050Z",
        allocatedQty: 0,
        remainingIndependentQty: 5,
        allocations: [],
      },
    ];
    mockGetSalesReturns.mockResolvedValue(twoSameDaySubmissions);

    render(
      <MemoryRouter>
        <SalesReturnPage />
      </MemoryRouter>,
    );

    const historyTab = await screen.findByRole("tab", { name: /Return History/i });
    switchToTab(historyTab);

    expect(await screen.findByText("E37 1185 HZ")).toBeInTheDocument();
    expect(screen.getByText("EDGE BAND 2MM")).toBeInTheDocument();
    expect(screen.getByText("RP 1 HG")).toBeInTheDocument();
    expect(screen.getByText("TRIM 6MM")).toBeInTheDocument();

    // Two separate Save Return clicks -> 2 distinct grouped data rows (not merged into "4 products • Total: 20 Qty")
    const rows = screen.getAllByRole("row");
    expect(rows).toHaveLength(3);
    expect(screen.getAllByText(/2 products.*Total: 10 Qty/i)).toHaveLength(2);
    expect(screen.queryByText(/4 products/i)).not.toBeInTheDocument();
  });

  it("SalesReturnPage Edit dialog keeps product & batch read-only, updates qty/date with idempotency key, locks double-submit, and keeps sibling intact", async () => {
    const groupedReturns: SaleReturn[] = [
      {
        id: "ret-edit-1",
        returnType: "independent",
        status: "Active",
        idempotencyKey: "retgrp:abc:0",
        clientName: "Edit Flow Client",
        clientPhone: "9898989898",
        priceCategory: "Regular",
        receiveDate: "2026-12-30",
        productName: "MA 338",
        quantity: 5,
        batchNo: "0",
        notes: "",
        allocatedQty: 0,
        remainingIndependentQty: 5,
        allocations: [],
      },
      {
        id: "ret-edit-2",
        returnType: "independent",
        status: "Active",
        idempotencyKey: "retgrp:abc:1",
        clientName: "Edit Flow Client",
        clientPhone: "9898989898",
        priceCategory: "Regular",
        receiveDate: "2026-12-30",
        productName: "SUNPLY BOARD 8MM",
        quantity: 3,
        batchNo: "0",
        notes: "",
        allocatedQty: 0,
        remainingIndependentQty: 3,
        allocations: [],
      },
    ];
    mockGetSalesReturns.mockResolvedValue(groupedReturns);
    mockGetBatches.mockResolvedValue([
      {
        id: "batch-ma-0",
        productName: "MA 338",
        category: "ACRIKA",
        batchNumber: "0",
        quantity: 10,
        availableQty: 15,
        displayQty: 0,
        damageQty: 0,
        holdQty: 0,
        soldQty: 0,
        independentReturnedQty: 5,
        isNil: false,
        status: "Active",
        description: "",
        date: "2026-12-01",
      },
    ]);

    let resolvePendingSave: ((val: any) => void) | null = null;
    mockUpdateSalesReturn.mockImplementation(
      () =>
        new Promise((res) => {
          resolvePendingSave = res;
        }),
    );

    render(
      <MemoryRouter>
        <SalesReturnPage />
      </MemoryRouter>,
    );

    const historyTab = await screen.findByRole("tab", { name: /Return History/i });
    switchToTab(historyTab);
    expect(await screen.findByText("MA 338")).toBeInTheDocument();

    fireEvent.click(screen.getAllByTitle("Edit Return")[0]);
    const editDialog = await screen.findByRole("dialog");

    const prodInput = within(editDialog).getByDisplayValue("MA 338") as HTMLInputElement;
    const batchInput = within(editDialog).getByDisplayValue("0") as HTMLInputElement;
    expect(prodInput.disabled).toBe(true);
    expect(batchInput.disabled).toBe(true);
    expect(within(editDialog).getByText(/Product and batch are locked on existing returns/i)).toBeInTheDocument();

    const qtyInput = within(editDialog).getByDisplayValue("5");
    fireEvent.change(qtyInput, { target: { value: "8" } });

    const saveBtn = within(editDialog).getByRole("button", { name: /Save Changes/i });
    fireEvent.click(saveBtn);
    // Double-click while saving in flight must NOT fire a second PUT request
    fireEvent.click(saveBtn);

    expect(mockUpdateSalesReturn).toHaveBeenCalledTimes(1);
    const [calledId, calledPayload] = mockUpdateSalesReturn.mock.calls[0];
    expect(calledId).toBe("ret-edit-1");
    expect(calledPayload.quantity).toBe(8);
    expect(calledPayload.batchNo).toBe("0");
    expect(typeof calledPayload.editIdempotencyKey).toBe("string");
    expect(calledPayload.editIdempotencyKey.length).toBeGreaterThan(5);

    resolvePendingSave?.({ ...groupedReturns[0], quantity: 8 });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  });

  it("SalesReturnPage supports cancelling one item in grouped Return History with confirmation, double-submit lock, error toast, and cancelled badge state", async () => {
    const returnsList: SaleReturn[] = [
      {
        id: "ret-c-1",
        returnType: "sales_linked",
        status: "Active",
        challanId: "ch-6",
        challanNo: "CH-0006",
        salesId: "sale-6",
        idempotencyKey: "retgrp:cgrp:0",
        clientName: "Ansh Cancel",
        clientPhone: "7485667589",
        priceCategory: "Regular",
        receiveDate: "2026-12-31",
        productName: "MA 338",
        quantity: 6,
        batchNo: "0",
        notes: "",
        allocatedQty: 0,
        remainingIndependentQty: 0,
        allocations: [],
      },
      {
        id: "ret-c-2",
        returnType: "sales_linked",
        status: "Active",
        challanId: "ch-7",
        challanNo: "CH-0007",
        salesId: "sale-7",
        idempotencyKey: "retgrp:cgrp:1",
        clientName: "Ansh Cancel",
        clientPhone: "7485667589",
        priceCategory: "Regular",
        receiveDate: "2026-12-31",
        productName: "SUNPLY BOARD 8MM",
        quantity: 10,
        batchNo: "S-1",
        notes: "",
        allocatedQty: 0,
        remainingIndependentQty: 0,
        allocations: [],
      },
    ];
    mockGetSalesReturns.mockResolvedValue(returnsList);

    let resolvePendingCancel: ((val: any) => void) | null = null;
    mockCancelSalesReturn
      .mockRejectedValueOnce(new Error("Cannot cancel sales return because linked challan CH-0006 is already cancelled."))
      .mockImplementationOnce(
        () =>
          new Promise((res) => {
            resolvePendingCancel = res;
          }),
      );

    render(
      <MemoryRouter>
        <SalesReturnPage />
      </MemoryRouter>,
    );

    const historyTab = await screen.findByRole("tab", { name: /Return History/i });
    switchToTab(historyTab);
    expect(await screen.findByText("MA 338")).toBeInTheDocument();

    // Open Cancel Return on ONLY the first line of the grouped row
    const cancelBtns = screen.getAllByTitle("Cancel Return");
    expect(cancelBtns).toHaveLength(2);
    fireEvent.click(cancelBtns[0]);

    const cancelDialog = await screen.findByRole("dialog");
    expect(within(cancelDialog).getByText("Cancel Sales Return")).toBeInTheDocument();
    expect(within(cancelDialog).getByText("MA 338")).toBeInTheDocument();
    expect(within(cancelDialog).getByText(/CH-0006/i)).toBeInTheDocument();

    // First attempt triggers API error toast and stays open
    const reasonInput = within(cancelDialog).getByPlaceholderText(/Wrong product/i);
    fireEvent.change(reasonInput, { target: { value: "Wrong item selected" } });
    fireEvent.click(within(cancelDialog).getByRole("button", { name: /Confirm Cancel Return/i }));
    await waitFor(() => {
      expect(mockCancelSalesReturn).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // Update mocked refreshed returns so first row renders Cancelled while sibling remains Active
    mockGetSalesReturns.mockResolvedValue([
      {
        ...returnsList[0],
        status: "Cancelled",
        isCancelled: true,
        cancelledAt: "2026-12-31T12:00:00Z",
        cancelNotes: "Wrong item selected",
      },
      returnsList[1],
    ]);

    // Second attempt: double-clicking Confirm fires only once (double-submit lock)
    const confirmBtn = within(cancelDialog).getByRole("button", { name: /Confirm Cancel Return/i });
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    expect(mockCancelSalesReturn).toHaveBeenCalledTimes(2);
    expect(mockCancelSalesReturn).toHaveBeenLastCalledWith("ret-c-1", {
      cancelDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      notes: "Wrong item selected",
    });

    resolvePendingCancel?.({
      success: true,
      alreadyCancelled: false,
      reversedQty: 6,
      salesReturn: { ...returnsList[0], status: "Cancelled", isCancelled: true },
    });

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    // Cancelled row stays visible with badge; Edit & Cancel now remain ONLY on sibling row (1 each)
    expect(await screen.findByText(/Cancelled \(CH-0006\)/i)).toBeInTheDocument();
    expect(screen.getAllByTitle("Edit Return")).toHaveLength(1);
    expect(screen.getAllByTitle("Cancel Return")).toHaveLength(1);
  });

  it("SalesReturnPage grouped Return History distinguishes Active, Cancelled, and Total quantities and preserves cancelled rows in CSV", async () => {
    const mixedGroup: SaleReturn[] = [
      {
        id: "ret-mix-active",
        returnType: "sales_linked",
        status: "Active",
        isCancelled: false,
        challanId: "ch-m-1",
        challanNo: "CH-0010",
        salesId: "sale-m-1",
        idempotencyKey: "retgrp:mix1:0",
        clientName: "Mixed Return Client",
        clientPhone: "9000000001",
        priceCategory: "Regular",
        receiveDate: "2026-12-31",
        productName: "ACTIVE-PROD",
        quantity: 10,
        batchNo: "0",
        notes: "Good item",
        allocatedQty: 0,
        remainingIndependentQty: 0,
        allocations: [],
      },
      {
        id: "ret-mix-cancelled",
        returnType: "sales_linked",
        status: "Cancelled",
        isCancelled: true,
        cancelledAt: "2026-12-31T14:30:00.000Z",
        cancelledBy: "Admin",
        cancelNotes: "Wrong product entered",
        challanId: "ch-m-2",
        challanNo: "CH-0011",
        salesId: "sale-m-2",
        idempotencyKey: "retgrp:mix1:1",
        clientName: "Mixed Return Client",
        clientPhone: "9000000001",
        priceCategory: "Regular",
        receiveDate: "2026-12-31",
        productName: "CANCELLED-PROD",
        quantity: 6,
        batchNo: "B-2",
        notes: "Wrong entry",
        allocatedQty: 0,
        remainingIndependentQty: 0,
        allocations: [],
      },
    ];
    mockGetSalesReturns.mockResolvedValue(mixedGroup);
    mockExportCSV.mockClear();

    render(
      <MemoryRouter>
        <SalesReturnPage />
      </MemoryRouter>,
    );

    const historyTab = await screen.findByRole("tab", { name: /Return History/i });
    switchToTab(historyTab);

    expect(await screen.findByText("ACTIVE-PROD")).toBeInTheDocument();
    expect(screen.getByText("CANCELLED-PROD")).toBeInTheDocument();
    expect(
      screen.getByText(/2 products.*Active: 10 Qty.*Cancelled: 6 Qty.*Total: 16 Qty/i),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Export CSV/i }));
    expect(mockExportCSV).toHaveBeenCalledTimes(1);
    const csvRows = mockExportCSV.mock.calls[0][0] as Record<string, unknown>[];
    expect(csvRows).toHaveLength(2);
    expect(csvRows[0]).toMatchObject({
      Product: "ACTIVE-PROD",
      Batch: "0",
      Quantity: 10,
      Status: "Active",
      "Return Type": "Sales-Linked",
      "Linked Challan": "CH-0010",
    });
    expect(csvRows[1]).toMatchObject({
      Product: "CANCELLED-PROD",
      Batch: "B-2",
      Quantity: 6,
      Status: "Cancelled",
      "Return Type": "Sales-Linked",
      "Linked Challan": "CH-0011",
      "Cancellation Date": "31-12-2026",
      "Cancellation Reason": "Wrong product entered",
    });

    const helperRows = buildSalesReturnCsvRows(mixedGroup);
    expect(helperRows).toHaveLength(2);
    expect(helperRows[1].Status).toBe("Cancelled");
  });

  it("ChallanPage print excludes item Desc and shows Gujarati Narration when added initially or via edit", async () => {
    mockGetChallanNotes.mockResolvedValue([]);
    mockUpdateChallan.mockResolvedValue({ success: true });
    mockGetClients.mockResolvedValue([
      { id: "cl-1", name: "Batch Client", nameGujarati: "બચ ક્લાઈન્ટ", phone: "1234567890", priceCategory: "Regular" },
    ]);
    mockGetBatches.mockResolvedValue([
      {
        id: "b-sun-0",
        productName: "SUNPLY BOARD 8MM",
        category: "FINE TOUCH",
        batchNumber: "0",
        quantity: 200,
        availableQty: 190,
        displayQty: 0,
        damageQty: 0,
        holdQty: 0,
        status: "Active",
        description: "Opening stock - batch zero",
        date: "2026-12-25",
      },
    ]);
    mockGetSales.mockResolvedValue([
      {
        id: "s-ch12",
        orderNo: "ORD-MYBLVHEN",
        customer: "Batch Client",
        clientPhone: "1234567890",
        product: "SUNPLY BOARD 8MM",
        category: "Regular",
        orderedQty: 10,
        deliveredQty: 0,
        pendingQty: 10,
        orderDate: "2026-12-31",
        valueCategory: "Standard",
        batchNo: "0",
        stockCategory: "Available",
        status: "Confirmed",
        remarks: "savli",
      },
    ]);
    mockGetChallans.mockResolvedValue([
      {
        id: "ch-0012-row",
        challanNo: "CH-0012",
        salesId: "s-ch12",
        customer: "Batch Client",
        clientPhone: "1234567890",
        product: "SUNPLY BOARD 8MM",
        batchNo: "0",
        quantity: 10,
        createdAt: "2026-12-31T10:00:00.000Z",
        notes: "savli",
        isPrinted: false,
        isBuilt: false,
        isCancelled: false,
        status: "Confirmed",
        stockCategory: "Available",
      },
    ]);

    let printedHtml = "";
    const fakeWin = {
      document: {
        open: vi.fn(),
        write: vi.fn((html: string) => {
          printedHtml = html;
        }),
        close: vi.fn(),
      },
      print: vi.fn(),
      close: vi.fn(),
    };
    const openSpy = vi.spyOn(window, "open").mockReturnValue(fakeWin as unknown as Window);

    try {
      render(
        <MemoryRouter>
          <ChallanPage />
        </MemoryRouter>,
      );

      expect(await screen.findByText("CH-0012")).toBeInTheDocument();
      const printBtn = screen.getByTitle("Print Full Challan");
      fireEvent.click(printBtn);

      await waitFor(() => {
        expect(fakeWin.document.write).toHaveBeenCalledTimes(1);
      });

      expect(printedHtml).toContain("SUNPLY BOARD 8MM");
      expect(printedHtml).toContain("Batch: 0");
      expect(printedHtml).not.toContain("Desc:");
      expect(printedHtml).not.toContain("Opening stock - batch zero");
      expect(printedHtml).toContain("વિગત / Narration:");
      expect(printedHtml).toContain("સાવલી");
    } finally {
      openSpy.mockRestore();
    }
  });
});
