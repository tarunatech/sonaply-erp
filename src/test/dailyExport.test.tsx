import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import DailyExport, {
  mapBackendLedgerToSnapshots,
  buildProductIndex,
  computeLedgerTotals,
  buildLedgerExportRows,
  buildCategorySummaryCsv,
  parseSequenceTokens,
  buildCollapsedMovementSummary,
  formatMovementSummaryText,
  formatMovementTypeLabel,
  extractDocumentReference,
  type LedgerItem,
} from "@/pages/DailyExport";
import type { Purchase, Sale, SaleReturn, StockBatch, Challan } from "@/lib/store";

const mockToast = vi.fn();
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

const mockGetBatches = vi.fn<() => Promise<StockBatch[]>>();
const mockGetSales = vi.fn<() => Promise<Sale[]>>();
const mockGetPurchases = vi.fn<() => Promise<Purchase[]>>();
const mockGetSalesReturns = vi.fn<() => Promise<SaleReturn[]>>();
const mockGetChallans = vi.fn<() => Promise<Challan[]>>();
const mockGetDailyExportLedger = vi.fn();
const mockGetDailyExportLedgerTransactions = vi.fn();
const mockExportCSV = vi.fn();

vi.mock("@/lib/store", async () => {
  const actual = await vi.importActual<typeof import("@/lib/store")>("@/lib/store");
  return {
    ...actual,
    getBatches: () => mockGetBatches(),
    getSales: () => mockGetSales(),
    getPurchases: () => mockGetPurchases(),
    getSalesReturns: () => mockGetSalesReturns(),
    getChallans: () => mockGetChallans(),
    getDailyExportLedger: (params: unknown) => mockGetDailyExportLedger(params),
    getDailyExportLedgerTransactions: (params: unknown) =>
      mockGetDailyExportLedgerTransactions(params),
    exportCSV: (data: Record<string, unknown>[], filename: string) =>
      mockExportCSV(data, filename),
  };
});

