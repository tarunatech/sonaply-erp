import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import * as XLSX from "xlsx";
import StockList from "@/pages/StockList";
import {
  OPENING_STOCK_TEMPLATE_HEADERS,
  parseOpeningStockBuffer,
} from "@/lib/openingStockImport";
import {
  mapBackendLedgerToSnapshots,
  buildProductIndex,
  formatMovementTypeLabel,
} from "@/pages/DailyExport";
import type {
  OpeningStockPreviewResponse,
  OpeningStockImportResponse,
  PaginatedBatchesResponse,
  Sale,
  StockBatch,
} from "@/lib/store";

const mockToast = vi.fn();
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

const mockGetBatchesPaginated = vi.fn<() => Promise<PaginatedBatchesResponse>>();
const mockGetDistinctColumnValues = vi.fn<() => Promise<{ value: string; count: number }[]>>();
const mockGetBatches = vi.fn<() => Promise<StockBatch[]>>();
const mockGetSales = vi.fn<() => Promise<Sale[]>>();
const mockPreviewOpeningStockImport = vi.fn();
const mockImportOpeningStock = vi.fn();
const mockAddPurchase = vi.fn();

vi.mock("@/lib/store", async () => {
  const actual = await vi.importActual<typeof import("@/lib/store")>("@/lib/store");
  return {
    ...actual,
    getBatchesPaginated: () => mockGetBatchesPaginated(),
    getDistinctColumnValues: () => mockGetDistinctColumnValues(),
    getBatches: () => mockGetBatches(),
    getSales: () => mockGetSales(),
    addPurchase: (...args: unknown[]) => mockAddPurchase(...args),
    previewOpeningStockImport: (rows: unknown) =>
      mockPreviewOpeningStockImport(rows),
    importOpeningStock: (rows: unknown) => mockImportOpeningStock(rows),
  };
});

