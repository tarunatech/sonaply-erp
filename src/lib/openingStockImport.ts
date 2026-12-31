import * as XLSX from "xlsx";
import type { OpeningStockImportRowInput } from "./store";
import { getLocalDateString } from "./store";

export const OPENING_STOCK_TEMPLATE_HEADERS = [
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
] as const;

export function downloadOpeningStockTemplate(dateStr?: string) {
  const today = dateStr || getLocalDateString();
  const [yyyy, mm, dd] = today.split("-");
  const formattedDmy = yyyy && mm && dd ? `${dd}-${mm}-${yyyy}` : today;

  const headers = [...OPENING_STOCK_TEMPLATE_HEADERS];
  const sampleRow = [
    "SUNPLY BOARD 8MM",
    "FINE TOUCH",
    "0",
    "ABC SUPPLIER",
    formattedDmy,
    100,
    0,
    0,
    "Opening stock balance",
    "No",
    "No",
  ];

  const worksheet = XLSX.utils.aoa_to_sheet([headers, sampleRow]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, "Opening Stock");
  XLSX.writeFile(workbook, `opening-stock-template-${today}.xlsx`);
}

function readCellDateAsYmd(cell: XLSX.CellObject | undefined): string {
  if (!cell || cell.v === undefined || cell.v === null) return "";
  if (cell.t === "d" && cell.v instanceof Date) {
    // Compensate for SheetJS sub-second rounding near midnight (e.g. 18:29:59.999Z)
    const d = new Date(cell.v.getTime() + 30000);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  }
  if (cell.t === "n" && typeof cell.v === "number" && cell.v >= 1 && cell.v < 2958466) {
    const excelEpochMs = Date.UTC(1899, 11, 30);
    const serialDays = Math.floor(cell.v + 0.001);
    const d = new Date(excelEpochMs + serialDays * 86400000);
    return d.toISOString().slice(0, 10);
  }
  return String(cell.v).trim();
}

function readCellRawValue(cell: XLSX.CellObject | undefined): string | boolean | number {
  if (!cell || cell.v === undefined || cell.v === null) return "";
  if (typeof cell.v === "boolean" || typeof cell.v === "number") return cell.v;
  if (cell.v instanceof Date) return readCellDateAsYmd(cell);
  return String(cell.v).trim();
}

export function parseOpeningStockBuffer(
  fileName: string,
  buffer: ArrayBuffer | Uint8Array,
): { rows: OpeningStockImportRowInput[] } {
  const lowerName = (fileName || "").toLowerCase().trim();
  if (
    !lowerName.endsWith(".xlsx") &&
    !lowerName.endsWith(".xls") &&
    !lowerName.endsWith(".csv")
  ) {
    throw new Error(
      `Unsupported file format "${fileName}". Please upload an .xlsx, .xls, or .csv file.`,
    );
  }

  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const workbook = XLSX.read(bytes, {
    type: "array",
    cellDates: true,
    cellNF: true,
  });

  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) {
    throw new Error("The uploaded file contains no worksheets.");
  }
  const sheet = workbook.Sheets[firstSheetName];
  if (!sheet || !sheet["!ref"]) {
    throw new Error("The uploaded sheet is empty.");
  }

  const range = XLSX.utils.decode_range(sheet["!ref"]);
  if (range.e.r < range.s.r + 1) {
    throw new Error("Template must include a header row and at least one data row.");
  }

  // Read header row
  const headerColMap = new Map<string, number>();
  for (let c = range.s.c; c <= range.e.c; c += 1) {
    const addr = XLSX.utils.encode_cell({ r: range.s.r, c });
    const headerText = String(readCellRawValue(sheet[addr])).trim();
    if (headerText) {
      headerColMap.set(headerText.toLowerCase(), c);
    }
  }

  const findCol = (names: string[]): number | undefined => {
    for (const name of names) {
      const idx = headerColMap.get(name.toLowerCase());
      if (idx !== undefined) return idx;
    }
    return undefined;
  };

  const cols = {
    productName: findCol(["productName", "product_name", "Product Name"]),
    category: findCol(["category", "Category"]),
    batchNum: findCol(["batchNum", "batch_number", "batchNumber", "Batch Number", "Batch No"]),
    supplier: findCol(["supplier", "Supplier", "Supplier Name"]),
    date: findCol(["date", "Date"]),
    availableQty: findCol(["availableQty", "available_qty", "Available Qty"]),
    damageQty: findCol(["damageQty", "damage_qty", "Damage Qty"]),
    displayQty: findCol(["displayQty", "display_qty", "Display Qty"]),
    description: findCol(["description", "Description"]),
    isNil: findCol(["isNil", "is_nil", "Is Nil"]),
    isCancelled: findCol(["isCancelled", "is_cancelled", "Is Cancelled"]),
  };

  const missingHeaders: string[] = [];
  if (cols.productName === undefined) missingHeaders.push("productName");
  if (cols.category === undefined) missingHeaders.push("category");
  if (cols.date === undefined) missingHeaders.push("date");
  if (cols.availableQty === undefined) missingHeaders.push("availableQty");
  if (missingHeaders.length > 0) {
    throw new Error(
      `Missing required column header(s): ${missingHeaders.join(", ")}. Please use the Download Excel Template format.`,
    );
  }

  const rows: OpeningStockImportRowInput[] = [];
  for (let r = range.s.r + 1; r <= range.e.r; r += 1) {
    const getCell = (colIdx: number | undefined) =>
      colIdx !== undefined
        ? sheet[XLSX.utils.encode_cell({ r, c: colIdx })]
        : undefined;

    let rowHasValue = false;
    for (let c = range.s.c; c <= range.e.c; c += 1) {
      const raw = readCellRawValue(sheet[XLSX.utils.encode_cell({ r, c })]);
      if (String(raw).trim() !== "") {
        rowHasValue = true;
        break;
      }
    }
    if (!rowHasValue) continue;

    const batchCellVal = readCellRawValue(getCell(cols.batchNum));
    // Preserve batch number 0 and never split batch numbers on /, ,, |, or ;
    const batchNum = String(batchCellVal).trim();

    rows.push({
      rowNumber: r + 1,
      productName: String(readCellRawValue(getCell(cols.productName))).trim(),
      category: String(readCellRawValue(getCell(cols.category))).trim(),
      batchNum: batchNum === "" ? "0" : batchNum,
      supplier: String(readCellRawValue(getCell(cols.supplier))).trim(),
      date: readCellDateAsYmd(getCell(cols.date)),
      availableQty: readCellRawValue(getCell(cols.availableQty)),
      damageQty: readCellRawValue(getCell(cols.damageQty)),
      displayQty: readCellRawValue(getCell(cols.displayQty)),
      description: String(readCellRawValue(getCell(cols.description))).trim(),
      isNil: readCellRawValue(getCell(cols.isNil)),
      isCancelled: readCellRawValue(getCell(cols.isCancelled)),
    });
  }

  if (rows.length === 0) {
    throw new Error("The uploaded file contains no non-empty data rows.");
  }

  return { rows };
}

export async function parseOpeningStockFile(
  file: File,
): Promise<{ rows: OpeningStockImportRowInput[] }> {
  const buffer = await file.arrayBuffer();
  return parseOpeningStockBuffer(file.name, buffer);
}
