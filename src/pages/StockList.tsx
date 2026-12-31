import { useState, useMemo, useEffect, useCallback, useRef } from "react";
import { flushSync } from "react-dom";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  getBatches,
  getBatchesPaginated,
  getDistinctColumnValues,
  exportCSV,
  deleteBatch,
  updateBatch,
  addBatch,
  getSales,
  previewOpeningStockImport,
  importOpeningStock,
  Sale,
  StockBatch,
  StockStats,
  OpeningStockImportRowInput,
  OpeningStockImportIssue,
  OpeningStockPreviewResponse,
  OpeningStockImportResponse,
  CATEGORIES,
  getLocalDateString,
  formatLocalDate,
} from "@/lib/store";
import {
  downloadOpeningStockTemplate,
  parseOpeningStockFile,
} from "@/lib/openingStockImport";
import { format } from "date-fns";

import { printElement } from "@/lib/print";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
} from "@/components/ui/popover";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import {
  Search,
  Download,
  Printer,
  Plus,
  ClipboardList,
  Pencil,
  Trash2,
  Upload,
  Loader2,
  ChevronLeft,
  ChevronRight,
  Filter,
  X,
  Check,
  RotateCcw,
  Calendar,
  Info,
  Clock,
  AlertTriangle,
  CheckCircle2,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";

// --- Column Filter Helper Components ---

function TextColumnFilter({
  title,
  columnName,
  value,
  onChange,
  placeholder = "Search...",
}: {
  title: string;
  columnName?: "product_name" | "batch_number" | "description";
  value: string;
  onChange: (val: string) => void;
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState(value || "");
  const [suggestions, setSuggestions] = useState<{ value: string; count: number }[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (open) {
      setSearchQuery(value || "");
      if (columnName) {
        setLoading(true);
        getDistinctColumnValues(columnName, "")
          .then((list) => setSuggestions(list))
          .catch(() => setSuggestions([]))
          .finally(() => setLoading(false));
      }
    }
  }, [open, value, columnName]);

  // Debounce search in suggestions
  useEffect(() => {
    if (!open || !columnName) return;
    const timer = setTimeout(() => {
      getDistinctColumnValues(columnName, searchQuery)
        .then((list) => setSuggestions(list))
        .catch(() => {});
    }, 250);
    return () => clearTimeout(timer);
  }, [searchQuery, open, columnName]);

  const handleApply = (valToApply?: string) => {
    const finalVal = valToApply !== undefined ? valToApply : searchQuery.trim();
    onChange(finalVal);
    setOpen(false);
  };

  const handleClear = () => {
    setSearchQuery("");
    onChange("");
    setOpen(false);
  };

  const isActive = Boolean(value && value.trim());

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={`inline-flex items-center justify-center h-6 w-6 rounded p-0 transition-colors cursor-pointer ${
            isActive
              ? "bg-blue-600 text-white hover:bg-blue-700 shadow-2xs"
              : "text-slate-400 hover:text-slate-700 hover:bg-slate-200/80"
          }`}
          title={`Filter ${title}`}
        >
          <Filter className={`h-3.5 w-3.5 ${isActive ? "fill-current" : ""}`} />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-72 p-3 z-50 bg-white" align="start">
        <div className="space-y-3">
          <div className="flex items-center justify-between border-b pb-2">
            <span className="text-xs font-bold text-slate-900">Filter by {title}</span>
            {isActive && (
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-1.5 text-[11px] text-red-600 hover:bg-red-50 hover:text-red-700"
                onClick={handleClear}
              >
                Clear
              </Button>
            )}
          </div>

          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleApply();
                }
              }}
              placeholder={placeholder}
              className="h-8 pl-8 pr-8 text-xs"
              autoFocus
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {columnName && (
            <div className="space-y-1">
              <div className="text-[11px] font-semibold text-slate-500">
                {loading ? "Loading options..." : "Select or search:"}
              </div>
              <div className="max-h-36 overflow-y-auto space-y-0.5 pr-1 border rounded p-1 bg-slate-50/50">
                {suggestions.length === 0 ? (
                  <div className="text-[11px] text-muted-foreground py-2 text-center">
                    {loading ? "Loading..." : "No matching items"}
                  </div>
                ) : (
                  suggestions.map((item) => {
                    const isSelected = value.toLowerCase() === item.value.toLowerCase();
                    return (
                      <button
                        key={item.value}
                        type="button"
                        onClick={() => handleApply(item.value)}
                        className={`w-full text-left px-2 py-1 rounded text-xs flex items-center justify-between transition-colors cursor-pointer ${
                          isSelected
                            ? "bg-blue-100 text-blue-900 font-semibold"
                            : "hover:bg-slate-200/70 text-slate-700"
                        }`}
                      >
                        <span className="truncate pr-1">{item.value}</span>
                        <span className="text-[10px] text-slate-400 shrink-0">({item.count})</span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button size="sm" className="h-7 text-xs bg-blue-600 hover:bg-blue-700" onClick={() => handleApply()}>
              Apply
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function CategoryColumnFilter({
  categories,
  value,
  onChange,
}: {
  categories: string[];
  value: string;
  onChange: (val: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  const filteredCategories = useMemo(() => {
    const q = searchQuery.toLowerCase().trim();
    if (!q) return categories;
    return categories.filter((c) => c.toLowerCase().includes(q));
  }, [categories, searchQuery]);

  const handleSelect = (cat: string) => {
    onChange(cat === value ? "" : cat);
    setOpen(false);
  };

  const handleClear = () => {
    onChange("");
    setOpen(false);
  };

  const isActive = Boolean(value && value !== "all" && value.trim());

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={`inline-flex items-center justify-center h-6 w-6 rounded p-0 transition-colors cursor-pointer ${
            isActive
              ? "bg-blue-600 text-white hover:bg-blue-700 shadow-2xs"
              : "text-slate-400 hover:text-slate-700 hover:bg-slate-200/80"
          }`}
          title="Filter Category"
        >
          <Filter className={`h-3.5 w-3.5 ${isActive ? "fill-current" : ""}`} />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-64 p-3 z-50 bg-white" align="start">
        <div className="space-y-3">
          <div className="flex items-center justify-between border-b pb-2">
            <span className="text-xs font-bold text-slate-900">Filter Category</span>
            {isActive && (
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-1.5 text-[11px] text-red-600 hover:bg-red-50 hover:text-red-700"
                onClick={handleClear}
              >
                Clear
              </Button>
            )}
          </div>

          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
            <Input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search category..."
              className="h-8 pl-8 pr-8 text-xs"
              autoFocus
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div className="max-h-44 overflow-y-auto space-y-0.5 border rounded p-1 bg-slate-50/50">
            <button
              type="button"
              onClick={handleClear}
              className={`w-full text-left px-2 py-1.5 rounded text-xs flex items-center justify-between transition-colors cursor-pointer ${
                !isActive
                  ? "bg-blue-100 text-blue-900 font-semibold"
                  : "hover:bg-slate-200/70 text-slate-700"
              }`}
            >
              <span>All Categories</span>
              {!isActive && <Check className="h-3.5 w-3.5 text-blue-700" />}
            </button>
            {filteredCategories.map((c) => {
              const isSelected = value.toLowerCase() === c.toLowerCase();
              return (
                <button
                  key={c}
                  type="button"
                  onClick={() => handleSelect(c)}
                  className={`w-full text-left px-2 py-1.5 rounded text-xs flex items-center justify-between transition-colors cursor-pointer ${
                    isSelected
                      ? "bg-blue-100 text-blue-900 font-semibold"
                      : "hover:bg-slate-200/70 text-slate-700"
                  }`}
                >
                  <span className="truncate">{c}</span>
                  {isSelected && <Check className="h-3.5 w-3.5 text-blue-700" />}
                </button>
              );
            })}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function NumericColumnFilter({
  title,
  filterType,
  minValue,
  maxValue,
  onChange,
}: {
  title: string;
  filterType: string;
  minValue: string;
  maxValue: string;
  onChange: (type: string, min: string, max: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [type, setType] = useState(filterType || "all");
  const [min, setMin] = useState(minValue || "");
  const [max, setMax] = useState(maxValue || "");

  useEffect(() => {
    if (open) {
      setType(filterType || "all");
      setMin(minValue || "");
      setMax(maxValue || "");
    }
  }, [open, filterType, minValue, maxValue]);

  const handleApply = (newType = type, newMin = min, newMax = max) => {
    onChange(newType, newMin, newMax);
    setOpen(false);
  };

  const handleClear = () => {
    setType("all");
    setMin("");
    setMax("");
    onChange("all", "", "");
    setOpen(false);
  };

  const isActive = (filterType && filterType !== "all") || Boolean(minValue || maxValue);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={`inline-flex items-center justify-center h-6 w-6 rounded p-0 transition-colors cursor-pointer ${
            isActive
              ? "bg-blue-600 text-white hover:bg-blue-700 shadow-2xs"
              : "text-slate-400 hover:text-slate-700 hover:bg-slate-200/80"
          }`}
          title={`Filter ${title}`}
        >
          <Filter className={`h-3.5 w-3.5 ${isActive ? "fill-current" : ""}`} />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-64 p-3 z-50 bg-white" align="end">
        <div className="space-y-3">
          <div className="flex items-center justify-between border-b pb-2">
            <span className="text-xs font-bold text-slate-900">Filter {title}</span>
            {isActive && (
              <Button
                variant="ghost"
                size="sm"
                className="h-6 px-1.5 text-[11px] text-red-600 hover:bg-red-50 hover:text-red-700"
                onClick={handleClear}
              >
                Clear
              </Button>
            )}
          </div>

          {/* Quick Presets */}
          <div className="grid grid-cols-4 gap-1">
            <Button
              type="button"
              variant={type === "all" ? "default" : "outline"}
              size="sm"
              className={`h-7 px-1 text-xs ${type === "all" ? "bg-slate-800 text-white" : ""}`}
              onClick={() => {
                setType("all");
                setMin("");
                setMax("");
                handleApply("all", "", "");
              }}
            >
              All
            </Button>
            <Button
              type="button"
              variant={type === ">0" ? "default" : "outline"}
              size="sm"
              className={`h-7 px-1 text-xs font-semibold ${type === ">0" ? "bg-emerald-600 hover:bg-emerald-700 text-white" : "text-emerald-700"}`}
              onClick={() => {
                setType(">0");
                setMin("");
                setMax("");
                handleApply(">0", "", "");
              }}
            >
              &gt; 0
            </Button>
            <Button
              type="button"
              variant={type === "=0" ? "default" : "outline"}
              size="sm"
              className={`h-7 px-1 text-xs font-semibold ${type === "=0" ? "bg-slate-700 hover:bg-slate-800 text-white" : "text-slate-700"}`}
              onClick={() => {
                setType("=0");
                setMin("");
                setMax("");
                handleApply("=0", "", "");
              }}
            >
              = 0
            </Button>
            <Button
              type="button"
              variant={type === "<0" ? "default" : "outline"}
              size="sm"
              className={`h-7 px-1 text-xs font-semibold ${type === "<0" ? "bg-red-600 hover:bg-red-700 text-white" : "text-red-600 border-red-200 hover:bg-red-50 hover:text-red-700"}`}
              onClick={() => {
                setType("<0");
                setMin("");
                setMax("");
                handleApply("<0", "", "");
              }}
              title="Less than 0 (Negative stock)"
            >
              &lt; 0
            </Button>
          </div>

          {/* Custom Range */}
          <div className="space-y-1.5 pt-1 border-t">
            <div className="text-[11px] font-semibold text-slate-600">Custom Value / Range:</div>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <Label className="text-[10px] text-slate-500">Min Qty</Label>
                <Input
                  type="number"
                  placeholder="Min"
                  value={min}
                  onChange={(e) => {
                    setMin(e.target.value);
                    setType("custom");
                  }}
                  className="h-7 text-xs"
                />
              </div>
              <div>
                <Label className="text-[10px] text-slate-500">Max Qty</Label>
                <Input
                  type="number"
                  placeholder="Max"
                  value={max}
                  onChange={(e) => {
                    setMax(e.target.value);
                    setType("custom");
                  }}
                  className="h-7 text-xs"
                />
              </div>
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button
              size="sm"
              className="h-7 text-xs bg-blue-600 hover:bg-blue-700"
              onClick={() => handleApply(type === "all" && (min || max) ? "custom" : type, min, max)}
            >
              Apply
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

interface StockColumnFilters {
  product: string;
  category: string;
  batch: string;
  soldType: string;
  minSold: string;
  maxSold: string;
  availableType: string;
  minAvailable: string;
  maxAvailable: string;
  stockMaintainType: string;
  minStockMaintain: string;
  maxStockMaintain: string;
  holdType: string;
  minHold: string;
  maxHold: string;
  displayType: string;
  minDisplay: string;
  maxDisplay: string;
  damageType: string;
  minDamage: string;
  maxDamage: string;
  description: string;
  updatedDate: string;
}

const initialFilters: StockColumnFilters = {
  product: "",
  category: "",
  batch: "",
  soldType: "all",
  minSold: "",
  maxSold: "",
  availableType: "all",
  minAvailable: "",
  maxAvailable: "",
  stockMaintainType: "all",
  minStockMaintain: "",
  maxStockMaintain: "",
  holdType: "all",
  minHold: "",
  maxHold: "",
  displayType: "all",
  minDisplay: "",
  maxDisplay: "",
  damageType: "all",
  minDamage: "",
  maxDamage: "",
  description: "",
  updatedDate: "",
};

export default function StockList() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [selectedCategory, setSelectedCategory] = useState<string>("all");
  const [selectedStatus, setSelectedStatus] = useState<string>("active");
  const [columnFilters, setColumnFilters] = useState<StockColumnFilters>(initialFilters);
  const [page, setPage] = useState<number>(1);
  const limit = 50;
  const [batches, setBatches] = useState<StockBatch[]>([]);
  const [total, setTotal] = useState<number>(0);
  const [totalPages, setTotalPages] = useState<number>(1);
  const [stats, setStats] = useState<StockStats>({
    totalSales: 0,
    availableStock: 0,
    totalHold: 0,
    totalDisplay: 0,
    totalDamage: 0,
  });
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [allCategories, setAllCategories] = useState<string[]>([]);
  const [pendingOrders, setPendingOrders] = useState<Sale[]>([]);
  const [editingBatch, setEditingBatch] = useState<StockBatch | null>(null);
  const [isAdminUnlocked, setIsAdminUnlocked] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [importProgress, setImportProgress] = useState("");
  const [isOpeningImportModalOpen, setIsOpeningImportModalOpen] = useState(false);
  const [openingStockPendingRows, setOpeningStockPendingRows] = useState<
    OpeningStockImportRowInput[]
  >([]);
  const [openingStockPreview, setOpeningStockPreview] =
    useState<OpeningStockPreviewResponse | null>(null);
  const [openingStockResult, setOpeningStockResult] =
    useState<OpeningStockImportResponse | null>(null);
  const [openingStockSubmitError, setOpeningStockSubmitError] = useState<{
    message: string;
    validationErrors: OpeningStockImportIssue[];
    conflicts: OpeningStockImportIssue[];
  } | null>(null);
  const [isConfirmingOpeningImport, setIsConfirmingOpeningImport] = useState(false);

  // Sold Date & Duration Filter State
  const [isPeriodFilterActive, setIsPeriodFilterActive] = useState<boolean>(false);
  const [soldStartDate, setSoldStartDate] = useState<string>(() => getLocalDateString());
  const [soldEndDate, setSoldEndDate] = useState<string>(() => getLocalDateString());
  const [soldDurationPreset, setSoldDurationPreset] = useState<string>("today");
  const [soldDurationDays, setSoldDurationDays] = useState<number>(1);
  const [isPeriodFilterOpen, setIsPeriodFilterOpen] = useState<boolean>(false);
  const [viewingPeriodSalesBatch, setViewingPeriodSalesBatch] = useState<StockBatch | null>(null);

  const applyPreset = (preset: string) => {
    setSoldDurationPreset(preset);
    const today = new Date();
    const startStr = getLocalDateString(today);

    if (preset === "today") {
      setSoldStartDate(startStr);
      setSoldEndDate(startStr);
      setSoldDurationDays(1);
    } else if (preset === "yesterday") {
      const yesterday = new Date(today);
      yesterday.setDate(yesterday.getDate() - 1);
      const yestStr = getLocalDateString(yesterday);
      setSoldStartDate(yestStr);
      setSoldEndDate(yestStr);
      setSoldDurationDays(1);
    } else if (preset === "thisMonth") {
      const firstDay = new Date(today.getFullYear(), today.getMonth(), 1);
      const lastDay = new Date(today.getFullYear(), today.getMonth() + 1, 0);
      setSoldStartDate(getLocalDateString(firstDay));
      setSoldEndDate(getLocalDateString(lastDay));
      const diffTime = Math.abs(lastDay.getTime() - firstDay.getTime());
      setSoldDurationDays(Math.ceil(diffTime / (1000 * 60 * 60 * 24)) + 1);
    }
  };

  const handleStartDateChange = (newStart: string) => {
    setSoldStartDate(newStart);
    setSoldDurationPreset("custom");
    if (newStart && soldDurationDays > 0) {
      const s = new Date(newStart);
      s.setDate(s.getDate() + (soldDurationDays <= 1 ? 0 : soldDurationDays));
      setSoldEndDate(getLocalDateString(s));
    }
  };

  const handleDurationDaysChange = (days: number) => {
    const validDays = Math.max(0, days);
    setSoldDurationDays(validDays);
    setSoldDurationPreset("custom");
    if (soldStartDate) {
      const s = new Date(soldStartDate);
      s.setDate(s.getDate() + (validDays <= 1 ? 0 : validDays));
      setSoldEndDate(getLocalDateString(s));
    }
  };

  const handleEndDateChange = (newEnd: string) => {
    setSoldEndDate(newEnd);
    setSoldDurationPreset("custom");
    if (soldStartDate && newEnd) {
      const s = new Date(soldStartDate);
      const e = new Date(newEnd);
      const diffTime = e.getTime() - s.getTime();
      const diffDays = Math.max(0, Math.ceil(diffTime / (1000 * 60 * 60 * 24)));
      setSoldDurationDays(diffDays === 0 ? 1 : diffDays);
    }
  };

  const handleApplySoldPeriod = () => {
    if (!soldStartDate) {
      toast({ title: "Start Date required", description: "Please select a start date", variant: "destructive" });
      return;
    }
    const finalEnd = soldEndDate || soldStartDate;
    if (finalEnd < soldStartDate) {
      toast({ title: "Invalid range", description: "End date cannot be before start date", variant: "destructive" });
      return;
    }
    setIsPeriodFilterActive(true);
    setIsPeriodFilterOpen(false);
    setPage(1);
    toast({
      title: "Sold Items Filter Applied",
      description: `Showing products sold between ${formatLocalDate(soldStartDate)} and ${formatLocalDate(finalEnd)}`,
    });
  };

  const handleClearSoldPeriod = () => {
    setIsPeriodFilterActive(false);
    setSoldDurationPreset("today");
    setIsPeriodFilterOpen(false);
    setPage(1);
    toast({
      title: "Filter Cleared",
      description: "Showing full stock list",
    });
  };

  useEffect(() => {
    if (!editingBatch) {
      setIsAdminUnlocked(false);
    }
  }, [editingBatch]);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const { toast } = useToast();

  const setColumnFilter = useCallback((key: keyof StockColumnFilters, value: any) => {
    setColumnFilters((prev) => ({ ...prev, [key]: value }));
    setPage(1);
  }, []);

  const setNumericColumnFilter = useCallback((prefix: string, type: string, min: string, max: string) => {
    setColumnFilters((prev) => ({
      ...prev,
      [`${prefix}Type`]: type,
      [`min${prefix.charAt(0).toUpperCase() + prefix.slice(1)}`]: min,
      [`max${prefix.charAt(0).toUpperCase() + prefix.slice(1)}`]: max,
    }));
    setPage(1);
  }, []);

  const clearAllFilters = useCallback(() => {
    setSearch("");
    setDebouncedSearch("");
    setSelectedCategory("all");
    setSelectedStatus("all");
    setColumnFilters(initialFilters);
    setIsPeriodFilterActive(false);
    setPage(1);
  }, []);

  // Debounce search string by 300ms
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search);
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);

  const refreshCategories = useCallback(async () => {
    try {
      const distinctCats = await getDistinctColumnValues("category");
      const list = new Set<string>();
      distinctCats.forEach((c) => {
        if (c.value) list.add(c.value);
      });
      CATEGORIES.forEach((c) => list.add(c));
      setAllCategories(Array.from(list).sort());
    } catch (err) {
      console.error("Failed to load categories:", err);
    }
  }, []);

  useEffect(() => {
    refreshCategories();
  }, [refreshCategories]);

  const refreshData = useCallback(async () => {
    setIsLoading(true);
    try {
      const [res, s] = await Promise.all([
        getBatchesPaginated({
          page,
          limit,
          search: debouncedSearch,
          category: columnFilters.category || (selectedCategory !== "all" ? selectedCategory : undefined),
          stockStatus: selectedStatus !== "all" ? selectedStatus : undefined,
          product: columnFilters.product,
          batch: columnFilters.batch,
          soldType: columnFilters.soldType !== "all" ? columnFilters.soldType : undefined,
          minSold: columnFilters.minSold,
          maxSold: columnFilters.maxSold,
          availableType: columnFilters.availableType !== "all" ? columnFilters.availableType : undefined,
          minAvailable: columnFilters.minAvailable,
          maxAvailable: columnFilters.maxAvailable,
          stockMaintainType: columnFilters.stockMaintainType !== "all" ? columnFilters.stockMaintainType : undefined,
          minStockMaintain: columnFilters.minStockMaintain,
          maxStockMaintain: columnFilters.maxStockMaintain,
          holdType: columnFilters.holdType !== "all" ? columnFilters.holdType : undefined,
          minHold: columnFilters.minHold,
          maxHold: columnFilters.maxHold,
          displayType: columnFilters.displayType !== "all" ? columnFilters.displayType : undefined,
          minDisplay: columnFilters.minDisplay,
          maxDisplay: columnFilters.maxDisplay,
          damageType: columnFilters.damageType !== "all" ? columnFilters.damageType : undefined,
          minDamage: columnFilters.minDamage,
          maxDamage: columnFilters.maxDamage,
          description: columnFilters.description,
          updatedDate: columnFilters.updatedDate,
          soldStartDate: isPeriodFilterActive ? soldStartDate : undefined,
          soldEndDate: isPeriodFilterActive ? soldEndDate : undefined,
        }),
        getSales({ pendingOnly: true }),
      ]);
      setBatches(res.data);
      setTotal(res.total);
      setTotalPages(res.totalPages || Math.ceil(res.total / limit) || 1);
      if (res.stats) {
        setStats(res.stats);
      }
      setPendingOrders(
        s.filter(
          (sale) =>
            sale.status !== "Delivered" &&
            sale.status !== "Cancelled" &&
            sale.pendingQty > 0,
        ),
      );
    } catch (err) {
      console.error("Failed to fetch stock batches:", err);
    } finally {
      setIsLoading(false);
    }
  }, [page, limit, debouncedSearch, selectedCategory, selectedStatus, columnFilters, isPeriodFilterActive, soldStartDate, soldEndDate]);

  useEffect(() => {
    refreshData();
  }, [refreshData]);

  useEffect(() => {
    const handleStockUpdate = () => {
      refreshData();
      refreshCategories();
    };
    window.addEventListener("erp-stock-updated", handleStockUpdate);
    return () =>
      window.removeEventListener("erp-stock-updated", handleStockUpdate);
  }, [refreshData, refreshCategories]);

  const handleDelete = async (id: string) => {
    const password = prompt("Please enter admin password to delete:");
    if (password !== "admin") {
      if (password !== null)
        toast({ title: "Incorrect password", variant: "destructive" });
      return;
    }
    if (confirm("Are you sure you want to delete this stock batch?")) {
      await deleteBatch(id);
      refreshData();
      toast({ title: "Batch deleted" });
    }
  };

  const handleEditSave = async () => {
    if (editingBatch) {
      try {
        const finalBatch = {
          ...editingBatch,
          batchNumber: editingBatch.batchNumber?.trim() || "0",
          status: editingBatch.status || "Active",
        };
        const originalBatch = batches.find((b) => b.id === finalBatch.id);
        if (originalBatch) {
          const oldAvailable = Number(originalBatch.availableQty || 0);
          const oldDisplay = Number(originalBatch.displayQty || 0);
          const oldDamage = Number(originalBatch.damageQty || 0);

          const newAvailable = Number(finalBatch.availableQty || 0);
          const newDisplay = Number(finalBatch.displayQty || 0);
          const newDamage = Number(finalBatch.damageQty || 0);

          const diff =
            newAvailable +
            newDisplay +
            newDamage -
            (oldAvailable + oldDisplay + oldDamage);

          finalBatch.quantity = (originalBatch.quantity || 0) + diff;
        }
        await updateBatch(finalBatch.id, finalBatch);
        await refreshData();
        window.dispatchEvent(new Event("erp-stock-updated"));
        toast({
          title: "Batch updated",
          description: "Stock batch details saved successfully.",
        });
        setEditingBatch(null);
      } catch (err: any) {
        console.error("Failed to update batch:", err);
        toast({
          title: "Update failed",
          description: err.message || "Could not save changes.",
          variant: "destructive",
        });
      }
    }
  };

  const downloadExcelTemplate = () => {
    downloadOpeningStockTemplate();
    toast({
      title: "Excel Template Downloaded",
      description: "Generated 11-column Opening Stock Excel template (.xlsx).",
    });
  };

  const resetOpeningImportDialog = () => {
    setIsOpeningImportModalOpen(false);
    setOpeningStockPendingRows([]);
    setOpeningStockPreview(null);
    setOpeningStockResult(null);
    setOpeningStockSubmitError(null);
    setIsConfirmingOpeningImport(false);
  };

  const handleImportFile = async (file: File) => {
    flushSync(() => {
      setIsImporting(true);
      setImportProgress("Reading Excel/CSV file...");
    });
    try {
      const { rows } = await parseOpeningStockFile(file);
      flushSync(() =>
        setImportProgress(`Validating ${rows.length} row(s) & checking conflicts...`),
      );
      const preview = await previewOpeningStockImport(rows);
      setOpeningStockPendingRows(rows);
      setOpeningStockPreview(preview);
      setOpeningStockResult(null);
      setOpeningStockSubmitError(null);
      setIsOpeningImportModalOpen(true);
    } catch (err: any) {
      toast({
        title: "Failed to read Opening Stock file",
        description: err?.message || "An error occurred while parsing the file.",
        variant: "destructive",
      });
    } finally {
      setIsImporting(false);
      setImportProgress("");
    }
  };

  const handleConfirmOpeningStockImport = async () => {
    if (!openingStockPendingRows.length || !openingStockPreview?.canImport) {
      return;
    }
    setIsConfirmingOpeningImport(true);
    setOpeningStockSubmitError(null);
    try {
      const result = await importOpeningStock(openingStockPendingRows);
      setOpeningStockResult(result);
      refreshData();
      window.dispatchEvent(new CustomEvent("erp-stock-updated"));
      toast({
        title: "Opening Stock Import Complete",
        description: `Imported ${result.totalProducts} product(s), ${result.totalBatches} batch(es), Total Qty ${result.totals.totalQty}.`,
      });
    } catch (err: any) {
      const validationErrors = Array.isArray(err?.validationErrors)
        ? err.validationErrors
        : [];
      const conflicts = Array.isArray(err?.conflicts) ? err.conflicts : [];
      setOpeningStockSubmitError({
        message: err?.message || "Opening stock import failed. No changes were saved.",
        validationErrors,
        conflicts,
      });
      toast({
        title: "Opening Stock Import Rejected",
        description:
          err?.message || "Transaction rolled back cleanly; no database changes applied.",
        variant: "destructive",
      });
    } finally {
      setIsConfirmingOpeningImport(false);
    }
  };

  const formatUpdatedDate = (value: string) => {
    if (!value) return "-";
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return value;
    return parsed.toLocaleDateString("en-GB", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    });
  };

  const activeFilterPills = useMemo(() => {
    const pills: { key: string; label: string; onRemove: () => void }[] = [];
    if (columnFilters.product) {
      pills.push({
        key: "product",
        label: `Product: "${columnFilters.product}"`,
        onRemove: () => setColumnFilter("product", ""),
      });
    }
    const activeCategory =
      columnFilters.category && columnFilters.category !== "all"
        ? columnFilters.category
        : selectedCategory !== "all"
          ? selectedCategory
          : "";
    if (activeCategory) {
      pills.push({
        key: "category",
        label: `Category: ${activeCategory}`,
        onRemove: () => {
          setColumnFilter("category", "");
          setSelectedCategory("all");
        },
      });
    }
    if (columnFilters.batch) {
      pills.push({
        key: "batch",
        label: `Batch: "${columnFilters.batch}"`,
        onRemove: () => setColumnFilter("batch", ""),
      });
    }
    if (columnFilters.soldType === ">0") {
      pills.push({ key: "sold", label: "Sold: > 0", onRemove: () => setNumericColumnFilter("sold", "all", "", "") });
    } else if (columnFilters.soldType === "=0") {
      pills.push({ key: "sold", label: "Sold: = 0", onRemove: () => setNumericColumnFilter("sold", "all", "", "") });
    } else if (columnFilters.soldType === "<0") {
      pills.push({ key: "sold", label: "Sold: < 0", onRemove: () => setNumericColumnFilter("sold", "all", "", "") });
    } else if (columnFilters.minSold || columnFilters.maxSold) {
      pills.push({
        key: "sold",
        label: `Sold: ${columnFilters.minSold || "0"} - ${columnFilters.maxSold || "∞"}`,
        onRemove: () => setNumericColumnFilter("sold", "all", "", ""),
      });
    }
    if (columnFilters.availableType === ">0") {
      pills.push({ key: "available", label: "Available: > 0", onRemove: () => setNumericColumnFilter("available", "all", "", "") });
    } else if (columnFilters.availableType === "=0") {
      pills.push({ key: "available", label: "Available: = 0", onRemove: () => setNumericColumnFilter("available", "all", "", "") });
    } else if (columnFilters.availableType === "<0") {
      pills.push({ key: "available", label: "Available: < 0 (Negative)", onRemove: () => setNumericColumnFilter("available", "all", "", "") });
    } else if (columnFilters.minAvailable || columnFilters.maxAvailable) {
      pills.push({
        key: "available",
        label: `Available: ${columnFilters.minAvailable || "0"} - ${columnFilters.maxAvailable || "∞"}`,
        onRemove: () => setNumericColumnFilter("available", "all", "", ""),
      });
    }
    if (columnFilters.stockMaintainType === ">0") {
      pills.push({ key: "stockMaintain", label: "Stock Maintain: > 0", onRemove: () => setNumericColumnFilter("stockMaintain", "all", "", "") });
    } else if (columnFilters.stockMaintainType === "=0") {
      pills.push({ key: "stockMaintain", label: "Stock Maintain: = 0", onRemove: () => setNumericColumnFilter("stockMaintain", "all", "", "") });
    } else if (columnFilters.stockMaintainType === "<0") {
      pills.push({ key: "stockMaintain", label: "Stock Maintain: < 0", onRemove: () => setNumericColumnFilter("stockMaintain", "all", "", "") });
    } else if (columnFilters.minStockMaintain || columnFilters.maxStockMaintain) {
      pills.push({
        key: "stockMaintain",
        label: `Stock Maintain: ${columnFilters.minStockMaintain || "0"} - ${columnFilters.maxStockMaintain || "∞"}`,
        onRemove: () => setNumericColumnFilter("stockMaintain", "all", "", ""),
      });
    }
    if (columnFilters.holdType === ">0") {
      pills.push({ key: "hold", label: "Hold: > 0", onRemove: () => setNumericColumnFilter("hold", "all", "", "") });
    } else if (columnFilters.holdType === "=0") {
      pills.push({ key: "hold", label: "Hold: = 0", onRemove: () => setNumericColumnFilter("hold", "all", "", "") });
    } else if (columnFilters.holdType === "<0") {
      pills.push({ key: "hold", label: "Hold: < 0", onRemove: () => setNumericColumnFilter("hold", "all", "", "") });
    } else if (columnFilters.minHold || columnFilters.maxHold) {
      pills.push({
        key: "hold",
        label: `Hold: ${columnFilters.minHold || "0"} - ${columnFilters.maxHold || "∞"}`,
        onRemove: () => setNumericColumnFilter("hold", "all", "", ""),
      });
    }
    if (columnFilters.displayType === ">0") {
      pills.push({ key: "display", label: "Display: > 0", onRemove: () => setNumericColumnFilter("display", "all", "", "") });
    } else if (columnFilters.displayType === "=0") {
      pills.push({ key: "display", label: "Display: = 0", onRemove: () => setNumericColumnFilter("display", "all", "", "") });
    } else if (columnFilters.displayType === "<0") {
      pills.push({ key: "display", label: "Display: < 0", onRemove: () => setNumericColumnFilter("display", "all", "", "") });
    } else if (columnFilters.minDisplay || columnFilters.maxDisplay) {
      pills.push({
        key: "display",
        label: `Display: ${columnFilters.minDisplay || "0"} - ${columnFilters.maxDisplay || "∞"}`,
        onRemove: () => setNumericColumnFilter("display", "all", "", ""),
      });
    }
    if (columnFilters.damageType === ">0") {
      pills.push({ key: "damage", label: "Damaged: > 0", onRemove: () => setNumericColumnFilter("damage", "all", "", "") });
    } else if (columnFilters.damageType === "=0") {
      pills.push({ key: "damage", label: "Damaged: = 0", onRemove: () => setNumericColumnFilter("damage", "all", "", "") });
    } else if (columnFilters.damageType === "<0") {
      pills.push({ key: "damage", label: "Damaged: < 0", onRemove: () => setNumericColumnFilter("damage", "all", "", "") });
    } else if (columnFilters.minDamage || columnFilters.maxDamage) {
      pills.push({
        key: "damage",
        label: `Damaged: ${columnFilters.minDamage || "0"} - ${columnFilters.maxDamage || "∞"}`,
        onRemove: () => setNumericColumnFilter("damage", "all", "", ""),
      });
    }
    if (columnFilters.description) {
      pills.push({
        key: "description",
        label: `Description: "${columnFilters.description}"`,
        onRemove: () => setColumnFilter("description", ""),
      });
    }
    if (columnFilters.updatedDate) {
      pills.push({
        key: "updatedDate",
        label: `Updated: "${columnFilters.updatedDate}"`,
        onRemove: () => setColumnFilter("updatedDate", ""),
      });
    }
    if (selectedStatus && selectedStatus !== "all") {
      const statusLabels: Record<string, string> = {
        active: "Active Only",
        inactive: "Inactive Only",
        not_in_next_folder: "Not in Next Folder",
        dead_stock: "Dead Stock",
        nil: "Nil Stock",
        regular: "Regular Stock Only",
      };
      pills.push({
        key: "status",
        label: `Status: ${statusLabels[selectedStatus] || selectedStatus}`,
        onRemove: () => setSelectedStatus("all"),
      });
    }
    if (isPeriodFilterActive) {
      pills.push({
        key: "soldPeriod",
        label: `Sold Period: ${formatLocalDate(soldStartDate)} to ${formatLocalDate(soldEndDate)} (${soldDurationDays > 1 ? `${soldDurationDays} days` : "1 day"})`,
        onRemove: handleClearSoldPeriod,
      });
    }
    return pills;
  }, [columnFilters, selectedStatus, setColumnFilter, setNumericColumnFilter, isPeriodFilterActive, soldStartDate, soldEndDate, soldDurationDays, handleClearSoldPeriod]);

  return (
    <div className="relative space-y-4">
      {/* Full-page loading overlay shown during CSV import */}
      {isImporting && (
        <div className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-background/80 backdrop-blur-sm">
          <Loader2 className="h-12 w-12 animate-spin text-primary mb-4" />
          <p className="text-lg font-semibold text-foreground">{importProgress || "Importing..."}</p>
          <p className="text-sm text-muted-foreground mt-1">Please wait, do not close this page</p>
        </div>
      )}
      <div className="flex flex-wrap gap-3 items-center justify-between">
        <h1 className="text-2xl font-bold">Stock List</h1>
        <div className="flex gap-2">
          <Dialog>
            <DialogTrigger asChild>
              <Button variant="secondary" size="sm">
                <ClipboardList className="mr-1 h-4 w-4" /> Pending Items
              </Button>
            </DialogTrigger>
            <DialogContent className="max-w-3xl max-h-[80vh] overflow-y-auto">
              <DialogHeader>
                <DialogTitle>Pending Orders</DialogTitle>
              </DialogHeader>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Order #</TableHead>
                    <TableHead>Client</TableHead>
                    <TableHead>Product</TableHead>
                    <TableHead className="text-right">Total Qty</TableHead>
                    <TableHead className="text-right text-orange-600">
                      Pending
                    </TableHead>
                    <TableHead>Date</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {pendingOrders.length === 0 ? (
                    <TableRow>
                      <TableCell
                        colSpan={6}
                        className="text-center py-4 text-muted-foreground"
                      >
                        No pending items.
                      </TableCell>
                    </TableRow>
                  ) : (
                    pendingOrders.map((o) => (
                      <TableRow key={o.id}>
                        <TableCell className="text-xs">
                          {o.orderNo}
                        </TableCell>
                        <TableCell>{o.customer}</TableCell>
                        <TableCell className="font-medium">
                          {o.product}
                        </TableCell>
                        <TableCell className="text-right">
                          {o.orderedQty}
                        </TableCell>
                        <TableCell className="text-right font-bold text-orange-600">
                          {o.pendingQty || 0}
                        </TableCell>
                        <TableCell className="text-xs">
                          {formatLocalDate(o.orderDate)}
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </DialogContent>
          </Dialog>
          <Button onClick={() => navigate("/stock-entry")} size="sm">
            <Plus className="mr-1 h-4 w-4" /> Add Items
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={async () => {
              try {
                let csvContent = "";
                const activeCategory =
                  columnFilters.category && columnFilters.category !== "all"
                    ? columnFilters.category
                    : selectedCategory && selectedCategory !== "all"
                      ? selectedCategory
                      : undefined;

                const fullBatchesList = await getBatches({
                  ...(isPeriodFilterActive ? { soldStartDate, soldEndDate } : {}),
                  ...(activeCategory ? { category: activeCategory } : {}),
                });

                const batchesToExport = activeCategory
                  ? fullBatchesList.filter(
                      (b) =>
                        (b.category || "").toLowerCase().trim() ===
                        activeCategory.toLowerCase().trim()
                    )
                  : fullBatchesList;

                if (batchesToExport.length === 0) {
                  toast({
                    title: "No data to export",
                    description: activeCategory
                      ? `No items found for category "${activeCategory}".`
                      : "No items found to export.",
                    variant: "destructive",
                  });
                  return;
                }

                const brands: Record<string, Record<string, any[]>> = {};
                batchesToExport.forEach((b) => {
                  const brand =
                    b.supplier && b.supplier.trim()
                      ? b.supplier.trim()
                      : b.category && b.category.trim()
                        ? b.category.trim()
                        : "General";

                  // Extract prefix (e.g. "CH" from "CH 416", "HG" from "HG 401 (3502)") for grouping
                  const match = b.productName.trim().match(/^([a-zA-Z]+)/);
                  const prefix = match ? match[1].toUpperCase() : "Other";

                  if (!brands[brand]) brands[brand] = {};
                  if (!brands[brand][prefix]) brands[brand][prefix] = [];
                  brands[brand][prefix].push(b);
                });

                for (const [brand, prefixes] of Object.entries(brands)) {
                  csvContent += isPeriodFilterActive
                    ? `Brand: ${brand},,,,,,,,,\n`
                    : `Brand: ${brand},,,,,,,,\n`;
                  csvContent += isPeriodFilterActive
                    ? `Product Name,Date,Sold (${soldStartDate} to ${soldEndDate}),Quantity,Available,Stock Maintain,Hold,Display,Damaged,Description\n`
                    : `Product Name,Date,Quantity,Available,Stock Maintain,Hold,Display,Damaged,Description\n`;

                  const sortedPrefixes = Object.keys(prefixes).sort();
                  for (const prefix of sortedPrefixes) {
                    const items = prefixes[prefix];

                    items
                      .sort((a, b) =>
                        a.productName.localeCompare(b.productName, undefined, {
                          numeric: true,
                          sensitivity: "base",
                        })
                      )
                      .forEach((item) => {
                        const cleanProductName = (item.productName || "").replace(/"/g, '""');
                        const cleanDesc = (item.description || "").replace(/"/g, '""');
                        // Data row
                        csvContent += isPeriodFilterActive
                          ? `"${cleanProductName}","${item.date || ""}","${item.periodSoldQty ?? 0}","${item.quantity || 0}","${item.availableQty || 0}","${item.stockMaintain || 0}","${item.holdQty || 0}","${item.displayQty || 0}","${item.damageQty || 0}","${cleanDesc}"\n`
                          : `"${cleanProductName}","${item.date || ""}","${item.quantity || 0}","${item.availableQty || 0}","${item.stockMaintain || 0}","${item.holdQty || 0}","${item.displayQty || 0}","${item.damageQty || 0}","${cleanDesc}"\n`;
                      });
                    // Empty row between groups
                    csvContent += isPeriodFilterActive
                      ? `,,,,,,,,,\n`
                      : `,,,,,,,,\n`;
                  }
                  csvContent += `\n`;
                }

                const blob = new Blob([csvContent], {
                  type: "text/csv;charset=utf-8;",
                });
                const a = document.createElement("a");
                a.href = URL.createObjectURL(blob);
                const catSuffix = activeCategory
                  ? `-${activeCategory.replace(/[^a-zA-Z0-9_-]/g, "_")}`
                  : "";
                a.download = isPeriodFilterActive
                  ? `sold-stock-patrak${catSuffix}-${soldStartDate}-to-${soldEndDate}.csv`
                  : `stock-patrak${catSuffix}-${new Date().toISOString().slice(0, 10)}.csv`;
                a.click();
              } catch (exportErr: any) {
                toast({
                  title: "Export failed",
                  description: exportErr?.message || "Failed to export CSV.",
                  variant: "destructive",
                });
              }
            }}
          >
            <Download className="mr-1 h-4 w-4" />
            {isPeriodFilterActive ? "Export Sold Items (CSV)" : "Export Patrak (CSV)"}
          </Button>
          <Button variant="outline" size="sm" onClick={downloadExcelTemplate} disabled={isImporting}>
            <Download className="mr-1 h-4 w-4" />
            Download Excel Template
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => fileInputRef.current?.click()}
            disabled={isImporting}
          >
            {isImporting ? (
              <>
                <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                {importProgress || "Importing..."}
              </>
            ) : (
              <>
                <Upload className="mr-1 h-4 w-4" />
                Import Opening Stock
              </>
            )}
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".xlsx,.xls,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel,text/csv"
            data-testid="opening-stock-file-input"
            className="hidden"
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) await handleImportFile(file);
            }}
          />
          <Button
            variant="outline"
            size="sm"
            onClick={() => printElement("stock-table")}
          >
            <Printer className="mr-1 h-4 w-4" />
            Print
          </Button>
        </div>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-4">
        <Card className={`${isPeriodFilterActive ? "bg-blue-500/10 border-blue-500/30 ring-1 ring-blue-500/30" : "bg-primary/5 border-primary/20"}`}>
          <CardContent className="pt-6">
            <div className="flex items-center justify-between">
              <div className="text-sm font-medium text-muted-foreground">
                {isPeriodFilterActive ? "Sold Items (Period)" : "Total Sales (Items)"}
              </div>
              {isPeriodFilterActive && (
                <Badge variant="outline" className="text-[10px] bg-blue-100/90 text-blue-900 border-blue-300">
                  {soldDurationDays > 1 ? `${soldDurationDays} days` : "1 day"}
                </Badge>
              )}
            </div>
            <div className={`text-2xl font-bold ${isPeriodFilterActive ? "text-blue-700 dark:text-blue-400" : "text-primary"}`}>
              {stats.totalSales.toLocaleString()}
            </div>
            {isPeriodFilterActive && (
              <div className="text-[11px] text-muted-foreground mt-1 truncate">
                {formatLocalDate(soldStartDate)} to {formatLocalDate(soldEndDate)}
              </div>
            )}
          </CardContent>
        </Card>
        <Card className="bg-emerald-500/10 border-emerald-500/20">
          <CardContent className="pt-6">
            <div className="text-sm font-medium text-muted-foreground">
              {isPeriodFilterActive ? "Available Stock (Sold Items)" : "Available Stock"}
            </div>
            <div className="text-2xl font-bold text-emerald-600 dark:text-emerald-400">
              {stats.availableStock.toLocaleString()}
            </div>
          </CardContent>
        </Card>
        <Card className="bg-amber-500/10 border-amber-500/20">
          <CardContent className="pt-6">
            <div className="text-sm font-medium text-muted-foreground">
              Total Hold Qty
            </div>
            <div className="text-2xl font-bold text-amber-600 dark:text-amber-400">
              {(stats.totalHold || 0).toLocaleString()}
            </div>
          </CardContent>
        </Card>
        <Card className="bg-purple-500/10 border-purple-500/20">
          <CardContent className="pt-6">
            <div className="text-sm font-medium text-muted-foreground">
              Total Display Qty
            </div>
            <div className="text-2xl font-bold text-purple-600 dark:text-purple-400">
              {stats.totalDisplay.toLocaleString()}
            </div>
          </CardContent>
        </Card>
        <Card className="bg-rose-500/10 border-rose-500/20">
          <CardContent className="pt-6">
            <div className="text-sm font-medium text-muted-foreground">
              Total Damage Qty
            </div>
            <div className="text-2xl font-bold text-rose-600 dark:text-rose-400">
              {stats.totalDamage.toLocaleString()}
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="space-y-2">
        <div className="flex flex-wrap gap-3 items-center">
          <div className="relative flex-1 min-w-[200px]">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input
              className="pl-9 h-9"
              placeholder="Global Search (product, category, batch, supplier)..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div className="w-full sm:w-[200px]">
            <Select
              value={columnFilters.category || selectedCategory}
              onValueChange={(val) => {
                setSelectedCategory(val);
                setColumnFilter("category", val === "all" ? "" : val);
              }}
            >
              <SelectTrigger className="h-9">
                <SelectValue placeholder="All Categories" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Categories</SelectItem>
                {allCategories.map((c) => (
                  <SelectItem key={c} value={c}>
                    {c}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="w-full sm:w-[190px]">
            <Select
              value={selectedStatus}
              onValueChange={(val) => {
                setSelectedStatus(val);
                setPage(1);
              }}
            >
              <SelectTrigger className="h-9">
                <SelectValue placeholder="All Status" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Stock Status</SelectItem>
                <SelectItem value="active">Active Products</SelectItem>
                <SelectItem value="inactive">Inactive Products</SelectItem>
                <SelectItem value="not_in_next_folder">
                  <div className="flex items-center gap-2">
                    <span className="inline-block w-2.5 h-2.5 rounded-full bg-blue-500"></span>
                    <span>Not in next folder</span>
                  </div>
                </SelectItem>
                <SelectItem value="dead_stock">
                  <div className="flex items-center gap-2">
                    <span className="inline-block w-2.5 h-2.5 rounded-full bg-red-500"></span>
                    <span>Dead Stock</span>
                  </div>
                </SelectItem>
                <SelectItem value="nil">
                  <div className="flex items-center gap-2">
                    <span className="inline-block w-2.5 h-2.5 rounded-full bg-slate-500"></span>
                    <span>Nil Stock</span>
                  </div>
                </SelectItem>
                <SelectItem value="regular">Regular Stock Only</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {/* Sold Date & Duration Filter Popover */}
          <Popover open={isPeriodFilterOpen} onOpenChange={setIsPeriodFilterOpen}>
            <PopoverTrigger asChild>
              <Button
                variant={isPeriodFilterActive ? "default" : "outline"}
                size="sm"
                className={`h-9 text-xs font-semibold gap-2 transition-all ${
                  isPeriodFilterActive
                    ? "bg-blue-600 hover:bg-blue-700 text-white shadow-2xs ring-2 ring-blue-300"
                    : "border-blue-200 text-blue-800 hover:bg-blue-50/70"
                }`}
              >
                <Calendar className="h-4 w-4 shrink-0" />
                <span>
                  {isPeriodFilterActive
                    ? `Sold: ${formatLocalDate(soldStartDate)} - ${formatLocalDate(soldEndDate)} (${soldDurationDays > 1 ? `${soldDurationDays}d` : "1d"})`
                    : "Filter Sold by Date & Duration"}
                </span>
                {isPeriodFilterActive && (
                  <span
                    onClick={(e) => {
                      e.stopPropagation();
                      handleClearSoldPeriod();
                    }}
                    className="ml-1 rounded-full p-0.5 hover:bg-blue-800/80 text-white/90"
                    title="Clear sold period"
                  >
                    <X className="h-3 w-3" />
                  </span>
                )}
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-84 sm:w-[460px] p-4 z-50 bg-white shadow-xl border border-slate-200" align="start">
              <div className="space-y-3.5">
                <div className="flex items-center justify-between border-b pb-2">
                  <div className="flex items-center gap-1.5">
                    <Calendar className="h-4 w-4 text-blue-600" />
                    <span className="text-xs font-bold text-slate-900">Filter Sold Products by Date</span>
                  </div>
                  {isPeriodFilterActive && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-6 px-1.5 text-[11px] text-red-600 hover:bg-red-50 hover:text-red-700"
                      onClick={handleClearSoldPeriod}
                    >
                      Clear
                    </Button>
                  )}
                </div>

                {/* Quick Presets */}
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold text-slate-600 flex items-center justify-between">
                    <span>Quick Date Presets:</span>
                    <span className="text-[10px] text-slate-400">Duration auto-applied</span>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <Button
                      type="button"
                      variant={soldDurationPreset === "today" ? "default" : "outline"}
                      size="sm"
                      className={`h-8 text-xs px-2 font-medium transition-colors ${
                        soldDurationPreset === "today"
                          ? "bg-blue-600 text-white hover:bg-blue-700"
                          : "hover:bg-slate-100 text-slate-700"
                      }`}
                      onClick={() => applyPreset("today")}
                    >
                      Today
                    </Button>
                    <Button
                      type="button"
                      variant={soldDurationPreset === "yesterday" ? "default" : "outline"}
                      size="sm"
                      className={`h-8 text-xs px-2 font-medium transition-colors ${
                        soldDurationPreset === "yesterday"
                          ? "bg-blue-600 text-white hover:bg-blue-700"
                          : "hover:bg-slate-100 text-slate-700"
                      }`}
                      onClick={() => applyPreset("yesterday")}
                    >
                      Yesterday
                    </Button>
                    <Button
                      type="button"
                      variant={soldDurationPreset === "thisMonth" ? "default" : "outline"}
                      size="sm"
                      className={`h-8 text-xs px-2 font-medium transition-colors ${
                        soldDurationPreset === "thisMonth"
                          ? "bg-blue-600 text-white hover:bg-blue-700"
                          : "hover:bg-slate-100 text-slate-700"
                      }`}
                      onClick={() => applyPreset("thisMonth")}
                    >
                      This Month
                    </Button>
                  </div>
                </div>

                {/* Custom Date & Duration Controls */}
                <div className="space-y-2 pt-2 border-t">
                  <div className="text-[11px] font-semibold text-slate-700">Custom Date & Duration:</div>
                  <div className="grid grid-cols-1 sm:grid-cols-[1fr_80px_1fr] gap-2.5 items-end">
                    <div>
                      <Label className="text-[10px] text-slate-500 font-medium">From Date</Label>
                      <Input
                        type="date"
                        value={soldStartDate}
                        onChange={(e) => handleStartDateChange(e.target.value)}
                        className="h-8 text-xs mt-0.5 px-2 [&::-webkit-calendar-picker-indicator]:cursor-pointer [&::-webkit-calendar-picker-indicator]:opacity-80 hover:[&::-webkit-calendar-picker-indicator]:opacity-100"
                      />
                    </div>
                    <div>
                      <Label className="text-[10px] text-slate-500 font-medium">Duration (Days)</Label>
                      <div className="flex items-center gap-1 mt-0.5">
                        <Input
                          type="number"
                          min="0"
                          value={soldDurationDays}
                          onChange={(e) => handleDurationDaysChange(parseInt(e.target.value, 10) || 0)}
                          className="h-8 text-xs text-center font-bold text-blue-700 px-1"
                        />
                      </div>
                    </div>
                    <div>
                      <Label className="text-[10px] text-slate-500 font-medium">To Date</Label>
                      <Input
                        type="date"
                        value={soldEndDate}
                        onChange={(e) => handleEndDateChange(e.target.value)}
                        className="h-8 text-xs mt-0.5 px-2 [&::-webkit-calendar-picker-indicator]:cursor-pointer [&::-webkit-calendar-picker-indicator]:opacity-80 hover:[&::-webkit-calendar-picker-indicator]:opacity-100"
                      />
                    </div>
                  </div>
                </div>

                <div className="flex items-center justify-between pt-2 border-t">
                  <span className="text-[11px] text-slate-500 font-medium">
                    {soldStartDate && soldEndDate ? (
                      <>
                        Range: <strong className="text-slate-800">{formatLocalDate(soldStartDate)}</strong> to{" "}
                        <strong className="text-slate-800">{formatLocalDate(soldEndDate)}</strong>
                      </>
                    ) : (
                      "Select a date range"
                    )}
                  </span>
                  <div className="flex gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 text-xs"
                      onClick={() => setIsPeriodFilterOpen(false)}
                    >
                      Cancel
                    </Button>
                    <Button
                      size="sm"
                      className="h-7 text-xs bg-blue-600 hover:bg-blue-700 text-white font-semibold"
                      onClick={handleApplySoldPeriod}
                    >
                      Apply Filter
                    </Button>
                  </div>
                </div>
              </div>
            </PopoverContent>
          </Popover>

          {activeFilterPills.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={clearAllFilters}
              className="h-9 text-xs text-red-600 hover:text-red-700 hover:bg-red-50 gap-1.5"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Clear All ({activeFilterPills.length})
            </Button>
          )}
        </div>

        {/* Active Filter Pills Bar */}
        {activeFilterPills.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 pt-1">
            <span className="text-xs font-semibold text-slate-500 mr-1">Active Filters:</span>
            {activeFilterPills.map((pill) => (
              <Badge
                key={pill.key}
                variant="secondary"
                className="pl-2 pr-1 py-0.5 text-xs bg-blue-50 text-blue-900 border border-blue-200 flex items-center gap-1 hover:bg-blue-100 transition-colors"
              >
                <span>{pill.label}</span>
                <button
                  type="button"
                  onClick={pill.onRemove}
                  className="rounded-full p-0.5 hover:bg-blue-200/80 text-blue-700 hover:text-blue-950 transition-colors"
                  title="Remove filter"
                >
                  <X className="h-3 w-3" />
                </button>
              </Badge>
            ))}

            {/* When category is selected, show total sold, available, hold, display, damage in this row */}
            {Boolean(
              (columnFilters.category && columnFilters.category !== "all") ||
              (selectedCategory && selectedCategory !== "all")
            ) && (
              <div className="flex flex-wrap items-center gap-1.5 ml-1 sm:ml-2 pl-2 sm:border-l border-slate-300">
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold bg-blue-50 text-blue-800 border border-blue-200 shadow-2xs">
                  <span className="text-blue-600 font-medium">Total Sold:</span>
                  <span className="font-bold">{stats.totalSales.toLocaleString()}</span>
                </span>
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200 shadow-2xs">
                  <span className="text-emerald-600 font-medium">Total Available:</span>
                  <span className="font-bold">{stats.availableStock.toLocaleString()}</span>
                </span>
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold bg-amber-50 text-amber-800 border border-amber-200 shadow-2xs">
                  <span className="text-amber-600 font-medium">Total Hold:</span>
                  <span className="font-bold">{(stats.totalHold || 0).toLocaleString()}</span>
                </span>
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold bg-purple-50 text-purple-800 border border-purple-200 shadow-2xs">
                  <span className="text-purple-600 font-medium">Display:</span>
                  <span className="font-bold">{stats.totalDisplay.toLocaleString()}</span>
                </span>
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-semibold bg-rose-50 text-rose-800 border border-rose-200 shadow-2xs">
                  <span className="text-rose-600 font-medium">Damage:</span>
                  <span className="font-bold">{stats.totalDamage.toLocaleString()}</span>
                </span>
              </div>
            )}
          </div>
        )}

        {/* Active Period Filter Highlight Banner */}
        {isPeriodFilterActive && (
          <div className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 bg-blue-50/90 border border-blue-200 rounded-md text-blue-950 shadow-2xs">
            <div className="flex items-center gap-2.5">
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-blue-600 text-white shadow-2xs">
                <Calendar className="h-3.5 w-3.5" />
              </span>
              <div className="text-xs">
                <span className="font-bold text-blue-900">Period Sold Stock Filter Active:</span>{" "}
                <span>
                  Showing only products sold between{" "}
                  <strong className="text-blue-900 underline">{formatLocalDate(soldStartDate)}</strong> and{" "}
                  <strong className="text-blue-900 underline">{formatLocalDate(soldEndDate)}</strong>{" "}
                  ({soldDurationDays > 1 ? `${soldDurationDays} days` : "1 day"})
                </span>
                <span className="ml-2 inline-flex items-center gap-1 font-bold text-blue-800 bg-blue-100 px-2 py-0.5 rounded-full text-[11px]">
                  {stats.totalSales.toLocaleString()} units sold ({total} products)
                </span>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="ghost"
                size="sm"
                className="h-7 text-xs text-blue-700 hover:text-blue-900 hover:bg-blue-100/70"
                onClick={() => setIsPeriodFilterOpen(true)}
              >
                Change Date / Duration
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs border-blue-300 text-red-600 hover:bg-red-50 hover:text-red-700 hover:border-red-200"
                onClick={handleClearSoldPeriod}
              >
                Clear Filter
              </Button>
            </div>
          </div>
        )}
      </div>

      <Card>
        <CardContent className="p-0" id="stock-table">
          <Table className="border-collapse border-2 border-slate-300" wrapperClassName="max-h-[calc(100vh-250px)]">
            <TableHeader className="sticky top-0 bg-slate-100 z-10 shadow-2xs border-b-2 border-slate-300">
              <TableRow>
                <TableHead className="border-2 border-slate-300 px-3 py-2.5 font-bold text-slate-800">
                  <div className="flex items-center justify-between gap-1.5 min-w-[120px]">
                    <span>Product</span>
                    <TextColumnFilter
                      title="Product"
                      columnName="product_name"
                      value={columnFilters.product}
                      onChange={(val) => setColumnFilter("product", val)}
                      placeholder="Search product..."
                    />
                  </div>
                </TableHead>
                <TableHead className="border-2 border-slate-300 px-3 py-2.5 font-bold text-slate-800">
                  <div className="flex items-center justify-between gap-1.5 min-w-[110px]">
                    <span>Category</span>
                    <CategoryColumnFilter
                      categories={allCategories}
                      value={columnFilters.category || (selectedCategory !== "all" ? selectedCategory : "")}
                      onChange={(val) => {
                        setColumnFilter("category", val);
                        if (val) setSelectedCategory(val);
                        else setSelectedCategory("all");
                      }}
                    />
                  </div>
                </TableHead>
                <TableHead className="border-2 border-slate-300 px-3 py-2.5 font-bold text-slate-800">
                  <div className="flex items-center justify-between gap-1.5 min-w-[90px]">
                    <span>Batch</span>
                    <TextColumnFilter
                      title="Batch"
                      columnName="batch_number"
                      value={columnFilters.batch}
                      onChange={(val) => setColumnFilter("batch", val)}
                      placeholder="Search batch..."
                    />
                  </div>
                </TableHead>
                <TableHead className={`border-2 border-slate-300 px-3 py-2.5 font-bold text-right ${isPeriodFilterActive ? "bg-blue-100/90 text-blue-950 shadow-2xs" : "text-slate-800"}`}>
                  <div className="flex items-center justify-end gap-1.5">
                    <NumericColumnFilter
                      title={isPeriodFilterActive ? "Period Sold" : "Sold"}
                      filterType={columnFilters.soldType}
                      minValue={columnFilters.minSold}
                      maxValue={columnFilters.maxSold}
                      onChange={(type, min, max) => setNumericColumnFilter("sold", type, min, max)}
                    />
                    <div className="flex flex-col items-end leading-tight">
                      <span>{isPeriodFilterActive ? "Period Sold" : "Sold"}</span>
                      {isPeriodFilterActive && (
                        <span className="text-[10px] font-semibold text-blue-700 whitespace-nowrap">
                          ({soldDurationDays > 1 ? `${soldDurationDays}d` : "1d"})
                        </span>
                      )}
                    </div>
                  </div>
                </TableHead>
                <TableHead className="border-2 border-slate-300 px-3 py-2.5 font-bold text-slate-800 text-right">
                  <div className="flex items-center justify-end gap-1.5">
                    <NumericColumnFilter
                      title="Available"
                      filterType={columnFilters.availableType}
                      minValue={columnFilters.minAvailable}
                      maxValue={columnFilters.maxAvailable}
                      onChange={(type, min, max) => setNumericColumnFilter("available", type, min, max)}
                    />
                    <span>Available</span>
                  </div>
                </TableHead>
                <TableHead className="border-2 border-slate-300 px-3 py-2.5 font-bold text-indigo-800 text-right">
                  <div className="flex items-center justify-end gap-1.5">
                    <NumericColumnFilter
                      title="Stock Maintain"
                      filterType={columnFilters.stockMaintainType}
                      minValue={columnFilters.minStockMaintain}
                      maxValue={columnFilters.maxStockMaintain}
                      onChange={(type, min, max) => setNumericColumnFilter("stockMaintain", type, min, max)}
                    />
                    <span className="whitespace-nowrap">Stock Maintain</span>
                  </div>
                </TableHead>
                <TableHead className="border-2 border-slate-300 px-3 py-2.5 font-bold text-amber-700 text-right">
                  <div className="flex items-center justify-end gap-1.5">
                    <NumericColumnFilter
                      title="Hold"
                      filterType={columnFilters.holdType}
                      minValue={columnFilters.minHold}
                      maxValue={columnFilters.maxHold}
                      onChange={(type, min, max) => setNumericColumnFilter("hold", type, min, max)}
                    />
                    <span>Hold</span>
                  </div>
                </TableHead>
                <TableHead className="border-2 border-slate-300 px-3 py-2.5 font-bold text-slate-800 text-right">
                  <div className="flex items-center justify-end gap-1.5">
                    <NumericColumnFilter
                      title="Display"
                      filterType={columnFilters.displayType}
                      minValue={columnFilters.minDisplay}
                      maxValue={columnFilters.maxDisplay}
                      onChange={(type, min, max) => setNumericColumnFilter("display", type, min, max)}
                    />
                    <span>Display</span>
                  </div>
                </TableHead>
                <TableHead className="border-2 border-slate-300 px-3 py-2.5 font-bold text-slate-800 text-right">
                  <div className="flex items-center justify-end gap-1.5">
                    <NumericColumnFilter
                      title="Damaged"
                      filterType={columnFilters.damageType}
                      minValue={columnFilters.minDamage}
                      maxValue={columnFilters.maxDamage}
                      onChange={(type, min, max) => setNumericColumnFilter("damage", type, min, max)}
                    />
                    <span>Damaged</span>
                  </div>
                </TableHead>
                <TableHead className="border-2 border-slate-300 px-3 py-2.5 font-bold text-slate-800">
                  <div className="flex items-center justify-between gap-1.5 min-w-[120px]">
                    <span>Description</span>
                    <TextColumnFilter
                      title="Description"
                      columnName="description"
                      value={columnFilters.description}
                      onChange={(val) => setColumnFilter("description", val)}
                      placeholder="Search description..."
                    />
                  </div>
                </TableHead>
                <TableHead className="border-2 border-slate-300 px-3 py-2.5 font-bold text-slate-800">
                  <div className="flex items-center justify-between gap-1.5 min-w-[100px]">
                    <span>Updated</span>
                    <TextColumnFilter
                      title="Updated Date"
                      value={columnFilters.updatedDate}
                      onChange={(val) => setColumnFilter("updatedDate", val)}
                      placeholder="Search date..."
                    />
                  </div>
                </TableHead>
                <TableHead className="border-2 border-slate-300 px-3 py-2.5 font-bold text-slate-800 text-right no-print">
                  Actions
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading && batches.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={12}
                    className="border-2 border-slate-300 text-center text-muted-foreground py-8"
                  >
                    <div className="flex items-center justify-center gap-2">
                      <Loader2 className="h-5 w-5 animate-spin text-primary" />
                      Loading stock items...
                    </div>
                  </TableCell>
                </TableRow>
              ) : batches.length === 0 ? (
                <TableRow>
                  <TableCell
                    colSpan={12}
                    className="border-2 border-slate-300 text-center text-muted-foreground py-8"
                  >
                    {isPeriodFilterActive
                      ? `No sold products found between ${formatLocalDate(soldStartDate)} and ${formatLocalDate(soldEndDate)}`
                      : "No stock entries found"}
                  </TableCell>
                </TableRow>
              ) : (
                batches.map((b) => (
                  <TableRow
                    key={b.id}
                    className={`transition-colors duration-150 ${
                      b.isDeadStock
                        ? "bg-slate-400/90 text-slate-900 hover:bg-slate-500/90 border-slate-300"
                        : b.isCancelled
                        ? "bg-red-200/90 text-red-950 hover:bg-red-300/90 border-red-300"
                        : b.isNil
                        ? "bg-blue-200/90 text-blue-950 hover:bg-blue-300/90 border-blue-300"
                        : "hover:bg-emerald-100/80 hover:text-slate-950 border-slate-300"
                    }`}
                  >
                    <TableCell className={`border-2 border-slate-300 px-4 py-3 align-middle font-bold ${b.isCancelled ? "text-red-950" : b.isNil ? "text-blue-950" : "text-slate-800"}`}>
                      <div className="flex items-center gap-2 flex-wrap">
                        <span>{b.productName}</span>
                        {b.status && b.status.toLowerCase() === "inactive" && (
                          <Badge
                            variant="outline"
                            className="border-slate-400 bg-slate-100 text-slate-700 text-[10px] px-1.5 py-0 font-semibold"
                          >
                            Inactive
                          </Badge>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="border-2 border-slate-300 px-4 py-3 align-middle font-medium text-slate-700">{b.category}</TableCell>
                    <TableCell className="border-2 border-slate-300 px-4 py-3 align-middle font-medium text-slate-700">{b.batchNumber}</TableCell>
                    <TableCell className={`border-2 border-slate-300 px-4 py-3 align-middle text-right font-bold ${isPeriodFilterActive ? "bg-blue-50/80 text-blue-900" : "text-blue-700"}`}>
                      {isPeriodFilterActive ? (
                        <div className="flex flex-col items-end gap-0.5">
                          <span className="text-sm font-extrabold text-blue-900">
                            {b.periodSoldQty ?? 0}
                          </span>
                          {b.periodSalesDetails && b.periodSalesDetails.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setViewingPeriodSalesBatch(b)}
                              className="inline-flex items-center gap-1 text-[11px] text-blue-700 hover:text-blue-950 font-semibold underline decoration-blue-400 hover:decoration-blue-700 transition-colors cursor-pointer"
                              title="Click to view sales order details"
                            >
                              <span>{b.periodSalesDetails.length} {b.periodSalesDetails.length === 1 ? "order" : "orders"}</span>
                            </button>
                          )}
                        </div>
                      ) : (
                        Math.max(
                          0,
                          Number(b.quantity || 0) +
                            Number(b.independentReturnedQty || 0) -
                            Number(b.availableQty || 0) -
                            Number(b.displayQty || 0) -
                            Number(b.damageQty || 0) -
                            Number(b.holdQty || 0),
                        )
                      )}
                    </TableCell>
                    <TableCell className="border-2 border-slate-300 px-4 py-3 align-middle text-right font-bold text-emerald-700">
                      {b.availableQty}
                    </TableCell>
                    <TableCell className="border-2 border-slate-300 px-4 py-3 align-middle text-right font-bold text-indigo-700">
                      {b.stockMaintain ?? 0}
                    </TableCell>
                    <TableCell className="border-2 border-slate-300 px-4 py-3 align-middle text-right font-bold text-amber-600">
                      {b.holdQty || 0}
                    </TableCell>
                    <TableCell className="border-2 border-slate-300 px-4 py-3 align-middle text-right font-medium text-slate-600">
                      {b.displayQty || 0}
                    </TableCell>
                    <TableCell className="border-2 border-slate-300 px-4 py-3 align-middle text-right font-medium text-red-600">
                      {b.damageQty}
                    </TableCell>
                    <TableCell
                      className="border-2 border-slate-300 px-4 py-3 align-middle max-w-[200px] truncate font-medium text-sm text-slate-700"
                      title={b.description}
                    >
                      {b.description || "-"}
                    </TableCell>
                    <TableCell className="border-2 border-slate-300 px-4 py-3 align-middle text-xs font-medium text-slate-600">{formatUpdatedDate(b.date)}</TableCell>
                    <TableCell className="border-2 border-slate-300 px-4 py-3 align-middle text-right no-print">
                      <div className="flex justify-end gap-1.5">
                        {isPeriodFilterActive && b.periodSalesDetails && b.periodSalesDetails.length > 0 && (
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-8 w-8 text-blue-600 hover:text-blue-800 hover:bg-blue-100"
                            onClick={() => setViewingPeriodSalesBatch(b)}
                            title="View Sales Orders for this Period"
                          >
                            <Info className="h-4 w-4" />
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-blue-600 hover:text-blue-700 hover:bg-blue-100/80"
                          onClick={() => setEditingBatch(b)}
                          title="Edit Batch"
                        >
                          <Pencil className="h-4 w-4" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-destructive hover:text-red-700 hover:bg-red-100/80"
                          onClick={() => handleDelete(b.id)}
                          title="Delete Batch"
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>

          {/* Pagination Controls */}
          <div className="flex flex-wrap items-center justify-between gap-4 p-4 border-t-2 border-slate-300 bg-slate-50 no-print">
            <div className="text-sm text-slate-600 font-medium">
              Showing {total === 0 ? 0 : (page - 1) * limit + 1} to{" "}
              {Math.min(page * limit, total)} of {total} entries
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={page <= 1 || isLoading}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                <ChevronLeft className="h-4 w-4 mr-1" /> Previous
              </Button>
              <span className="text-sm font-semibold px-2.5 py-1 bg-white border border-slate-300 rounded text-slate-700 shadow-2xs">
                Page {page} of {totalPages || 1}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={page >= totalPages || isLoading}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              >
                Next <ChevronRight className="h-4 w-4 ml-1" />
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      <Dialog
        open={!!editingBatch}
        onOpenChange={(o) => !o && setEditingBatch(null)}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Edit Stock Batch</DialogTitle>
          </DialogHeader>
          {editingBatch && (
            <div className="grid gap-4 py-4">
              <div className="grid grid-cols-4 items-center gap-4">
                <Label className="text-right">Product</Label>
                <Input
                  className="col-span-3"
                  value={editingBatch.productName}
                  onChange={(e) =>
                    setEditingBatch({
                      ...editingBatch,
                      productName: e.target.value,
                    })
                  }
                />
              </div>
              <div className="grid grid-cols-4 items-center gap-4">
                <Label className="text-right">Category</Label>
                <div className="col-span-3">
                  <Select
                    value={editingBatch.category}
                    onValueChange={(v) =>
                      setEditingBatch({ ...editingBatch, category: v })
                    }
                  >
                    <SelectTrigger>
                      <SelectValue placeholder="Select Category" />
                    </SelectTrigger>
                    <SelectContent>
                      {allCategories.map((c) => (
                        <SelectItem key={c} value={c}>
                          {c}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div className="grid grid-cols-4 items-center gap-4">
                <Label className="text-right">Batch Number</Label>
                <Input
                  className="col-span-3"
                  value={editingBatch.batchNumber || ""}
                  onChange={(e) =>
                    setEditingBatch({
                      ...editingBatch,
                      batchNumber: e.target.value,
                    })
                  }
                  placeholder="Batch Number"
                />
              </div>
              <div className="grid grid-cols-4 items-center gap-4">
                <Label className="text-right">Available Qty</Label>
                <div className="col-span-3 flex gap-2">
                  <Input
                    type="number"
                    disabled={!isAdminUnlocked}
                    className="flex-1"
                    value={editingBatch.availableQty}
                    onChange={(e) =>
                      setEditingBatch({
                        ...editingBatch,
                        availableQty: Number(e.target.value),
                      })
                    }
                  />
                  {!isAdminUnlocked && (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        const password = prompt(
                          "Please enter admin password to unlock:",
                        );
                        if (password === "admin") {
                          setIsAdminUnlocked(true);
                          toast({
                            title: "Unlocked",
                            description: "Available quantity editing enabled.",
                          });
                        } else {
                          if (password !== null)
                            toast({
                              title: "Incorrect password",
                              variant: "destructive",
                            });
                        }
                      }}
                    >
                      Unlock
                    </Button>
                  )}
                </div>
              </div>
              <div className="grid grid-cols-4 items-center gap-4">
                <Label className="text-right">Display Qty</Label>
                <Input
                  type="number"
                  className="col-span-3"
                  value={editingBatch.displayQty || 0}
                  onChange={(e) => {
                    const newDisplay = Number(e.target.value);
                    const oldDisplay = editingBatch.displayQty || 0;
                    const diff = newDisplay - oldDisplay;
                    setEditingBatch({
                      ...editingBatch,
                      displayQty: newDisplay,
                      availableQty: (editingBatch.availableQty || 0) - diff,
                    });
                  }}
                />
              </div>
              <div className="grid grid-cols-4 items-center gap-4">
                <Label className="text-right">Damage Qty</Label>
                <Input
                  type="number"
                  className="col-span-3"
                  value={editingBatch.damageQty || 0}
                  onChange={(e) => {
                    const newDamage = Number(e.target.value);
                    const oldDamage = editingBatch.damageQty || 0;
                    const diff = newDamage - oldDamage;
                    setEditingBatch({
                      ...editingBatch,
                      damageQty: newDamage,
                      availableQty: (editingBatch.availableQty || 0) - diff,
                    });
                  }}
                />
              </div>
              <div className="grid grid-cols-4 items-center gap-4">
                <Label className="text-right">Stock Maintain</Label>
                <Input
                  type="number"
                  className="col-span-3"
                  placeholder="0"
                  value={editingBatch.stockMaintain ?? 0}
                  onChange={(e) =>
                    setEditingBatch({
                      ...editingBatch,
                      stockMaintain: Number(e.target.value) || 0,
                    })
                  }
                />
              </div>
              <div className="grid grid-cols-4 items-center gap-4">
                <Label className="text-right">Description</Label>
                <Input
                  className="col-span-3"
                  value={editingBatch.description || ""}
                  onChange={(e) =>
                    setEditingBatch({
                      ...editingBatch,
                      description: e.target.value,
                    })
                  }
                />
              </div>
              <div className="grid grid-cols-4 items-center gap-4">
                <Label className="text-right font-medium">Status</Label>
                <div className="col-span-3 flex items-center justify-between p-2.5 rounded-lg border bg-slate-50/80">
                  <div className="flex items-center gap-3">
                    <Switch
                      id="edit-batch-status-toggle"
                      checked={(editingBatch.status || "Active").toLowerCase() === "active"}
                      onCheckedChange={(checked) =>
                        setEditingBatch({
                          ...editingBatch,
                          status: checked ? "Active" : "Inactive",
                        })
                      }
                    />
                    <Label
                      htmlFor="edit-batch-status-toggle"
                      className="text-sm font-semibold cursor-pointer select-none"
                    >
                      {(editingBatch.status || "Active").toLowerCase() === "active" ? (
                        <span className="text-emerald-700 font-bold flex items-center gap-1.5">
                          <span className="w-2 h-2 rounded-full bg-emerald-500"></span>
                          Active
                        </span>
                      ) : (
                        <span className="text-slate-600 font-bold flex items-center gap-1.5">
                          <span className="w-2 h-2 rounded-full bg-slate-400"></span>
                          Inactive
                        </span>
                      )}
                    </Label>
                  </div>
                  <Badge
                    variant="outline"
                    className={`text-xs px-2.5 py-0.5 font-bold transition-all ${
                      (editingBatch.status || "Active").toLowerCase() === "active"
                        ? "border-emerald-500 bg-emerald-50 text-emerald-700"
                        : "border-slate-300 bg-slate-100 text-slate-600"
                    }`}
                  >
                    {(editingBatch.status || "Active").toLowerCase() === "active" ? "Active" : "Inactive"}
                  </Badge>
                </div>
              </div>
              <div className="grid grid-cols-4 items-center gap-4">
                <Label className="text-right">Stock Flags</Label>
                <div className="col-span-3 grid grid-cols-3 gap-1.5">
                  <div
                    onClick={() =>
                      setEditingBatch({
                        ...editingBatch,
                        isNil: !editingBatch.isNil,
                        isCancelled: false,
                        isDeadStock: false,
                      })
                    }
                    className={`flex items-center gap-1.5 rounded-md border px-2 py-1.5 transition-all duration-150 justify-center cursor-pointer select-none ${editingBatch.isNil ? "border-blue-600 bg-blue-100 shadow-md ring-1 ring-blue-300" : "border-muted-foreground/20 bg-background hover:border-blue-300"}`}
                  >
                    <Checkbox
                      id="isNil"
                      checked={editingBatch.isNil || false}
                      onCheckedChange={(c) =>
                        setEditingBatch({
                          ...editingBatch,
                          isNil: c as boolean,
                          isCancelled: c
                            ? false
                            : editingBatch.isCancelled || false,
                          isDeadStock: c ? false : editingBatch.isDeadStock || false,
                        })
                      }
                      className="data-[state=checked]:bg-blue-600 data-[state=checked]:border-blue-600 data-[state=checked]:text-white h-4 w-4 pointer-events-none"
                    />
                    <Label
                      htmlFor="isNil"
                      className={`text-xs font-semibold cursor-pointer pointer-events-none ${editingBatch.isNil ? "text-blue-900 font-bold" : "text-blue-600"}`}
                    >
                      Not next Folder
                    </Label>
                  </div>
                  <div
                    onClick={() =>
                      setEditingBatch({
                        ...editingBatch,
                        isCancelled: !editingBatch.isCancelled,
                        isNil: false,
                        isDeadStock: false,
                      })
                    }
                    className={`flex items-center gap-1.5 rounded-md border px-2 py-1.5 transition-all duration-150 justify-center cursor-pointer select-none ${editingBatch.isCancelled ? "border-red-600 bg-red-200 shadow-md ring-1 ring-red-300" : "border-muted-foreground/20 bg-background hover:border-red-300"}`}
                  >
                    <Checkbox
                      id="isCancelled"
                      checked={editingBatch.isCancelled || false}
                      onCheckedChange={(c) =>
                        setEditingBatch({
                          ...editingBatch,
                          isCancelled: c as boolean,
                          isNil: c ? false : editingBatch.isNil || false,
                          isDeadStock: c ? false : editingBatch.isDeadStock || false,
                        })
                      }
                      className="data-[state=checked]:bg-red-600 data-[state=checked]:border-red-600 data-[state=checked]:text-white h-4 w-4 pointer-events-none"
                    />
                    <Label
                      htmlFor="isCancelled"
                      className={`text-xs font-semibold cursor-pointer pointer-events-none ${editingBatch.isCancelled ? "text-red-900 font-bold" : "text-destructive"}`}
                    >
                      Dead Stock
                    </Label>
                  </div>
                  <div
                    onClick={() =>
                      setEditingBatch({
                        ...editingBatch,
                        isDeadStock: !editingBatch.isDeadStock,
                        isNil: false,
                        isCancelled: false,
                      })
                    }
                    className={`flex items-center gap-1.5 rounded-md border px-2 py-1.5 transition-all duration-150 justify-center cursor-pointer select-none ${editingBatch.isDeadStock ? "border-slate-900 bg-slate-900 text-white shadow-md ring-1 ring-slate-700" : "border-muted-foreground/20 bg-background hover:border-slate-800"}`}
                  >
                    <Checkbox
                      id="isDeadStock"
                      checked={editingBatch.isDeadStock || false}
                      onCheckedChange={(c) =>
                        setEditingBatch({
                          ...editingBatch,
                          isDeadStock: c as boolean,
                          isNil: c ? false : editingBatch.isNil || false,
                          isCancelled: c ? false : editingBatch.isCancelled || false,
                        })
                      }
                      className="data-[state=checked]:bg-white data-[state=checked]:border-white data-[state=checked]:text-slate-900 h-4 w-4 pointer-events-none"
                    />
                    <Label
                      htmlFor="isDeadStock"
                      className={`text-xs font-semibold cursor-pointer pointer-events-none ${editingBatch.isDeadStock ? "text-white font-bold" : "text-slate-800"}`}
                    >
                      Nil
                    </Label>
                  </div>
                </div>
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditingBatch(null)}>
              Cancel
            </Button>
            <Button onClick={handleEditSave}>Save Changes</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog for viewing order details for a specific batch in the period */}
      <Dialog
        open={Boolean(viewingPeriodSalesBatch)}
        onOpenChange={(open) => {
          if (!open) setViewingPeriodSalesBatch(null);
        }}
      >
        <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <span>Sold Orders: {viewingPeriodSalesBatch?.productName}</span>
              <Badge variant="outline" className="text-xs">
                Batch: {viewingPeriodSalesBatch?.batchNumber || "0"}
              </Badge>
            </DialogTitle>
            <div className="text-xs text-muted-foreground">
              Period: {formatLocalDate(soldStartDate)} to {formatLocalDate(soldEndDate)} ({soldDurationDays > 1 ? `${soldDurationDays} days` : "1 day"}) • Total Sold:{" "}
              <strong className="text-blue-700">{viewingPeriodSalesBatch?.periodSoldQty || 0} units</strong>
            </div>
          </DialogHeader>

          <div className="border rounded-md overflow-hidden">
            <Table>
              <TableHeader className="bg-slate-50">
                <TableRow>
                  <TableHead className="text-xs font-bold">Order #</TableHead>
                  <TableHead className="text-xs font-bold">Customer</TableHead>
                  <TableHead className="text-xs font-bold">Phone</TableHead>
                  <TableHead className="text-xs font-bold">Order Date</TableHead>
                  <TableHead className="text-xs font-bold">Est. Delivery</TableHead>
                  <TableHead className="text-xs font-bold text-right">Sold Qty</TableHead>
                  <TableHead className="text-xs font-bold">Status</TableHead>
                  <TableHead className="text-xs font-bold">Remarks</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {viewingPeriodSalesBatch?.periodSalesDetails &&
                viewingPeriodSalesBatch.periodSalesDetails.length > 0 ? (
                  viewingPeriodSalesBatch.periodSalesDetails.map((od, idx) => (
                    <TableRow key={idx} className="hover:bg-slate-50/50">
                      <TableCell className="text-xs font-medium text-slate-900">{od.orderNo || "-"}</TableCell>
                      <TableCell className="text-xs font-semibold text-slate-800">{od.customer || "-"}</TableCell>
                      <TableCell className="text-xs text-slate-600">{od.clientPhone || "-"}</TableCell>
                      <TableCell className="text-xs whitespace-nowrap">
                        {od.orderDate ? formatLocalDate(od.orderDate) : "-"}
                      </TableCell>
                      <TableCell className="text-xs whitespace-nowrap">
                        {od.estimatedDeliveryDate ? formatLocalDate(od.estimatedDeliveryDate) : "-"}
                      </TableCell>
                      <TableCell className="text-xs font-extrabold text-blue-700 text-right">
                        {od.orderedQty}
                      </TableCell>
                      <TableCell className="text-xs">
                        <Badge
                          variant="outline"
                          className={`text-[10px] ${
                            od.status === "Delivered"
                              ? "bg-emerald-50 text-emerald-700 border-emerald-300"
                              : od.status === "Partial"
                              ? "bg-amber-50 text-amber-700 border-amber-300"
                              : "bg-blue-50 text-blue-700 border-blue-300"
                          }`}
                        >
                          {od.status}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-xs text-slate-500 max-w-[150px] truncate" title={od.remarks}>
                        {od.remarks || "-"}
                      </TableCell>
                    </TableRow>
                  ))
                ) : (
                  <TableRow>
                    <TableCell colSpan={8} className="text-center py-6 text-muted-foreground text-xs">
                      No order details found for this period.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>

          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setViewingPeriodSalesBatch(null)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Opening Stock Import Preview & Confirmation Dialog */}
      <Dialog
        open={isOpeningImportModalOpen}
        onOpenChange={(open) => {
          if (!open && !isConfirmingOpeningImport) {
            resetOpeningImportDialog();
          }
        }}
      >
        <DialogContent className="max-w-4xl max-h-[88vh] flex flex-col">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {openingStockResult ? (
                <CheckCircle2 className="h-5 w-5 text-emerald-600" />
              ) : (
                <Upload className="h-5 w-5 text-primary" />
              )}
              <span>
                {openingStockResult
                  ? "Opening Stock Import Summary"
                  : "Opening Stock Import Preview"}
              </span>
            </DialogTitle>
            <DialogDescription>
              {openingStockResult
                ? "All validated opening stock balances were committed in a single database transaction with explicit opening_stock movements."
                : "Review parsed products, batches, category totals, validation errors, and existing-batch conflicts before confirming."}
            </DialogDescription>
          </DialogHeader>

          {openingStockResult ? (
            <div className="space-y-4 overflow-y-auto py-2" data-testid="opening-stock-final-summary">
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                <div className="p-2.5 rounded border bg-slate-50">
                  <div className="text-[11px] text-slate-600">Products Imported</div>
                  <div className="text-lg font-bold font-mono">{openingStockResult.totalProducts}</div>
                </div>
                <div className="p-2.5 rounded border bg-slate-50">
                  <div className="text-[11px] text-slate-600">Batches Created</div>
                  <div className="text-lg font-bold font-mono">{openingStockResult.totalBatches}</div>
                </div>
                <div className="p-2.5 rounded border bg-emerald-50">
                  <div className="text-[11px] text-emerald-700">Available</div>
                  <div className="text-lg font-bold font-mono text-emerald-900">
                    {openingStockResult.totals.availableQty}
                  </div>
                </div>
                <div className="p-2.5 rounded border bg-indigo-50">
                  <div className="text-[11px] text-indigo-700">Display</div>
                  <div className="text-lg font-bold font-mono text-indigo-900">
                    {openingStockResult.totals.displayQty}
                  </div>
                </div>
                <div className="p-2.5 rounded border bg-rose-50">
                  <div className="text-[11px] text-rose-700">Damaged</div>
                  <div className="text-lg font-bold font-mono text-rose-900">
                    {openingStockResult.totals.damageQty}
                  </div>
                </div>
              </div>
              <div className="p-3 rounded border border-emerald-200 bg-emerald-50 text-xs text-emerald-900">
                Total Opening Stock Imported: <strong>{openingStockResult.totals.totalQty}</strong> units across{" "}
                <strong>{openingStockResult.totalsByCategory.length}</strong> category(ies). Recorded separately from Purchases.
              </div>
              <DialogFooter>
                <Button onClick={resetOpeningImportDialog}>Done</Button>
              </DialogFooter>
            </div>
          ) : (
            openingStockPreview && (
              <div className="space-y-4 overflow-y-auto py-1 flex-1">
                {/* Summary Cards */}
                <div className="grid grid-cols-2 sm:grid-cols-6 gap-2" data-testid="opening-stock-preview-summary">
                  <div className="p-2.5 rounded border bg-slate-50">
                    <div className="text-[11px] text-slate-600">Total Products</div>
                    <div className="text-base font-bold font-mono">{openingStockPreview.totalProducts}</div>
                  </div>
                  <div className="p-2.5 rounded border bg-slate-50">
                    <div className="text-[11px] text-slate-600">Total Batches</div>
                    <div className="text-base font-bold font-mono">{openingStockPreview.totalBatches}</div>
                  </div>
                  <div className="p-2.5 rounded border bg-emerald-50">
                    <div className="text-[11px] text-emerald-700">Available Qty</div>
                    <div className="text-base font-bold font-mono text-emerald-900">
                      {openingStockPreview.totals.availableQty}
                    </div>
                  </div>
                  <div className="p-2.5 rounded border bg-indigo-50">
                    <div className="text-[11px] text-indigo-700">Display Qty</div>
                    <div className="text-base font-bold font-mono text-indigo-900">
                      {openingStockPreview.totals.displayQty}
                    </div>
                  </div>
                  <div className="p-2.5 rounded border bg-rose-50">
                    <div className="text-[11px] text-rose-700">Damage Qty</div>
                    <div className="text-base font-bold font-mono text-rose-900">
                      {openingStockPreview.totals.damageQty}
                    </div>
                  </div>
                  <div className="p-2.5 rounded border bg-blue-50">
                    <div className="text-[11px] text-blue-700">Total Opening</div>
                    <div className="text-base font-bold font-mono text-blue-900">
                      {openingStockPreview.totals.totalQty}
                    </div>
                  </div>
                </div>

                {/* Validation Errors */}
                {(openingStockPreview.validationErrors.length > 0 ||
                  (openingStockSubmitError?.validationErrors?.length || 0) > 0) && (
                  <div
                    className="rounded border border-rose-300 bg-rose-50 p-3 space-y-1.5"
                    data-testid="opening-stock-validation-errors"
                  >
                    <div className="text-xs font-bold text-rose-900 flex items-center gap-1.5">
                      <AlertTriangle className="h-4 w-4 text-rose-600" />
                      <span>
                        Row Validation Errors (
                        {(openingStockSubmitError?.validationErrors?.length
                          ? openingStockSubmitError.validationErrors
                          : openingStockPreview.validationErrors
                        ).length}
                        ) — Fix before importing
                      </span>
                    </div>
                    <ul className="text-xs text-rose-800 space-y-1 max-h-32 overflow-y-auto list-disc pl-4">
                      {(openingStockSubmitError?.validationErrors?.length
                        ? openingStockSubmitError.validationErrors
                        : openingStockPreview.validationErrors
                      ).map((e, idx) => (
                        <li key={`val-err-${idx}`}>
                          Row {e.rowNumber}
                          {e.productName ? ` (${e.productName}${e.batchNum ? ` / Batch ${e.batchNum}` : ""})` : ""}:{" "}
                          {e.message}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* Existing Batch / Hold Conflicts */}
                {(openingStockPreview.conflicts.length > 0 ||
                  (openingStockSubmitError?.conflicts?.length || 0) > 0) && (
                  <div
                    className="rounded border border-amber-300 bg-amber-50 p-3 space-y-1.5"
                    data-testid="opening-stock-conflicts"
                  >
                    <div className="text-xs font-bold text-amber-950 flex items-center gap-1.5">
                      <AlertTriangle className="h-4 w-4 text-amber-600" />
                      <span>
                        Existing Batch Conflicts (
                        {(openingStockSubmitError?.conflicts?.length
                          ? openingStockSubmitError.conflicts
                          : openingStockPreview.conflicts
                        ).length}
                        ) — Existing stock will not be overwritten
                      </span>
                    </div>
                    <ul className="text-xs text-amber-900 space-y-1 max-h-32 overflow-y-auto list-disc pl-4">
                      {(openingStockSubmitError?.conflicts?.length
                        ? openingStockSubmitError.conflicts
                        : openingStockPreview.conflicts
                      ).map((c, idx) => (
                        <li key={`conflict-${idx}`}>
                          Row {c.rowNumber} ({c.productName} / Batch {c.batchNum}): {c.message}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {openingStockSubmitError &&
                  openingStockSubmitError.validationErrors.length === 0 &&
                  openingStockSubmitError.conflicts.length === 0 && (
                    <div className="rounded border border-rose-300 bg-rose-50 p-2.5 text-xs text-rose-900">
                      {openingStockSubmitError.message}
                    </div>
                  )}

                {/* Category Breakdown */}
                {openingStockPreview.totalsByCategory.length > 0 && (
                  <div className="border rounded overflow-hidden">
                    <div className="bg-slate-100 px-3 py-1.5 text-xs font-bold text-slate-700 border-b">
                      Quantities by Category
                    </div>
                    <Table>
                      <TableHeader className="text-[11px] bg-slate-50">
                        <TableRow>
                          <TableHead className="h-8">Category</TableHead>
                          <TableHead className="h-8 text-right">Products</TableHead>
                          <TableHead className="h-8 text-right">Batches</TableHead>
                          <TableHead className="h-8 text-right">Available</TableHead>
                          <TableHead className="h-8 text-right">Damage</TableHead>
                          <TableHead className="h-8 text-right">Display</TableHead>
                          <TableHead className="h-8 text-right font-bold">Total</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody className="text-xs">
                        {openingStockPreview.totalsByCategory.map((cat) => (
                          <TableRow key={cat.category}>
                            <TableCell className="py-1.5 font-medium">{cat.category}</TableCell>
                            <TableCell className="py-1.5 text-right font-mono">{cat.products}</TableCell>
                            <TableCell className="py-1.5 text-right font-mono">{cat.batches}</TableCell>
                            <TableCell className="py-1.5 text-right font-mono text-emerald-700">
                              {cat.availableQty}
                            </TableCell>
                            <TableCell className="py-1.5 text-right font-mono text-rose-700">
                              {cat.damageQty}
                            </TableCell>
                            <TableCell className="py-1.5 text-right font-mono text-indigo-700">
                              {cat.displayQty}
                            </TableCell>
                            <TableCell className="py-1.5 text-right font-mono font-bold">
                              {cat.totalQty}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}

                {/* Row Preview Table */}
                {openingStockPreview.rows.length > 0 && (
                  <div className="border rounded overflow-hidden">
                    <div className="bg-slate-100 px-3 py-1.5 text-xs font-bold text-slate-700 border-b">
                      Parsed Opening Stock Rows ({openingStockPreview.rows.length})
                    </div>
                    <div className="max-h-48 overflow-y-auto">
                      <Table>
                        <TableHeader className="text-[11px] bg-slate-50 sticky top-0">
                          <TableRow>
                            <TableHead className="h-8">Row</TableHead>
                            <TableHead className="h-8">Product</TableHead>
                            <TableHead className="h-8">Category</TableHead>
                            <TableHead className="h-8">Batch</TableHead>
                            <TableHead className="h-8">Date</TableHead>
                            <TableHead className="h-8 text-right">Avail</TableHead>
                            <TableHead className="h-8 text-right">Dmg</TableHead>
                            <TableHead className="h-8 text-right">Disp</TableHead>
                            <TableHead className="h-8">Supplier</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody className="text-xs">
                          {openingStockPreview.rows.map((r) => (
                            <TableRow key={`prev-row-${r.rowNumber}-${r.productName}-${r.batchNum}`}>
                              <TableCell className="py-1.5 font-mono text-slate-500">
                                {r.rowNumber}
                              </TableCell>
                              <TableCell className="py-1.5 font-semibold">{r.productName}</TableCell>
                              <TableCell className="py-1.5">{r.category}</TableCell>
                              <TableCell className="py-1.5 font-mono">{r.batchNum}</TableCell>
                              <TableCell className="py-1.5 font-mono">
                                {formatLocalDate(r.date)}
                              </TableCell>
                              <TableCell className="py-1.5 text-right font-mono">
                                {r.availableQty}
                              </TableCell>
                              <TableCell className="py-1.5 text-right font-mono">
                                {r.damageQty}
                              </TableCell>
                              <TableCell className="py-1.5 text-right font-mono">
                                {r.displayQty}
                              </TableCell>
                              <TableCell className="py-1.5 text-slate-600">
                                {r.supplier || "-"}
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </div>
                )}

                <DialogFooter className="gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    onClick={resetOpeningImportDialog}
                    disabled={isConfirmingOpeningImport}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    onClick={handleConfirmOpeningStockImport}
                    disabled={!openingStockPreview.canImport || isConfirmingOpeningImport}
                    data-testid="confirm-opening-stock-import-btn"
                  >
                    {isConfirmingOpeningImport ? (
                      <>
                        <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
                        Committing Import...
                      </>
                    ) : (
                      "Confirm Opening Stock Import"
                    )}
                  </Button>
                </DialogFooter>
              </div>
            )
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
