import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import SalesPage from "@/pages/SalesPage";
import DeliveredDeliveries from "@/pages/DeliveredDeliveries";
import PendingDeliveries from "@/pages/PendingDeliveries";
import { mapBackendLedgerToSnapshots, buildProductIndex } from "@/pages/DailyExport";
import type { Challan, ChallanGroupItem, ChallanGroupUpdate, Sale, SaleReturn, StockBatch } from "@/lib/store";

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
const mockGetClients = vi.fn();
const mockGetChallans = vi.fn<() => Promise<Challan[]>>();
const mockGetProducts = vi.fn();
const mockGetRecentBatchUpdateProducts = vi.fn();

vi.mock("@/lib/store", async () => {
  const actual = await vi.importActual<typeof import("@/lib/store")>("@/lib/store");
  return {
    ...actual,
    getSales: () => mockGetSales(),
    getBatches: () => mockGetBatches(),
    getClients: () => mockGetClients(),
    getChallans: () => mockGetChallans(),
    getProducts: () => mockGetProducts(),
    getRecentBatchUpdateProducts: () => mockGetRecentBatchUpdateProducts(),
    updateOrderGroup: (orderNo: string, payload: ChallanGroupUpdate) => mockUpdateOrderGroup(orderNo, payload),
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
    mockGetClients.mockResolvedValue([
      { id: "client-1", name: "ansh", phone: "7485667589", priceCategory: "Regular", createdAt: "2026-08-08" },
    ]);
    mockGetChallans.mockResolvedValue(fixtureChallans);
    mockGetProducts.mockResolvedValue([]);
    mockGetRecentBatchUpdateProducts.mockResolvedValue({ productIds: [], productNames: [] });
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
});