describe("Opening Stock Excel Import & Daily Export Reconciliation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetBatches.mockResolvedValue([]);
    mockGetSales.mockResolvedValue([]);
    mockGetDistinctColumnValues.mockResolvedValue([]);
    mockGetBatchesPaginated.mockResolvedValue({
      data: [],
      total: 0,
      page: 1,
      limit: 50,
      totalPages: 1,
      stats: { totalSales: 0, availableStock: 0, totalHold: 0, totalDisplay: 0, totalDamage: 0 },
    });
  });

  it("1-6: parses real .xlsx (including Excel date cells, numeric batch 0, / and , batch names, whitespace) and .csv with exact 11 headers", () => {
    expect(OPENING_STOCK_TEMPLATE_HEADERS).toEqual([
      "productName",
      "category",
      "batchNum",
      "supplier",
      "date",
      "availableQty",
      "damageQty",
      "displayQty",
      "description",
      "isNil",
      "isCancelled",
    ]);

    // Build real XLSX workbook with an actual JS Date cell (converted to Excel serial date) & batch 0 & slash batch
    const ws = XLSX.utils.aoa_to_sheet(
      [
        [...OPENING_STOCK_TEMPLATE_HEADERS],
        [
          "  ACR 101  ",
          "  ACRIKA ",
          0,
          " Sup A ",
          new Date(2026, 11, 10), // Dec 10, 2026 -> Excel date cell!
          50,
          2,
          3,
          " Initial ",
          "No",
          "No",
        ],
        [
          "ACR 101",
          "ACRIKA",
          "S-1/A,2", // must NEVER split on / or ,
          "Sup A",
          "10-12-2026",
          25,
          0,
          0,
          "Multi batch",
          "Yes",
          "No",
        ],
      ],
      { cellDates: true },
    );
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Opening Stock");
    const xlsxBuf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;

    const parsedXlsx = parseOpeningStockBuffer("opening.xlsx", xlsxBuf);
    expect(parsedXlsx.rows).toHaveLength(2);
    expect(parsedXlsx.rows[0].productName).toBe("ACR 101");
    expect(parsedXlsx.rows[0].category).toBe("ACRIKA");
    expect(parsedXlsx.rows[0].batchNum).toBe("0");
    expect(parsedXlsx.rows[0].date).toBe("2026-12-10");
    expect(parsedXlsx.rows[0].availableQty).toBe(50);
    expect(parsedXlsx.rows[0].damageQty).toBe(2);
    expect(parsedXlsx.rows[0].displayQty).toBe(3);

    expect(parsedXlsx.rows[1].batchNum).toBe("S-1/A,2");
    expect(parsedXlsx.rows[1].date).toBe("10-12-2026");

    // Verify CSV support
    const csvText = [
      OPENING_STOCK_TEMPLATE_HEADERS.join(","),
      `"E-405","ELITE LAM","0","Sup B","01-12-2026",120,1,4,"Opening csv",No,False`,
    ].join("\n");
    const csvBuf = new TextEncoder().encode(csvText);
    const parsedCsv = parseOpeningStockBuffer("opening.csv", csvBuf);
    expect(parsedCsv.rows).toHaveLength(1);
    expect(parsedCsv.rows[0].productName).toBe("E-405");
    expect(parsedCsv.rows[0].batchNum).toBe("0");
    expect(parsedCsv.rows[0].availableQty).toBe(120);

    // Unsupported format rejected
    expect(() => parseOpeningStockBuffer("bad.txt", csvBuf)).toThrow(/Unsupported file format/i);
  });

  it("StockList UI shows Download Excel Template, Import Opening Stock, Preview errors/conflicts gating, and confirms atomically without addPurchase", async () => {
    const blockedPreview: OpeningStockPreviewResponse = {
      canImport: false,
      totalRows: 2,
      validRowCount: 1,
      totalProducts: 1,
      totalBatches: 1,
      totals: { availableQty: 10, damageQty: 0, displayQty: 0, totalQty: 10 },
      totalsByCategory: [
        { category: "ACRIKA", products: 1, batches: 1, availableQty: 10, damageQty: 0, displayQty: 0, totalQty: 10 },
      ],
      rows: [
        {
          rowNumber: 2,
          productName: "ACR 101",
          category: "ACRIKA",
          batchNum: "0",
          supplier: "Sup",
          date: "2026-12-01",
          availableQty: 10,
          damageQty: 0,
          displayQty: 0,
          quantity: 10,
          description: "",
          isNil: false,
          isCancelled: false,
        },
      ],
      validationErrors: [
        { rowNumber: 3, productName: "BAD", batchNum: "1", message: "Negative quantity (-5) is not allowed" },
      ],
      conflicts: [
        { rowNumber: 2, productName: "ACR 101", batchNum: "0", message: "Existing batch record found" },
      ],
    };

    mockPreviewOpeningStockImport.mockResolvedValueOnce(blockedPreview);

    render(
      <MemoryRouter>
        <StockList />
      </MemoryRouter>,
    );

    expect(screen.getByRole("button", { name: /Download Excel Template/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Import Opening Stock/i })).toBeInTheDocument();

    const csvText = [
      OPENING_STOCK_TEMPLATE_HEADERS.join(","),
      "ACR 101,ACRIKA,0,Sup,01-12-2026,10,0,0,,No,No",
      "BAD,ACRIKA,1,Sup,01-12-2026,-5,0,0,,No,No",
    ].join("\n");
    const file = new File([csvText], "opening.csv", { type: "text/csv" });
    Object.defineProperty(file, "arrayBuffer", {
      value: async () => new TextEncoder().encode(csvText).buffer,
    });

    const inputEl = screen.getByTestId("opening-stock-file-input");
    fireEvent.change(inputEl, { target: { files: [file] } });

    await waitFor(() => {
      expect(screen.getByTestId("opening-stock-preview-summary")).toBeInTheDocument();
    });
    expect(screen.getByTestId("opening-stock-validation-errors")).toHaveTextContent(/Negative quantity/i);
    expect(screen.getByTestId("opening-stock-conflicts")).toHaveTextContent(/Existing batch record found/i);
    expect(screen.getByTestId("confirm-opening-stock-import-btn")).toBeDisabled();
    expect(mockAddPurchase).not.toHaveBeenCalled();

    // Now test valid preview -> Confirm failure does NOT show success summary -> retry succeeds!
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/i }));
    const validPreview: OpeningStockPreviewResponse = {
      ...blockedPreview,
      canImport: true,
      validRowCount: 1,
      validationErrors: [],
      conflicts: [],
    };
    mockPreviewOpeningStockImport.mockResolvedValueOnce(validPreview);
    const validCsv = [
      OPENING_STOCK_TEMPLATE_HEADERS.join(","),
      "ACR 999,ACRIKA,0,Sup,01-12-2026,10,2,3,Init,No,No",
    ].join("\n");
    const validFile = new File([validCsv], "valid.csv", { type: "text/csv" });
    Object.defineProperty(validFile, "arrayBuffer", {
      value: async () => new TextEncoder().encode(validCsv).buffer,
    });
    fireEvent.change(inputEl, { target: { files: [validFile] } });

    await waitFor(() => {
      expect(screen.getByTestId("confirm-opening-stock-import-btn")).not.toBeDisabled();
    });

    // Reject once -> must NOT show final summary
    mockImportOpeningStock.mockRejectedValueOnce(new Error("Simulated DB rollback"));
    fireEvent.click(screen.getByTestId("confirm-opening-stock-import-btn"));
    await waitFor(() => {
      expect(mockImportOpeningStock).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId("opening-stock-final-summary")).not.toBeInTheDocument();

    // Commit succeeds -> shows Final Import Summary
    const successRes: OpeningStockImportResponse = {
      success: true,
      importedCount: 1,
      totalProducts: 1,
      totalBatches: 1,
      totals: { availableQty: 10, damageQty: 2, displayQty: 3, totalQty: 15 },
      totalsByCategory: [
        { category: "ACRIKA", products: 1, batches: 1, availableQty: 10, damageQty: 2, displayQty: 3, totalQty: 15 },
      ],
      batches: [],
    };
    mockImportOpeningStock.mockResolvedValueOnce(successRes);
    fireEvent.click(screen.getByTestId("confirm-opening-stock-import-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("opening-stock-final-summary")).toBeInTheDocument();
    });
    expect(within(screen.getByTestId("opening-stock-final-summary")).getByText(/Total Opening Stock Imported:/i)).toBeInTheDocument();
    expect(mockAddPurchase).not.toHaveBeenCalled();
  });

  it("15 & 16: DailyExport Category Overview keeps openingStockQty out of Total Purchased and Movement Details labels opening_stock cleanly", () => {
    const snapshots = mapBackendLedgerToSnapshots(
      [
        {
          productId: "p-op",
          productName: "OPEN-PROD",
          category: "ACRIKA",
          openingStock: 0,
          openingStockQty: 100,
          purchasedQty: 20,
          salesReturnQty: 0,
          cancelRestoredQty: 0,
          manualAddedQty: 0,
          manualDeductedQty: 0,
          salesQty: 15,
          totalAdditions: 120,
          totalSubtractions: 15,
          closingStockAtEnd: 105,
          closingAvailableAtEnd: 100,
          closingHoldAtEnd: 0,
          currentDisplay: 3,
          currentDamage: 2,
          currentAvailable: 105,
          historicalCategoriesAvailable: true,
        },
      ],
      buildProductIndex([], [], [], []),
    );

    expect(snapshots.totals.openingStockImported).toBe(100);
    expect(snapshots.totals.purchased).toBe(20); // NEVER 120!
    expect(snapshots.totals.manualAdded).toBe(0);
    expect(snapshots.totals.manualDeducted).toBe(0);
    expect(snapshots.totals.sold).toBe(15);
    expect(snapshots.totals.totalStock).toBe(105);
    expect(formatMovementTypeLabel({ source: "opening_stock", type: "Addition" })).toBe("Opening Stock");
  });
});