describe("DailyExport Consolidated UI & Accounting Verification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetBatches.mockResolvedValue([
      {
        id: "b-1",
        productId: "p-1",
        productName: "ACRIKA-101",
        category: "ACRIKA",
        batchNumber: "S-1",
        supplier: "Sup1",
        quantity: 20,
        rate: 0,
        date: "2026-12-01",
        availableQty: 12,
        damageQty: 1,
        displayQty: 2,
        holdQty: 3,
        status: "Active",
      },
    ]);
    mockGetSales.mockResolvedValue([]);
    mockGetPurchases.mockResolvedValue([]);
    mockGetSalesReturns.mockResolvedValue([]);
    mockGetChallans.mockResolvedValue([]);
    mockGetDailyExportLedgerTransactions.mockResolvedValue([]);
  });

  it("1-7: mapBackendLedgerToSnapshots computes Total Stock (Avail+Hold+Disp+Dmg) and separates manual +, manual -, purchase, return, cancel, and sale", () => {
    const index = buildProductIndex([], [], [], []);
    const { products, totals } = mapBackendLedgerToSnapshots(
      [
        {
          productId: "p-1",
          productName: "PROD-MANUAL-BOTH",
          category: "ACRIKA",
          openingStock: 10,
          purchasedQty: 5,
          salesReturnQty: 2,
          cancelRestoredQty: 3,
          manualAddedQty: 6,
          salesQty: 4,
          manualDeductedQty: 2,
          totalAdditions: 16,
          totalSubtractions: 6,
          closingStockAtEnd: 20,
          closingAvailableAtEnd: 12,
          closingHoldAtEnd: 4,
          currentDisplay: 3,
          currentDamage: 1,
          currentAvailable: 16,
          historicalCategoriesAvailable: true,
        },
        {
          productId: "p-2",
          productName: "PROD-NEGATIVE",
          category: "ELITE LAM",
          openingStock: -2,
          purchasedQty: 0,
          salesReturnQty: 0,
          cancelRestoredQty: 0,
          manualAddedQty: 0,
          salesQty: 3,
          manualDeductedQty: 1,
          totalAdditions: 0,
          totalSubtractions: 4,
          closingStockAtEnd: -6,
          closingAvailableAtEnd: -6,
          closingHoldAtEnd: 0,
          currentDisplay: 0,
          currentDamage: 0,
          currentAvailable: -6,
          historicalCategoriesAvailable: true,
        },
      ],
      index,
    );

    expect(products).toHaveLength(2);
    const p1 = products.find((p) => p.productName === "PROD-MANUAL-BOTH")!;
    expect(p1.purchasedQty).toBe(5);
    expect(p1.salesReturnQty).toBe(2);
    expect(p1.cancelRestoredQty).toBe(3);
    expect(p1.manualAddedQty).toBe(6);
    expect(p1.manualDeductedQty).toBe(2);
    expect(p1.netManualAdjustment).toBe(4);
    expect(p1.soldQty).toBe(4);
    expect(p1.availableQty + p1.holdQty + p1.displayQty + p1.damageQty).toBe(20);
    expect(p1.totalStock).toBe(20);

    const p2 = products.find((p) => p.productName === "PROD-NEGATIVE")!;
    expect(p2.openingStock).toBe(-2);
    expect(p2.totalStock).toBe(-6);

    expect(totals.opening).toBe(8);
    expect(totals.purchased).toBe(5);
    expect(totals.returns).toBe(2);
    expect(totals.cancelRestored).toBe(3);
    expect(totals.manualAdded).toBe(6);
    expect(totals.sold).toBe(7);
    expect(totals.manualDeducted).toBe(3);
    expect(totals.netManual).toBe(3);
    expect(totals.totalStock).toBe(14);
    expect(totals.available + totals.hold + totals.display + totals.damage).toBe(14);
  });

  it("Category Overview & Date Range Ledger UI render grouped metrics, Total Stock description, Totals row, search/pagination sync, and preserve negative values", async () => {
    const ledgerRows: LedgerItem[] = Array.from({ length: 52 }, (_, idx) => {
      if (idx === 0) {
        return {
          productId: "p-1",
          productName: "ACRIKA-101",
          batchNo: "S-1",
          category: "ACRIKA",
          isDeadStock: false,
          isNil: false,
          isCancelled: false,
          historicalCategoriesAvailable: true,
          currentAvailable: 15,
          openingStock: 10,
          purchasedQty: 5,
          salesReturnQty: 2,
          cancelRestoredQty: 1,
          manualAddedQty: 4,
          salesQty: 3,
          manualDeductedQty: 1,
          totalAdditions: 12,
          totalSubtractions: 4,
          netChange: 8,
          closingStockAtEnd: 18,
          closingAvailableAtEnd: 12,
          closingHoldAtEnd: 3,
          currentDisplay: 2,
          currentDamage: 1,
          expectedClosing: 18,
          isMismatch: false,
          discrepancy: 0,
          sequence: "+5 +2 +1 +4 -3 -1",
          details: "",
          transactions: [],
        };
      }
      if (idx === 1) {
        return {
          productId: "p-2",
          productName: "NEG-BOARD",
          batchNo: "0",
          category: "ACRIKA",
          isDeadStock: false,
          isNil: false,
          isCancelled: false,
          historicalCategoriesAvailable: true,
          currentAvailable: -5,
          openingStock: -2,
          purchasedQty: 0,
          salesReturnQty: 0,
          cancelRestoredQty: 0,
          manualAddedQty: 0,
          salesQty: 3,
          manualDeductedQty: 0,
          totalAdditions: 0,
          totalSubtractions: 3,
          netChange: -3,
          closingStockAtEnd: -5,
          closingAvailableAtEnd: -5,
          closingHoldAtEnd: 0,
          currentDisplay: 0,
          currentDamage: 0,
          expectedClosing: -5,
          isMismatch: false,
          discrepancy: 0,
          sequence: "-3",
          details: "",
          transactions: [],
        };
      }
      return {
        productId: `p-extra-${idx}`,
        productName: `Z-ITEM-${idx}`,
        batchNo: "0",
        category: "ELITE LAM",
        isDeadStock: false,
        isNil: false,
        isCancelled: false,
        historicalCategoriesAvailable: true,
        currentAvailable: 2,
        openingStock: 1,
        purchasedQty: 1,
        salesReturnQty: 0,
        cancelRestoredQty: 0,
        manualAddedQty: 0,
        salesQty: 0,
        manualDeductedQty: 0,
        totalAdditions: 1,
        totalSubtractions: 0,
        netChange: 1,
        closingStockAtEnd: 2,
        closingAvailableAtEnd: 2,
        closingHoldAtEnd: 0,
        currentDisplay: 0,
        currentDamage: 0,
        expectedClosing: 2,
        isMismatch: false,
        discrepancy: 0,
        sequence: "+1",
        details: "",
        transactions: [],
      };
    });

    mockGetDailyExportLedger.mockResolvedValue({
      startDate: "2026-12-01",
      endDate: "2026-12-25",
      viewMode: "product",
      isHistoricalEnd: false,
      items: ledgerRows,
    });

    render(
      <MemoryRouter>
        <DailyExport />
      </MemoryRouter>,
    );

    // Wait for data load
    await waitFor(() => {
      expect(screen.getByTestId("ledger-totals-row")).toBeInTheDocument();
    });

    // Category Overview checks
    expect(screen.getByText(/Stock Position/i)).toBeInTheDocument();
    expect(screen.getByText(/Stock Added/i)).toBeInTheDocument();
    expect(screen.getByText(/Stock Deducted/i)).toBeInTheDocument();
    expect(screen.getByText(/Current Stock Breakdown/i)).toBeInTheDocument();
    expect(screen.getAllByText(/Total Stock/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Available \+ Hold \+ Display \+ Damaged/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/Manual Increase \(\+\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Manual Decrease \(-\)/i)).toBeInTheDocument();
    expect(screen.getByText(/Sales Returns/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /View Products \(52\)/i })).toBeInTheDocument();

    // Active From Date / To Date badges, column headers (Net Movement & Movement Details), and definitions
    expect(screen.getByTestId("ledger-from-date-badge")).toBeInTheDocument();
    expect(screen.getByTestId("ledger-to-date-badge")).toBeInTheDocument();
    expect(screen.getAllByText(/Opening \+ Inward - Outward/i).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole("columnheader", { name: /^Movement Details$/i })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: /^Net Movement$/i })).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: /Net Change/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: /Stock Sequence/i })).not.toBeInTheDocument();

    // Expandable Movement Details click loads real transaction details in order without inventing missing refs
    mockGetDailyExportLedgerTransactions.mockResolvedValueOnce([
      {
        id: "tx-1",
        date: "2026-12-05",
        type: "Addition",
        qty: 5,
        description: "Purchase from PALEX LAMINATES (Batch: S-1)",
        source: "purchase",
      },
      {
        id: "tx-2",
        date: "2026-12-12",
        type: "Subtraction",
        qty: 3,
        description: "Order ORD-MY123456 bulk sale",
        source: "sale",
      },
    ]);
    fireEvent.click(screen.getByTestId("movement-details-toggle-ACRIKA-101"));
    const expandedPanel = await screen.findByTestId("movement-details-panel-ACRIKA-101");
    expect(within(expandedPanel).getByText("05-12-2026")).toBeInTheDocument();
    expect(within(expandedPanel).getByText("Purchase")).toBeInTheDocument();
    expect(within(expandedPanel).getByText("—")).toBeInTheDocument();
    expect(within(expandedPanel).getByText("+5")).toBeInTheDocument();
    expect(within(expandedPanel).getByText("12-12-2026")).toBeInTheDocument();
    expect(within(expandedPanel).getByText("Sale")).toBeInTheDocument();
    expect(within(expandedPanel).getByText("ORD-MY123456")).toBeInTheDocument();
    expect(within(expandedPanel).getByText("−3")).toBeInTheDocument();

    // Totals row across ALL 52 items (across page 1 & page 2!):
    // Products: 52, Batches: 52
    // Opening: 10 + (-2) + 50*1 = 58
    // Inward: 12 + 0 + 50*1 = 62
    // Outward: 4 + 3 + 0 = 7
    // Net Movement: 62 - 7 = +55
    // Closing: 58 + 62 - 7 = 113 (Avail: 107 · Hold: 3 · Disp: 2 · Dmg: 1)
    const totalsRow = screen.getByTestId("ledger-totals-row");
    expect(within(totalsRow).getByTestId("ledger-total-products")).toHaveTextContent("Products: 52");
    expect(within(totalsRow).getByTestId("ledger-total-batches")).toHaveTextContent("Batches: 52");
    expect(within(totalsRow).getByTestId("ledger-total-opening")).toHaveTextContent("58");
    expect(within(totalsRow).getByTestId("ledger-total-inward")).toHaveTextContent("+62");
    expect(within(totalsRow).getByTestId("ledger-total-outward")).toHaveTextContent("−7");
    expect(within(totalsRow).getByTestId("ledger-total-net")).toHaveTextContent("+55");
    expect(within(totalsRow).getByTestId("ledger-total-closing")).toHaveTextContent("113");
    expect(within(totalsRow).getByTestId("ledger-total-closing")).toHaveTextContent("Avail: 107 · Hold: 3 · Disp: 2 · Dmg: 1");

    // Pagination preserved (50 of 52 on page 1, Next button present)
    expect(screen.getByRole("button", { name: /Next/i })).toBeInTheDocument();

    // Filter by search ("NEG-BOARD") dynamically updates Totals row to exact negative figures (-2, +0, −3, −3, -5)
    const searchInput = screen.getByPlaceholderText(/Search product/i);
    fireEvent.change(searchInput, { target: { value: "NEG-BOARD" } });

    await waitFor(() => {
      const filteredTotals = screen.getByTestId("ledger-totals-row");
      expect(within(filteredTotals).getByTestId("ledger-total-products")).toHaveTextContent("Products: 1");
      expect(within(filteredTotals).getByTestId("ledger-total-opening")).toHaveTextContent("-2");
      expect(within(filteredTotals).getByTestId("ledger-total-inward")).toHaveTextContent("+0");
      expect(within(filteredTotals).getByTestId("ledger-total-outward")).toHaveTextContent("−3");
      expect(within(filteredTotals).getByTestId("ledger-total-net")).toHaveTextContent("−3");
      expect(within(filteredTotals).getByTestId("ledger-total-closing")).toHaveTextContent("-5");
    });

    // Clear search and test Export Ledger calls exportCSV with consistent headings & TOTALS row
    fireEvent.change(searchInput, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /Export Ledger Totals/i }));
    expect(mockExportCSV).toHaveBeenCalledTimes(1);
    const exportedRows = mockExportCSV.mock.calls[0][0] as Record<string, unknown>[];
    expect(exportedRows).toHaveLength(53); // 52 products + 1 TOTALS row
    expect(exportedRows[0]["Net Movement"]).toBe(8);
    expect(exportedRows[0]["Movement Details"]).toBe("+5 +2 +1 +4 -3 -1");
    const csvTotals = exportedRows[52];
    expect(csvTotals["Product Name"]).toBe("TOTALS (52 products, 52 batches)");
    const openKey = Object.keys(csvTotals).find((k) => k.startsWith("Opening Stock"))!;
    const inwardKey = Object.keys(csvTotals).find((k) => k.startsWith("Inward (+)"))!;
    const outwardKey = Object.keys(csvTotals).find((k) => k.startsWith("Outward (-)"))!;
    const closeKey = Object.keys(csvTotals).find((k) => k.startsWith("Closing Stock"))!;
    expect(csvTotals[openKey]).toBe(58);
    expect(csvTotals[inwardKey]).toBe(62);
    expect(csvTotals[outwardKey]).toBe(7);
    expect(csvTotals["Net Movement"]).toBe(55);
    expect(csvTotals[closeKey]).toBe(113);
  }, 15000);

  it("14 & 15: Historical endDate communicates bucket unavailability cleanly in UI and CSVs", async () => {
    const histRows: LedgerItem[] = [
      {
        productId: "p-h",
        productName: "HIST-ITEM",
        batchNo: "0",
        category: "ACRIKA",
        isDeadStock: false,
        isNil: false,
        isCancelled: false,
        historicalCategoriesAvailable: false,
        currentAvailable: 25,
        openingStock: 10,
        purchasedQty: 10,
        salesReturnQty: 0,
        cancelRestoredQty: 0,
        manualAddedQty: 0,
        salesQty: 5,
        manualDeductedQty: 0,
        totalAdditions: 10,
        totalSubtractions: 5,
        netChange: 5,
        closingStockAtEnd: 15,
        closingAvailableAtEnd: 15,
        closingHoldAtEnd: 0,
        currentDisplay: 0,
        currentDamage: 0,
        expectedClosing: 15,
        isMismatch: false,
        discrepancy: 0,
        sequence: "+10 -5",
        details: "",
        transactions: [],
      },
    ];

    mockGetDailyExportLedger.mockResolvedValue({
      startDate: "2026-12-01",
      endDate: "2026-12-10",
      viewMode: "product",
      isHistoricalEnd: true,
      items: histRows,
    });

    render(
      <MemoryRouter>
        <DailyExport />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getAllByText(/Historical end date selected/i).length).toBeGreaterThan(0);
    });
    expect(screen.getAllByText(/N\/A \(Historical\)/i).length).toBeGreaterThan(0);
    // Ensure misleading 0 buckets are NOT shown in historical closing cell
    expect(within(screen.getByTestId("ledger-total-closing")).queryByText(/Hold: 0/i)).not.toBeInTheDocument();

    // Verify Ledger CSV helper marks historical buckets N/A (Historical)
    const ledgerExport = buildLedgerExportRows(histRows, "2026-12-01", "2026-12-10");
    expect(ledgerExport[0]["Available Qty"]).toBe("N/A (Historical)");
    expect(ledgerExport[0]["Hold Qty"]).toBe("N/A (Historical)");
    expect(ledgerExport[0]["Display Qty"]).toBe("N/A (Historical)");
    expect(ledgerExport[0]["Damaged Qty"]).toBe("N/A (Historical)");
    expect(ledgerExport[1]["Available Qty"]).toBe("N/A (Historical)");

    // Verify Category Summary CSV headings & values
    const snap = mapBackendLedgerToSnapshots(histRows, buildProductIndex([], [], [], []));
    const catCsv = buildCategorySummaryCsv(snap.products, snap.totals, {
      selectedCategory: "All Categories",
      categoryStartDate: "2026-12-01",
      categoryEndDate: "2026-12-10",
      generatedOnDate: "2026-12-25",
    });
    expect(catCsv).toContain("Manual Increase (+)");
    expect(catCsv).toContain("Manual Decrease (-)");
    expect(catCsv).toContain("Total Stock (Available + Hold + Display + Damaged)");
    expect(catCsv).toContain("N/A (Historical)");

    // Verify computeLedgerTotals preserves reconciliation formula cleanly
    const t = computeLedgerTotals(histRows);
    expect(t.hasHistoricalRows).toBe(true);
    expect(t.opening).toBe(10);
    expect(t.inward).toBe(10);
    expect(t.outward).toBe(5);
    expect(t.netMovement).toBe(5);
    expect(t.closing).toBe(15);
    expect(t.reconciledClosing).toBe(t.closing);
  });

  it("Multi-batch Totals row never double-counts products & sequence helpers parse without fabrication", () => {
    const tokens = parseSequenceTokens("+10 -4 +2");
    expect(tokens).toEqual([
      { raw: "+10", sign: "add", display: "+10" },
      { raw: "-4", sign: "sub", display: "−4" },
      { raw: "+2", sign: "add", display: "+2" },
    ]);
    expect(parseSequenceTokens("-")).toEqual([{ raw: "-", sign: "neutral", display: "-" }]);
    expect(formatMovementTypeLabel({ source: "sale_cancel", type: "Addition" })).toBe("Cancellation Restored");
    expect(extractDocumentReference("Purchase from PALEX (Batch: 0)")).toBe("—");
    expect(extractDocumentReference("Cancelled order ORD-MY2KJUJU (CH-0197)")).toBe("ORD-MY2KJUJU, CH-0197");

    const multiBatchRows: LedgerItem[] = [
      {
        productId: "p-1",
        batchId: "b-1",
        productName: "ACRIKA-101",
        batchNo: "B1",
        category: "ACRIKA",
        isDeadStock: false,
        isNil: false,
        isCancelled: false,
        historicalCategoriesAvailable: true,
        currentAvailable: 10,
        openingStock: 5,
        totalAdditions: 5,
        totalSubtractions: 0,
        netChange: 5,
        closingStockAtEnd: 10,
        closingAvailableAtEnd: 8,
        closingHoldAtEnd: 1,
        currentDisplay: 1,
        currentDamage: 0,
        expectedClosing: 10,
        isMismatch: false,
        discrepancy: 0,
        sequence: "+5",
        details: "",
        transactions: [],
      },
      {
        productId: "p-1",
        batchId: "b-2",
        productName: "ACRIKA-101",
        batchNo: "B2",
        category: "ACRIKA",
        isDeadStock: false,
        isNil: false,
        isCancelled: false,
        historicalCategoriesAvailable: true,
        currentAvailable: 12,
        openingStock: 10,
        totalAdditions: 4,
        totalSubtractions: 2,
        netChange: 2,
        closingStockAtEnd: 12,
        closingAvailableAtEnd: 10,
        closingHoldAtEnd: 0,
        currentDisplay: 0,
        currentDamage: 2,
        expectedClosing: 12,
        isMismatch: false,
        discrepancy: 0,
        sequence: "+4 -2",
        details: "",
        transactions: [],
      },
      {
        productId: "p-2",
        batchId: "b-3",
        productName: "E-202",
        batchNo: "0",
        category: "ELITE LAM",
        isDeadStock: false,
        isNil: false,
        isCancelled: false,
        historicalCategoriesAvailable: true,
        currentAvailable: 3,
        openingStock: 6,
        totalAdditions: 0,
        totalSubtractions: 3,
        netChange: -3,
        closingStockAtEnd: 3,
        closingAvailableAtEnd: 3,
        closingHoldAtEnd: 0,
        currentDisplay: 0,
        currentDamage: 0,
        expectedClosing: 3,
        isMismatch: false,
        discrepancy: 0,
        sequence: "-3",
        details: "",
        transactions: [],
      },
    ];

    const totals = computeLedgerTotals(multiBatchRows, "product_batch");
    expect(totals.productCount).toBe(2); // ACRIKA-101 (2 batches) + E-202 = 2 distinct products
    expect(totals.batchCount).toBe(3);   // 3 batch rows
    expect(totals.opening).toBe(21);
    expect(totals.inward).toBe(9);
    expect(totals.outward).toBe(5);
    expect(totals.netMovement).toBe(4);
    expect(totals.closing).toBe(25);
    expect(totals.available + totals.hold + totals.display + totals.damage).toBe(25);
  });

  it("Product vs Product+Batch view isolates multi-batch MA 338, preserves comma/slash batches, and shows batch identity in Movement Details", async () => {
    const productRows: LedgerItem[] = [
      {
        productId: "p-ma",
        batchId: null,
        productName: "MA 338",
        batchNo: "All Batches (2)",
        batchCount: 2,
        batchNumbers: ["0", "MA-338-B2"],
        category: "FINE TOUCH",
        isDeadStock: false,
        isNil: false,
        isCancelled: false,
        historicalCategoriesAvailable: true,
        currentAvailable: 24,
        openingStock: 0,
        totalAdditions: 24,
        totalSubtractions: 0,
        purchasedQty: 0,
        openingStockQty: 24,
        closingStockAtEnd: 24,
        closingAvailableAtEnd: 21,
        closingHoldAtEnd: 0,
        currentDisplay: 3,
        currentDamage: 0,
        netChange: 24,
        expectedClosing: 24,
        isMismatch: false,
        discrepancy: 0,
        sequence: "+15 +1 +6 +2",
        movementSummary: [
          { batchId: "b-ma-0", batchNo: "0", stockCategory: "Available", addQty: 15, subQty: 0 },
          { batchId: "b-ma-0", batchNo: "0", stockCategory: "Display", addQty: 1, subQty: 0 },
          { batchId: "b-ma-b2", batchNo: "MA-338-B2", stockCategory: "Available", addQty: 6, subQty: 0 },
          { batchId: "b-ma-b2", batchNo: "MA-338-B2", stockCategory: "Display", addQty: 2, subQty: 0 },
        ],
        details: "",
        transactions: [],
      },
      {
        productId: "p-edge",
        batchId: null,
        productName: "EDGE BAND 2MM",
        batchNo: "All Batches (2)",
        batchCount: 2,
        batchNumbers: ["S-1/A", "S-2,REV"],
        category: "PVC",
        isDeadStock: false,
        isNil: false,
        isCancelled: false,
        historicalCategoriesAvailable: true,
        currentAvailable: 30,
        openingStock: 0,
        totalAdditions: 30,
        totalSubtractions: 0,
        purchasedQty: 0,
        openingStockQty: 30,
        closingStockAtEnd: 30,
        closingAvailableAtEnd: 30,
        closingHoldAtEnd: 0,
        currentDisplay: 0,
        currentDamage: 0,
        netChange: 30,
        expectedClosing: 30,
        isMismatch: false,
        discrepancy: 0,
        sequence: "+20 +10",
        details: "",
        transactions: [],
      },
    ];

    const batchRows: LedgerItem[] = [
      {
        productId: "p-ma",
        batchId: "b-ma-0",
        productName: "MA 338",
        batchNo: "0",
        batchCount: 1,
        batchNumbers: ["0"],
        category: "FINE TOUCH",
        isDeadStock: false,
        isNil: false,
        isCancelled: false,
        historicalCategoriesAvailable: true,
        currentAvailable: 16,
        openingStock: 0,
        totalAdditions: 16,
        totalSubtractions: 0,
        openingStockQty: 16,
        closingStockAtEnd: 16,
        closingAvailableAtEnd: 15,
        closingHoldAtEnd: 0,
        currentDisplay: 1,
        currentDamage: 0,
        netChange: 16,
        expectedClosing: 16,
        isMismatch: false,
        discrepancy: 0,
        sequence: "+15 +1",
        movementSummary: [
          { batchId: "b-ma-0", batchNo: "0", stockCategory: "Available", addQty: 15, subQty: 0 },
          { batchId: "b-ma-0", batchNo: "0", stockCategory: "Display", addQty: 1, subQty: 0 },
        ],
        details: "",
        transactions: [],
      },
      {
        productId: "p-ma",
        batchId: "b-ma-b2",
        productName: "MA 338",
        batchNo: "MA-338-B2",
        batchCount: 1,
        batchNumbers: ["MA-338-B2"],
        category: "FINE TOUCH",
        isDeadStock: false,
        isNil: false,
        isCancelled: false,
        historicalCategoriesAvailable: true,
        currentAvailable: 8,
        openingStock: 0,
        totalAdditions: 8,
        totalSubtractions: 0,
        openingStockQty: 8,
        closingStockAtEnd: 8,
        closingAvailableAtEnd: 6,
        closingHoldAtEnd: 0,
        currentDisplay: 2,
        currentDamage: 0,
        netChange: 8,
        expectedClosing: 8,
        isMismatch: false,
        discrepancy: 0,
        sequence: "+6 +2",
        movementSummary: [
          { batchId: "b-ma-b2", batchNo: "MA-338-B2", stockCategory: "Available", addQty: 6, subQty: 0 },
          { batchId: "b-ma-b2", batchNo: "MA-338-B2", stockCategory: "Display", addQty: 2, subQty: 0 },
        ],
        details: "",
        transactions: [],
      },
      {
        productId: "p-edge",
        batchId: "b-edge-1",
        productName: "EDGE BAND 2MM",
        batchNo: "S-1/A",
        batchCount: 1,
        batchNumbers: ["S-1/A"],
        category: "PVC",
        isDeadStock: false,
        isNil: false,
        isCancelled: false,
        historicalCategoriesAvailable: true,
        currentAvailable: 20,
        openingStock: 0,
        totalAdditions: 20,
        totalSubtractions: 0,
        openingStockQty: 20,
        closingStockAtEnd: 20,
        closingAvailableAtEnd: 20,
        closingHoldAtEnd: 0,
        currentDisplay: 0,
        currentDamage: 0,
        netChange: 20,
        expectedClosing: 20,
        isMismatch: false,
        discrepancy: 0,
        sequence: "+20",
        details: "",
        transactions: [],
      },
      {
        productId: "p-edge",
        batchId: "b-edge-2",
        productName: "EDGE BAND 2MM",
        batchNo: "S-2,REV",
        batchCount: 1,
        batchNumbers: ["S-2,REV"],
        category: "PVC",
        isDeadStock: false,
        isNil: false,
        isCancelled: false,
        historicalCategoriesAvailable: true,
        currentAvailable: 10,
        openingStock: 0,
        totalAdditions: 10,
        totalSubtractions: 0,
        openingStockQty: 10,
        closingStockAtEnd: 10,
        closingAvailableAtEnd: 10,
        closingHoldAtEnd: 0,
        currentDisplay: 0,
        currentDamage: 0,
        netChange: 10,
        expectedClosing: 10,
        isMismatch: false,
        discrepancy: 0,
        sequence: "+10",
        details: "",
        transactions: [],
      },
    ];

    mockGetDailyExportLedger.mockImplementation(async (params: { viewMode?: string }) => ({
      startDate: "2026-12-25",
      endDate: "2026-12-25",
      viewMode: params.viewMode || "product",
      isHistoricalEnd: false,
      items: params.viewMode === "product_batch" ? batchRows : productRows,
    }));

    mockGetDailyExportLedgerTransactions.mockImplementation(
      async (params: { batchId?: string; productId?: string }) => {
        if (params.batchId === "b-ma-b2") {
          return [
            {
              id: "m-b2-a",
              date: "2026-12-25",
              type: "Addition",
              qty: 6,
              description: "Opening Stock Import",
              source: "opening_stock",
              batchId: "b-ma-b2",
              batchNo: "MA-338-B2",
              stockCategory: "Available",
            },
            {
              id: "m-b2-d",
              date: "2026-12-25",
              type: "Addition",
              qty: 2,
              description: "Opening Stock Import",
              source: "opening_stock",
              batchId: "b-ma-b2",
              batchNo: "MA-338-B2",
              stockCategory: "Display",
            },
          ];
        }
        return [
          {
            id: "m-0-a",
            date: "2026-12-25",
            type: "Addition",
            qty: 15,
            description: "Opening Stock Import",
            source: "opening_stock",
            batchId: "b-ma-0",
            batchNo: "0",
            stockCategory: "Available",
          },
          {
            id: "m-0-d",
            date: "2026-12-25",
            type: "Addition",
            qty: 1,
            description: "Opening Stock Import",
            source: "opening_stock",
            batchId: "b-ma-0",
            batchNo: "0",
            stockCategory: "Display",
          },
          {
            id: "m-b2-a",
            date: "2026-12-25",
            type: "Addition",
            qty: 6,
            description: "Opening Stock Import",
            source: "opening_stock",
            batchId: "b-ma-b2",
            batchNo: "MA-338-B2",
            stockCategory: "Available",
          },
          {
            id: "m-b2-d",
            date: "2026-12-25",
            type: "Addition",
            qty: 2,
            description: "Opening Stock Import",
            source: "opening_stock",
            batchId: "b-ma-b2",
            batchNo: "MA-338-B2",
            stockCategory: "Display",
          },
        ];
      },
    );

    render(
      <MemoryRouter>
        <DailyExport />
      </MemoryRouter>,
    );

    // Default view = Product: Product button highlighted & aria-pressed="true", Product+Batch inactive
    const selectorGroup = screen.getByTestId("ledger-view-selector");
    const productBtn = within(selectorGroup).getByRole("button", { name: /^Product$/i });
    const productBatchBtn = within(selectorGroup).getByRole("button", {
      name: /^Product \+ Batch$/i,
    });
    expect(productBtn).toHaveAttribute("aria-pressed", "true");
    expect(productBtn.className).toContain("bg-primary");
    expect(productBtn.className).toContain("text-primary-foreground");
    expect(productBtn.className).toContain("focus-visible:ring-2");
    expect(productBatchBtn).toHaveAttribute("aria-pressed", "false");
    expect(productBatchBtn.className).toContain("bg-transparent");
    expect(productBatchBtn.className).toContain("hover:bg-white/80");

    // Default view = Product: MA 338 shows All Batches (2) and aggregated 24 total (21 avail, 3 disp)
    const allBatchesBadges = await screen.findAllByText("All Batches (2)");
    expect(allBatchesBadges).toHaveLength(2);
    const maToggleProd = screen.getByTestId("movement-details-toggle-MA 338");
    expect(maToggleProd).toHaveTextContent("Batch 0:");
    expect(maToggleProd).toHaveTextContent("Available +15");
    expect(maToggleProd).toHaveTextContent("Display +1");
    expect(maToggleProd).toHaveTextContent("Batch MA-338-B2:");
    expect(maToggleProd).toHaveTextContent("Available +6");
    expect(maToggleProd).toHaveTextContent("Display +2");
    expect(maToggleProd).toHaveTextContent("Total Inward: +24");
    const totalsProduct = screen.getByTestId("ledger-totals-row");
    expect(within(totalsProduct).getByTestId("ledger-total-products")).toHaveTextContent("Products: 2");
    expect(within(totalsProduct).getByTestId("ledger-total-batches")).toHaveTextContent("Batches: 4");
    expect(within(totalsProduct).getByTestId("ledger-total-closing")).toHaveTextContent("54");

    // Expand Movement Details in Product view: identifies both batches and stock categories
    fireEvent.click(maToggleProd);
    const prodPanel = await screen.findByTestId("movement-details-panel-MA 338");
    expect(within(prodPanel).getAllByText("MA-338-B2").length).toBeGreaterThanOrEqual(2);
    expect(within(prodPanel).getAllByText("0").length).toBeGreaterThanOrEqual(2);
    expect(within(prodPanel).getByText("+15")).toBeInTheDocument();
    expect(within(prodPanel).getByText("+6")).toBeInTheDocument();

    // Switch to Product + Batch view: highlights Product+Batch immediately and splits MA 338 rows
    fireEvent.click(productBatchBtn);
    expect(productBatchBtn).toHaveAttribute("aria-pressed", "true");
    expect(productBatchBtn.className).toContain("bg-primary");
    expect(productBtn).toHaveAttribute("aria-pressed", "false");
    expect(productBtn.className).toContain("bg-transparent");
    const b2Toggle = await screen.findByTestId("movement-details-toggle-MA 338--MA-338-B2");
    const b0Toggle = screen.getByTestId("movement-details-toggle-MA 338--0");
    expect(b0Toggle).toHaveTextContent("Available +15");
    expect(b0Toggle).toHaveTextContent("Display +1");
    expect(b0Toggle).toHaveTextContent("Total Inward: +16");
    expect(b0Toggle).not.toHaveTextContent("Available +6");
    expect(b2Toggle).toHaveTextContent("Available +6");
    expect(b2Toggle).toHaveTextContent("Display +2");
    expect(b2Toggle).toHaveTextContent("Total Inward: +8");
    expect(b2Toggle).not.toHaveTextContent("Available +15");
    expect(screen.getByText("S-1/A")).toBeInTheDocument();
    expect(screen.getByText("S-2,REV")).toBeInTheDocument();

    // Clicking Product back switches highlight & restores Product rows, while failed switch rolls back highlight
    fireEvent.click(productBtn);
    expect(productBtn).toHaveAttribute("aria-pressed", "true");
    expect(productBatchBtn).toHaveAttribute("aria-pressed", "false");
    await screen.findByTestId("movement-details-toggle-MA 338");

    mockGetDailyExportLedger.mockRejectedValueOnce(new Error("Network glitch"));
    fireEvent.click(productBatchBtn);
    await waitFor(() => {
      expect(productBtn).toHaveAttribute("aria-pressed", "true");
      expect(productBatchBtn).toHaveAttribute("aria-pressed", "false");
    });

    // Switch cleanly back to Product + Batch for isolated expansion & search tests
    fireEvent.click(productBatchBtn);
    await screen.findByTestId("movement-details-toggle-MA 338--MA-338-B2");

    // Expand only MA 338 Batch MA-338-B2: isolated to batchId b-ma-b2 (+6, +2) and never shows +15 from Batch 0
    fireEvent.click(screen.getByTestId("movement-details-toggle-MA 338--MA-338-B2"));
    const batchPanel = await screen.findByTestId("movement-details-panel-MA 338--MA-338-B2");
    await waitFor(() => {
      expect(within(batchPanel).getByText("+6")).toBeInTheDocument();
    });
    expect(within(batchPanel).getByText("+2")).toBeInTheDocument();
    expect(within(batchPanel).queryByText("+15")).not.toBeInTheDocument();

    // Search by comma batch S-2,REV isolates only that row & updates TOTALS cleanly
    const searchInput = screen.getByPlaceholderText(/Search product or batch/i);
    fireEvent.change(searchInput, { target: { value: "S-2,REV" } });
    await waitFor(() => {
      const filteredTotals = screen.getByTestId("ledger-totals-row");
      expect(within(filteredTotals).getByTestId("ledger-total-products")).toHaveTextContent("Products: 1");
      expect(within(filteredTotals).getByTestId("ledger-total-batches")).toHaveTextContent("Batches: 1");
      expect(within(filteredTotals).getByTestId("ledger-total-closing")).toHaveTextContent("10");
    });

    // Clear search and verify Export Batch Ledger preserves exact batch names
    fireEvent.change(searchInput, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /Export Batch Ledger/i }));
    expect(mockExportCSV).toHaveBeenCalled();
    const lastExport = mockExportCSV.mock.calls[mockExportCSV.mock.calls.length - 1][0] as Record<string, unknown>[];
    expect(lastExport.some((r) => r["Batch Number"] === "S-2,REV")).toBe(true);
    expect(lastExport.some((r) => r["Batch Number"] === "S-1/A")).toBe(true);
    expect(lastExport.some((r) => r["Batch Number"] === "MA-338-B2")).toBe(true);
    const b0ExportRow = lastExport.find(
      (r) => r["Product Name"] === "MA 338" && r["Batch Number"] === "0",
    )!;
    expect(String(b0ExportRow["Movement Summary"])).toContain("Available +15");
    expect(String(b0ExportRow["Movement Summary"])).toContain("Display +1");
    expect(String(b0ExportRow["Movement Summary"])).toContain("Total Inward: +16");
  }, 15000);

  it("buildCollapsedMovementSummary formats Available/Display/Damage/Hold labels, signs, empty lists, and CSV consistently", () => {
    const mixedItem: LedgerItem = {
      productId: "p-mix",
      batchId: null,
      productName: "MIX-PROD",
      batchNo: "All Batches (2)",
      batchCount: 2,
      batchNumbers: ["0", "B2"],
      category: "ACRIKA",
      isDeadStock: false,
      isNil: false,
      isCancelled: false,
      currentAvailable: 20,
      openingStock: 5,
      totalAdditions: 22,
      totalSubtractions: 7,
      netChange: 15,
      closingStockAtEnd: 20,
      closingAvailableAtEnd: 11,
      closingHoldAtEnd: 2,
      currentDisplay: 3,
      currentDamage: 4,
      expectedClosing: 20,
      isMismatch: false,
      discrepancy: 0,
      sequence: "+15 -5 +3 -2 +4",
      movementSummary: [
        { batchId: "b1", batchNo: "0", stockCategory: "Available", addQty: 15, subQty: 5 },
        { batchId: "b1", batchNo: "0", stockCategory: "Hold", addQty: 2, subQty: 0 },
        { batchId: "b2", batchNo: "B2", stockCategory: "Display", addQty: 3, subQty: 0 },
        { batchId: "b2", batchNo: "B2", stockCategory: "Damage", addQty: 2, subQty: 2 },
      ],
      details: "",
      transactions: [],
    };

    const prodSummary = buildCollapsedMovementSummary(mixedItem, "product");
    expect(prodSummary.hasMovements).toBe(true);
    expect(prodSummary.footerText).toBe("Inward: +22 · Outward: −7");
    expect(prodSummary.groups[0].batchNo).toBe("0");
    expect(prodSummary.groups[0].entries.map((e) => e.text)).toEqual([
      "Available +15",
      "Available −5",
      "Hold +2",
    ]);
    expect(prodSummary.groups[1].batchNo).toBe("B2");
    expect(prodSummary.groups[1].entries.map((e) => e.text)).toEqual([
      "Display +3",
      "Damage +2",
      "Damage −2",
    ]);

    const summaryText = formatMovementSummaryText(mixedItem, "product");
    expect(summaryText).toContain("Batch 0: Available +15, Available −5, Hold +2");
    expect(summaryText).toContain("Batch B2: Display +3, Damage +2, Damage −2");
    expect(summaryText).toContain("Inward: +22 · Outward: −7");

    // Single-batch item in product_batch mode never leaks another batch's summary
    const isolatedBatchSummary = buildCollapsedMovementSummary(
      { ...mixedItem, batchId: "b2", batchNo: "B2" },
      "product_batch",
    );
    expect(isolatedBatchSummary.groups).toHaveLength(1);
    expect(isolatedBatchSummary.groups[0].batchNo).toBe("B2");

    // Empty movements render cleanly
    const emptySummary = buildCollapsedMovementSummary(
      {
        ...mixedItem,
        totalAdditions: 0,
        totalSubtractions: 0,
        movementSummary: [],
      },
      "product",
    );
    expect(emptySummary.hasMovements).toBe(false);
    expect(emptySummary.footerText).toBe("No movements");
    expect(formatMovementSummaryText({ ...mixedItem, totalAdditions: 0, totalSubtractions: 0, movementSummary: [] }, "product")).toBe("No movements");

    // CSV compatibility: Unicode minus U+2212 in UI becomes pure ASCII '-' in CSV cells while preserving '+' & batch punctuation
    const negRow: LedgerItem = {
      ...mixedItem,
      productId: "p-e202",
      batchId: "b-e202-0",
      productName: "E 202",
      batchNo: "S-2,REV",
      batchNumbers: ["S-1/A", "S-2,REV"],
      totalAdditions: 15,
      totalSubtractions: 14,
      netChange: 1,
      closingStockAtEnd: 6,
      sequence: "+15 -14",
      movementSummary: [
        { batchId: "b-e202-0", batchNo: "S-2,REV", stockCategory: "Available", addQty: 15, subQty: 14 },
      ],
    };
    const uiText = formatMovementSummaryText(negRow, "product_batch");
    expect(uiText).toBe("Available +15 | Available −14 | Inward: +15 · Outward: −14");
    const csvRows = buildLedgerExportRows([negRow], "2026-12-25", "2026-12-25", "product_batch");
    expect(csvRows[0]["Movement Summary"]).toBe("Available +15 | Available -14 | Inward: +15 · Outward: -14");
    expect(String(csvRows[0]["Movement Summary"])).not.toContain("\u2212");
    expect(String(csvRows[0]["Movement Details"])).toBe("+15 -14");
    expect(String(csvRows[0]["Movement Details"])).not.toContain("\u2212");
    expect(csvRows[0]["Batch Number"]).toBe("S-2,REV");

    // Duplicate batch numbers sharing "0" with different batchIds stay distinct in collapsed summary
    const dupBatchItem: LedgerItem = {
      ...mixedItem,
      productName: "DUP-PROD",
      batchNo: "All Batches (2)",
      batchCount: 2,
      batchNumbers: ["0"],
      movementSummary: [
        { batchId: "dup-b1", batchNo: "0", stockCategory: "Available", addQty: 10, subQty: 0 },
        { batchId: "dup-b2", batchNo: "0", stockCategory: "Available", addQty: 5, subQty: 2 },
      ],
    };
    const dupSummary = buildCollapsedMovementSummary(dupBatchItem, "product");
    expect(dupSummary.groups).toHaveLength(2);
    expect(dupSummary.groups[0].batchId).toBe("dup-b1");
    expect(dupSummary.groups[1].batchId).toBe("dup-b2");
  });

  it("View / Clean modal matches displayed view mode and closes cleanly on Product <-> Product+Batch switch without stale selection", async () => {
    const productRows: LedgerItem[] = [
      {
        productId: "p-ma",
        batchId: null,
        productName: "MA 338",
        batchNo: "All Batches (2)",
        batchCount: 2,
        batchNumbers: ["0", "MA-338-B2"],
        category: "FINE TOUCH",
        isDeadStock: false,
        isNil: false,
        isCancelled: false,
        historicalCategoriesAvailable: true,
        currentAvailable: 24,
        openingStock: 0,
        totalAdditions: 24,
        totalSubtractions: 0,
        closingStockAtEnd: 24,
        closingAvailableAtEnd: 21,
        closingHoldAtEnd: 0,
        currentDisplay: 3,
        currentDamage: 0,
        netChange: 24,
        expectedClosing: 24,
        isMismatch: false,
        discrepancy: 0,
        sequence: "+15 +1 +6 +2",
        movementSummary: [
          { batchId: "b-ma-0", batchNo: "0", stockCategory: "Available", addQty: 15, subQty: 0 },
          { batchId: "b-ma-b2", batchNo: "MA-338-B2", stockCategory: "Available", addQty: 6, subQty: 0 },
        ],
        details: "",
        transactions: [],
      },
    ];

    const batchRows: LedgerItem[] = [
      {
        ...productRows[0],
        batchId: "b-ma-0",
        batchNo: "0",
        batchCount: 1,
        batchNumbers: ["0"],
        currentAvailable: 16,
        totalAdditions: 16,
        closingStockAtEnd: 16,
        closingAvailableAtEnd: 15,
        currentDisplay: 1,
        netChange: 16,
        expectedClosing: 16,
        sequence: "+15 +1",
        movementSummary: [
          { batchId: "b-ma-0", batchNo: "0", stockCategory: "Available", addQty: 15, subQty: 0 },
        ],
      },
      {
        ...productRows[0],
        batchId: "b-ma-b2",
        batchNo: "MA-338-B2",
        batchCount: 1,
        batchNumbers: ["MA-338-B2"],
        currentAvailable: 8,
        totalAdditions: 8,
        closingStockAtEnd: 8,
        closingAvailableAtEnd: 6,
        currentDisplay: 2,
        netChange: 8,
        expectedClosing: 8,
        sequence: "+6 +2",
        movementSummary: [
          { batchId: "b-ma-b2", batchNo: "MA-338-B2", stockCategory: "Available", addQty: 6, subQty: 0 },
        ],
      },
    ];

    mockGetDailyExportLedger.mockImplementation(async (params: { viewMode?: string }) => ({
      startDate: "2026-12-25",
      endDate: "2026-12-25",
      viewMode: params.viewMode || "product",
      isHistoricalEnd: false,
      items: params.viewMode === "product_batch" ? batchRows : productRows,
    }));

    mockGetDailyExportLedgerTransactions.mockResolvedValue([
      {
        id: "tx-ma-1",
        date: "2026-12-25",
        type: "Addition",
        qty: 6,
        description: "Opening stock",
        source: "opening_stock",
        batchId: "b-ma-b2",
        batchNo: "MA-338-B2",
        stockCategory: "Available",
      },
    ]);

    render(
      <MemoryRouter>
        <DailyExport />
      </MemoryRouter>,
    );

    // 1) Open View / Clean from Product view -> shows aggregated +24 and All Batches (2)
    await screen.findByText("All Batches (2)");
    fireEvent.click(screen.getAllByRole("button", { name: /View \/ Clean/i })[0]);
    const dialogProd = await screen.findByRole("dialog");
    expect(within(dialogProd).getByText(/Transaction Ledger: MA 338/i)).toBeInTheDocument();
    expect(within(dialogProd).getByText(/\+24/)).toBeInTheDocument();

    // 2) Switch to Product + Batch while modal is open -> closes stale Product modal cleanly
    const selectorGroup = screen.getByTestId("ledger-view-selector");
    const productBatchBtn = within(selectorGroup).getByRole("button", {
      name: /^Product \+ Batch$/i,
      hidden: true,
    });
    const productBtn = within(selectorGroup).getByRole("button", {
      name: /^Product$/i,
      hidden: true,
    });
    fireEvent.click(productBatchBtn);
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    // 3) Open View / Clean on Batch MA-338-B2 specifically -> matches +8 & Batch MA-338-B2, not Batch 0 or +24
    await screen.findByTestId("movement-details-toggle-MA 338--MA-338-B2");
    const viewButtons = screen.getAllByRole("button", { name: /View \/ Clean/i });
    expect(viewButtons).toHaveLength(2);
    fireEvent.click(viewButtons[1]);
    const dialogBatch = await screen.findByRole("dialog");
    expect(within(dialogBatch).getAllByText("Batch: MA-338-B2").length).toBeGreaterThanOrEqual(1);
    expect(within(dialogBatch).getByText("+8")).toBeInTheDocument();
    expect(within(dialogBatch).queryByText("+24")).not.toBeInTheDocument();

    // 4) Switch back to Product while modal is open -> closes stale batch-specific modal cleanly
    fireEvent.click(within(screen.getByTestId("ledger-view-selector")).getByRole("button", { name: /^Product$/i, hidden: true }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  }, 15000);

  it("handles cancellation-only negative Sales Return (-5), positive (+5), and zero (-) in Category Overview, Product/Batch views, and CSV", async () => {
    const emptyIdx = buildProductIndex([], [], [], [], []);

    // Even when closingStock and openingStock are 0 and no batches match, negative salesReturnQty counts as activity
    const zeroBalanceNegSnap = mapBackendLedgerToSnapshots(
      [
        {
          productId: "p-neg-only",
          productName: "CANCEL-ONLY-PROD",
          category: "ACRIKA",
          openingStock: 0,
          openingStockQty: 0,
          purchasedQty: 0,
          salesQty: 0,
          salesReturnQty: -5,
          cancelRestoredQty: 0,
          manualAddedQty: 0,
          manualDeductedQty: 0,
          otherAdjustmentAddQty: 0,
          otherAdjustmentSubQty: 0,
          totalAdditions: 0,
          totalSubtractions: 5,
          closingAvailableAtEnd: -5,
          closingHoldAtEnd: 0,
          currentDisplay: 0,
          currentDamage: 0,
          closingStockAtEnd: -5,
          currentAvailable: -5,
          historicalCategoriesAvailable: false,
        },
      ],
      emptyIdx,
    );
    expect(zeroBalanceNegSnap.products).toHaveLength(1);
    expect(zeroBalanceNegSnap.products[0].salesReturnQty).toBe(-5);
    expect(zeroBalanceNegSnap.totals.returns).toBe(-5);

    const batches: StockBatch[] = [
      {
        id: "b-neg-1",
        productName: "RET-NEG-PROD",
        category: "ACRIKA",
        batchNumber: "0",
        quantity: 20,
        availableQty: 20,
        displayQty: 0,
        damageQty: 0,
        holdQty: 0,
        soldQty: 0,
        isNil: false,
        status: "Active",
        description: "",
        date: "2026-12-25",
      },
      {
        id: "b-pos-1",
        productName: "RET-POS-PROD",
        category: "ACRIKA",
        batchNumber: "0",
        quantity: 10,
        availableQty: 15,
        displayQty: 0,
        damageQty: 0,
        holdQty: 0,
        soldQty: 0,
        isNil: false,
        status: "Active",
        description: "",
        date: "2026-12-25",
      },
      {
        id: "b-zero-1",
        productName: "RET-ZERO-PROD",
        category: "ACRIKA",
        batchNumber: "0",
        quantity: 10,
        availableQty: 10,
        displayQty: 0,
        damageQty: 0,
        holdQty: 0,
        soldQty: 0,
        isNil: false,
        status: "Active",
        description: "",
        date: "2026-12-25",
      },
    ];
    mockGetBatches.mockResolvedValue(batches);
    mockGetSales.mockResolvedValue([]);
    mockGetPurchases.mockResolvedValue([]);
    mockGetSalesReturns.mockResolvedValue([]);
    mockGetChallans.mockResolvedValue([]);

    const productViewItems: LedgerItem[] = [
      {
        productId: "p-neg",
        batchId: null,
        productName: "RET-NEG-PROD",
        batchNo: "0",
        batchCount: 1,
        batchNumbers: ["0"],
        category: "ACRIKA",
        isDeadStock: false,
        isNil: false,
        isCancelled: false,
        historicalCategoriesAvailable: false,
        currentAvailable: 20,
        openingStock: 25,
        totalAdditions: 0,
        totalSubtractions: 5,
        openingStockQty: 0,
        purchasedQty: 0,
        salesReturnQty: -5,
        cancelRestoredQty: 0,
        salesQty: 0,
        manualAddedQty: 0,
        manualDeductedQty: 0,
        otherAdjustmentAddQty: 0,
        otherAdjustmentSubQty: 0,
        closingStockAtEnd: 20,
        closingAvailableAtEnd: 20,
        closingHoldAtEnd: 0,
        currentDisplay: 0,
        currentDamage: 0,
        netChange: -5,
        expectedClosing: 20,
        isMismatch: false,
        discrepancy: 0,
        sequence: "-5",
        movementSummary: [
          { batchId: "b-neg-1", batchNo: "0", stockCategory: "Available", addQty: 0, subQty: 5 },
        ],
        details: "",
        transactions: [],
      },
      {
        productId: "p-pos",
        batchId: null,
        productName: "RET-POS-PROD",
        batchNo: "0",
        batchCount: 1,
        batchNumbers: ["0"],
        category: "ACRIKA",
        isDeadStock: false,
        isNil: false,
        isCancelled: false,
        historicalCategoriesAvailable: false,
        currentAvailable: 15,
        openingStock: 10,
        totalAdditions: 5,
        totalSubtractions: 0,
        openingStockQty: 0,
        purchasedQty: 0,
        salesReturnQty: 5,
        cancelRestoredQty: 0,
        salesQty: 0,
        manualAddedQty: 0,
        manualDeductedQty: 0,
        otherAdjustmentAddQty: 0,
        otherAdjustmentSubQty: 0,
        closingStockAtEnd: 15,
        closingAvailableAtEnd: 15,
        closingHoldAtEnd: 0,
        currentDisplay: 0,
        currentDamage: 0,
        netChange: 5,
        expectedClosing: 15,
        isMismatch: false,
        discrepancy: 0,
        sequence: "+5",
        movementSummary: [
          { batchId: "b-pos-1", batchNo: "0", stockCategory: "Available", addQty: 5, subQty: 0 },
        ],
        details: "",
        transactions: [],
      },
      {
        productId: "p-zero",
        batchId: null,
        productName: "RET-ZERO-PROD",
        batchNo: "0",
        batchCount: 1,
        batchNumbers: ["0"],
        category: "ACRIKA",
        isDeadStock: false,
        isNil: false,
        isCancelled: false,
        historicalCategoriesAvailable: false,
        currentAvailable: 10,
        openingStock: 10,
        totalAdditions: 0,
        totalSubtractions: 0,
        openingStockQty: 0,
        purchasedQty: 0,
        salesReturnQty: 0,
        cancelRestoredQty: 0,
        salesQty: 0,
        manualAddedQty: 0,
        manualDeductedQty: 0,
        otherAdjustmentAddQty: 0,
        otherAdjustmentSubQty: 0,
        closingStockAtEnd: 10,
        closingAvailableAtEnd: 10,
        closingHoldAtEnd: 0,
        currentDisplay: 0,
        currentDamage: 0,
        netChange: 0,
        expectedClosing: 10,
        isMismatch: false,
        discrepancy: 0,
        sequence: "-",
        movementSummary: [],
        details: "",
        transactions: [],
      },
    ];

    const batchViewItems: LedgerItem[] = productViewItems.map((it, idx) => ({
      ...it,
      batchId: batches[idx].id,
      batchNo: "0",
    }));

    mockGetDailyExportLedger.mockImplementation(async (params: { viewMode?: string }) => ({
      startDate: "2026-12-29",
      endDate: "2026-12-29",
      viewMode: params?.viewMode || "product",
      isHistoricalEnd: true,
      items: params?.viewMode === "product_batch" ? batchViewItems : productViewItems,
    }));

    // Verify Product Breakdown table renders +5, -5, and - cleanly
    render(
      <MemoryRouter>
        <DailyExport />
      </MemoryRouter>,
    );

    const viewProdBtn = await screen.findByRole("button", { name: /View Products \(3\)/i });
    fireEvent.click(viewProdBtn);

    const breakdownLabel = await screen.findByText("Product List Breakdown:");
    const breakdownContainer = breakdownLabel.closest("div")?.parentElement as HTMLElement;
    const negBreakRow = within(breakdownContainer).getByText("RET-NEG-PROD").closest("tr") as HTMLElement;
    const posBreakRow = within(breakdownContainer).getByText("RET-POS-PROD").closest("tr") as HTMLElement;
    const zeroBreakRow = within(breakdownContainer).getByText("RET-ZERO-PROD").closest("tr") as HTMLElement;

    expect(within(negBreakRow).getByText("-5")).toBeInTheDocument();
    expect(within(posBreakRow).getByText("+5")).toBeInTheDocument();
    expect(within(zeroBreakRow).queryByText("-5")).not.toBeInTheDocument();
    expect(within(zeroBreakRow).queryByText("+5")).not.toBeInTheDocument();

    // Product View & Product + Batch View both display -5 net movement & Outward -5 cleanly
    const prodNetCells = await screen.findAllByText("−5");
    expect(prodNetCells.length).toBeGreaterThanOrEqual(2);

    const selectorGroup = screen.getByTestId("ledger-view-selector");
    fireEvent.click(within(selectorGroup).getByRole("button", { name: /^Product \+ Batch$/i, hidden: true }));
    await waitFor(() => {
      expect(mockGetDailyExportLedger).toHaveBeenCalledWith(
        expect.objectContaining({ viewMode: "product_batch" }),
      );
    });
    expect(await screen.findByTestId("movement-details-toggle-RET-NEG-PROD--0")).toBeInTheDocument();
    expect(buildLedgerExportRows([batchViewItems[0]], "2026-12-29", "2026-12-29", "product_batch")[0]["Net Movement"]).toBe(-5);

    // Category CSV preserves negative salesReturnQty without hiding it
    const catCsv = buildCategorySummaryCsv(
      zeroBalanceNegSnap.products,
      zeroBalanceNegSnap.totals,
      { selectedCategory: "ACRIKA", categoryStartDate: "2026-12-29", categoryEndDate: "2026-12-29", generatedOnDate: "2026-12-29" },
    );
    expect(catCsv).toContain("Sales Returns: -5");
    expect(catCsv).toContain('"CANCEL-ONLY-PROD","ACRIKA","0","0","0","-5"');
  }, 15000);
});
