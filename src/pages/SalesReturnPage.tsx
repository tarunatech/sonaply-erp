import { useEffect, useMemo, useRef, useState } from "react";
import { addSalesReturn, updateSalesReturn, deleteSalesReturn, cancelSalesReturn, allocateIndependentReturn, getClients, getSalesReturns, getBatches, getChallans, getSales, Sale, SaleReturn, Client, StockBatch, Challan, exportCSV, formatLocalDate, getLocalDateString } from "@/lib/store";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { Download, Plus, Pencil, Trash2, Calendar as CalendarIcon, Search, Link2, Ban } from "lucide-react";
import { format } from "date-fns";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

const renderCustomer = (customerName: string) => {
  const match = customerName.match(/(.*?)\s*\(([^)]+)\)$/);
  if (match) {
    return (
      <div className="flex flex-col gap-0.5">
        <span className="font-semibold text-slate-900 leading-tight">{match[1]}</span>
        <span className="text-[11px] text-slate-500 font-medium leading-none mt-0.5">({match[2]})</span>
      </div>
    );
  }
  return <span className="font-semibold text-slate-900 leading-tight">{customerName}</span>;
};

const PRICE_CATEGORIES = ['Regular', 'Premium', 'Only Cash'];

const parseLocalDate = (dateStr: string) => {
  if (!dateStr) return new Date();
  const [year, month, day] = dateStr.split('-').map(Number);
  if (isNaN(year) || isNaN(month) || isNaN(day)) return new Date();
  return new Date(year, month - 1, day);
};

const extractLocalReturnDate = (dateVal?: string | null): string => {
  if (!dateVal) return "";
  const raw = String(dateVal).trim();
  if (!raw) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  if (raw.includes("T")) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) return getLocalDateString(parsed);
  }
  const ymdMatch = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  return ymdMatch ? ymdMatch[1] : raw.slice(0, 10);
};

export const buildSalesReturnCsvRows = (
  returnsList: SaleReturn[],
): Record<string, unknown>[] =>
  returnsList.map((r) => {
    const isRowCancelled = Boolean(r.isCancelled || r.status === "Cancelled");
    const returnTypeLabel =
      r.returnType === "sales_linked"
        ? "Sales-Linked"
        : r.returnType === "legacy_unallocated"
          ? "Legacy Unallocated"
          : "Independent";
    const linkedChallan =
      r.challanNo ||
      (Array.isArray(r.allocations) && r.allocations.length > 0
        ? r.allocations
            .map((a) => `${a.challanNo} (${a.allocatedQty})`)
            .join("; ")
        : "");
    return {
      "Receive Date":
        formatLocalDate(extractLocalReturnDate(r.receiveDate)) ||
        r.receiveDate ||
        "",
      "Client Name": r.clientName || "",
      "Client Phone": r.clientPhone || "",
      "Price Category": r.priceCategory || "Regular",
      Product: r.productName || "",
      Batch: r.batchNo || "0",
      Quantity: Number(r.quantity || 0),
      Status: isRowCancelled ? "Cancelled" : "Active",
      "Return Type": returnTypeLabel,
      "Linked Challan": linkedChallan,
      Notes: r.notes || "",
      "Cancellation Date": r.cancelledAt
        ? formatLocalDate(extractLocalReturnDate(r.cancelledAt))
        : "",
      "Cancellation Reason": r.cancelNotes || "",
      "Cancelled By": r.cancelledBy || "",
    };
  });

export default function SalesReturnPage() {
  const [clientName, setClientName] = useState("");
  const [clientPhone, setClientPhone] = useState("");
  const [priceCategory, setPriceCategory] = useState("Regular");
  const [receiveDate, setReceiveDate] = useState(getLocalDateString());

  interface ReturnItemRow {
    productName: string;
    batchNo: string;
    quantity: number;
    notes: string;
    challanId?: string;
    salesId?: string;
    challanNo?: string;
  }

  const [returnType, setReturnType] = useState<"sales_linked" | "independent">("sales_linked");
  const [isSubmitting, setIsSubmitting] = useState(false);

  const [items, setItems] = useState<ReturnItemRow[]>([
    { productName: "", batchNo: "", quantity: 0, notes: "" }
  ]);

  const [returns, setReturns] = useState<SaleReturn[]>([]);
  const [clients, setClients] = useState<Client[]>([]);
  const [batches, setBatches] = useState<StockBatch[]>([]);
  const [challans, setChallans] = useState<Challan[]>([]);
  const [sales, setSales] = useState<Sale[]>([]);
  const [allocatingReturn, setAllocatingReturn] = useState<SaleReturn | null>(null);
  const [allocOrderNo, setAllocOrderNo] = useState<string>("");
  const [allocChallanId, setAllocChallanId] = useState<string>("");
  const [allocQty, setAllocQty] = useState<number>(0);
  const [allocNotes, setAllocNotes] = useState<string>("");
  const [isAllocating, setIsAllocating] = useState(false);

  const [showClientSuggestions, setShowClientSuggestions] = useState(false);
  const [selectedClientIndex, setSelectedClientIndex] = useState(-1);

  const [activeProductIndex, setActiveProductIndex] = useState<number | null>(null);
  const [selectedProductIndex, setSelectedProductIndex] = useState(-1);

  const clientContainerRef = useRef<HTMLDivElement>(null);
  const productContainerRef = useRef<HTMLDivElement>(null);
  const receiveDateInputRef = useRef<HTMLButtonElement>(null);
  const productInputsRef = useRef<(HTMLInputElement | null)[]>([]);
  const qtyInputsRef = useRef<(HTMLInputElement | null)[]>([]);
  const addBtnRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const { toast } = useToast();
  const [isCalendarOpen, setIsCalendarOpen] = useState(false);
  const [editingReturn, setEditingReturn] = useState<(SaleReturn & { batchId?: string | null }) | null>(null);
  const [editingOriginalReturn, setEditingOriginalReturn] = useState<SaleReturn | null>(null);
  const [isEditSubmitting, setIsEditSubmitting] = useState(false);
  const [cancellingReturn, setCancellingReturn] = useState<SaleReturn | null>(null);
  const [cancelDate, setCancelDate] = useState(getLocalDateString());
  const [cancelNotes, setCancelNotes] = useState("");
  const [isCancelling, setIsCancelling] = useState(false);
  const editKeyRef = useRef<string | null>(null);
  const [filter, setFilter] = useState("");
  const [returnPage, setReturnPage] = useState(1);
  const returnPageSize = 25;
  const [activeTab, setActiveTab] = useState("new");

  const handleDelete = async (id: string) => {
    const password = window.prompt("Please enter admin password to delete sales return:");
    if (password !== "admin") {
      if (password !== null) toast({ title: "Incorrect password", variant: "destructive" });
      return;
    }
    if (window.confirm("Are you sure you want to delete this return? Stock will be adjusted back.")) {
      try {
        await deleteSalesReturn(id);
        await refresh();
        window.dispatchEvent(new CustomEvent("erp-stock-updated"));
        toast({ title: "Sales return deleted", description: "Stock updated accordingly." });
      } catch (err: any) {
        toast({ title: "Delete Failed", description: err.message, variant: "destructive" });
      }
    }
  };

  const handleEditSave = async () => {
    if (!editingReturn || isEditSubmitting) return;
    if (!Number.isInteger(Number(editingReturn.quantity)) || Number(editingReturn.quantity) <= 0) {
      toast({ title: "Quantity must be a positive whole number", variant: "destructive" });
      return;
    }
    setIsEditSubmitting(true);
    try {
      const editIdempotencyKey =
        editKeyRef.current ||
        (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `edit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      editKeyRef.current = editIdempotencyKey;

      await updateSalesReturn(editingReturn.id, {
        ...editingReturn,
        editIdempotencyKey,
      });
      await refresh();
      window.dispatchEvent(new CustomEvent("erp-stock-updated"));
      setEditingReturn(null);
      setEditingOriginalReturn(null);
      editKeyRef.current = null;
      toast({ title: "Sales return updated", description: "Stock adjusted accordingly." });
    } catch (err: any) {
      toast({ title: "Update Failed", description: err.message, variant: "destructive" });
    } finally {
      setIsEditSubmitting(false);
    }
  };

  const handleOpenCancel = (ret: SaleReturn) => {
    setCancellingReturn({ ...ret });
    setCancelDate(getLocalDateString());
    setCancelNotes("");
  };

  const handleConfirmCancelReturn = async () => {
    if (!cancellingReturn || isCancelling) return;
    setIsCancelling(true);
    try {
      const res = await cancelSalesReturn(cancellingReturn.id, {
        cancelDate: cancelDate || undefined,
        notes: cancelNotes.trim() || undefined,
      });
      await refresh();
      window.dispatchEvent(new CustomEvent("erp-stock-updated"));
      setCancellingReturn(null);
      setCancelNotes("");
      toast({
        title: res.alreadyCancelled ? "Return Already Cancelled" : "Sales Return Cancelled",
        description: res.alreadyCancelled
          ? `${cancellingReturn.productName} return was already cancelled.`
          : `Reversed ${res.reversedQty} x ${cancellingReturn.productName} (Batch: ${cancellingReturn.batchNo || "0"}) from stock.`,
      });
    } catch (err: any) {
      toast({
        title: "Cancel Failed",
        description: err?.message || "Could not cancel sales return.",
        variant: "destructive",
      });
    } finally {
      setIsCancelling(false);
    }
  };

  const refresh = async () => {
    const [r, c, b, ch, s] = await Promise.all([
      getSalesReturns(),
      getClients(),
      getBatches(),
      getChallans(),
      getSales(),
    ]);
    setReturns(r);
    setClients(c);
    setBatches(b);
    setChallans(ch);
    setSales(s);
  };

  const saleOrderNoById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of sales) {
      if (s.id && s.orderNo) map.set(s.id, s.orderNo);
    }
    return map;
  }, [sales]);

  const allocEligibleOrders = useMemo(() => {
    if (!allocatingReturn) return [];
    const normProd = (allocatingReturn.productName || "").trim().toLowerCase();
    const normBatch = (allocatingReturn.batchNo || "0").trim().toLowerCase();

    const grouped = new Map<
      string,
      { orderNo: string; customer: string; challans: Challan[] }
    >();
    for (const ch of challans) {
      if (ch.isCancelled || ch.status === "Cancelled" || Number(ch.quantity || 0) <= 0) {
        continue;
      }
      if ((ch.product || "").trim().toLowerCase() !== normProd) continue;
      const chBatch = (ch.batchNo || "0").trim().toLowerCase();
      if (chBatch !== normBatch) continue;
      const remCh = Math.max(0, Number(ch.quantity || 0) - Number(ch.returnedQty || 0));
      if (remCh <= 0) continue;
      const alreadyLinked = (allocatingReturn.allocations || []).some(
        (a) => a.challanId === ch.id,
      );
      if (alreadyLinked) continue;

      const orderNo = saleOrderNoById.get(ch.salesId) || ch.salesId;
      if (!orderNo) continue;
      const existing = grouped.get(orderNo) || {
        orderNo,
        customer: ch.customer,
        challans: [],
      };
      existing.challans.push(ch);
      grouped.set(orderNo, existing);
    }
    return Array.from(grouped.values());
  }, [allocatingReturn, challans, saleOrderNoById]);

  const handleOpenAllocate = (ret: SaleReturn) => {
    setAllocatingReturn(ret);
    setAllocOrderNo("");
    setAllocChallanId("");
    setAllocQty(ret.remainingIndependentQty ?? ret.quantity);
    setAllocNotes("");
  };

  const handleConfirmAllocate = async () => {
    if (!allocatingReturn || isAllocating) return;
    if (!allocChallanId || allocQty <= 0) {
      toast({
        title: "Select target challan and valid quantity",
        variant: "destructive",
      });
      return;
    }
    setIsAllocating(true);
    try {
      const targetCh = challans.find((c) => c.id === allocChallanId);
      const idempotencyKey =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `${allocatingReturn.id}-${allocChallanId}-${Date.now()}`;
      await allocateIndependentReturn(allocatingReturn.id, {
        salesId: targetCh?.salesId,
        orderNo: allocOrderNo || undefined,
        challanId: allocChallanId,
        allocatedQty: allocQty,
        idempotencyKey,
        notes: allocNotes || undefined,
      });
      await refresh();
      window.dispatchEvent(new CustomEvent("erp-stock-updated"));
      toast({
        title: "Independent Return Allocated",
        description: `Allocated ${allocQty} unit(s) to challan ${targetCh?.challanNo || ""}. Available stock unchanged.`,
      });
      setAllocatingReturn(null);
    } catch (err: unknown) {
      toast({
        title: "Allocation Failed",
        description: err instanceof Error ? err.message : "Failed to allocate return",
        variant: "destructive",
      });
    } finally {
      setIsAllocating(false);
    }
  };

  useEffect(() => {
    refresh();
  }, []);

  const getFilteredProductSuggestions = (query: string) => {
    const list = new Set<string>();
    batches.forEach(b => {
      if (b.productName && b.productName.trim()) {
        list.add(b.productName.trim());
      }
    });
    const q = query.toLowerCase().trim();
    const sorted = Array.from(list).sort();
    if (!q) return sorted.slice(0, 10);
    return sorted.filter(p => p.toLowerCase().includes(q)).slice(0, 10);
  };

  interface ReturnHistoryGroup {
    groupKey: string;
    receiveDate: string;
    clientName: string;
    clientPhone: string;
    priceCategory: string;
    returnType: "sales_linked" | "independent" | "legacy_unallocated";
    activeQty: number;
    cancelledQty: number;
    totalQty: number;
    latestSortTs: number;
    items: SaleReturn[];
  }

  const allGroupedReturns = useMemo<ReturnHistoryGroup[]>(() => {
    const groups: ReturnHistoryGroup[] = [];
    const keyedGroups = new Map<string, ReturnHistoryGroup>();
    const legacyGroupsByBucket = new Map<string, ReturnHistoryGroup[]>();

    const parseSubmissionKey = (idem?: string | null): { groupId: string; itemIndex: number } | null => {
      if (!idem || !String(idem).startsWith("retgrp:")) return null;
      const parts = String(idem).split(":");
      if (parts.length < 3) return null;
      return {
        groupId: parts[1],
        itemIndex: Number.isFinite(Number(parts[2])) ? Number(parts[2]) : 0,
      };
    };

    const sorted = [...returns].sort((a, b) => {
      const dateA = extractLocalReturnDate(a.receiveDate);
      const dateB = extractLocalReturnDate(b.receiveDate);
      const dateCmp = dateB.localeCompare(dateA);
      if (dateCmp !== 0) return dateCmp;
      const createdDiff =
        new Date(b.createdAt || b.receiveDate || 0).getTime() -
        new Date(a.createdAt || a.receiveDate || 0).getTime();
      if (createdDiff !== 0) return createdDiff;
      const aMeta = parseSubmissionKey(a.idempotencyKey);
      const bMeta = parseSubmissionKey(b.idempotencyKey);
      if (aMeta && bMeta && aMeta.groupId === bMeta.groupId) {
        return aMeta.itemIndex - bMeta.itemIndex;
      }
      return 0;
    });

    const LEGACY_BURST_WINDOW_MS = 15000;

    for (const r of sorted) {
      const dateKey = extractLocalReturnDate(r.receiveDate);
      const clientKey = (r.clientName || "").trim().toLowerCase();
      const phoneKey = (r.clientPhone || "").trim().toLowerCase();
      const priceKey = (r.priceCategory || "Regular").trim().toLowerCase();
      const typeKey = r.returnType || "independent";
      const baseBucket = `${dateKey}::${clientKey}::${phoneKey}::${priceKey}::${typeKey}`;

      const createdTs = r.createdAt ? new Date(r.createdAt).getTime() : NaN;
      const sortTs = Math.max(
        parseLocalDate(dateKey).getTime() || 0,
        Number.isFinite(createdTs) ? createdTs : 0,
      );

      const subMeta = parseSubmissionKey(r.idempotencyKey);
      let targetGroup: ReturnHistoryGroup | undefined;

      if (subMeta) {
        const fullKey = `retgrp:${subMeta.groupId}::${baseBucket}`;
        targetGroup = keyedGroups.get(fullKey);
        if (!targetGroup) {
          targetGroup = {
            groupKey: fullKey,
            receiveDate: dateKey || r.receiveDate,
            clientName: r.clientName,
            clientPhone: r.clientPhone || "",
            priceCategory: r.priceCategory || "Regular",
            returnType: typeKey,
            activeQty: 0,
            cancelledQty: 0,
            totalQty: 0,
            latestSortTs: sortTs,
            items: [],
          };
          keyedGroups.set(fullKey, targetGroup);
          groups.push(targetGroup);
        }
      } else {
        const candidates = legacyGroupsByBucket.get(baseBucket) || [];
        if (Number.isFinite(createdTs)) {
          targetGroup = candidates.find((g) => {
            const groupCreatedTimes = g.items
              .map((it) => (it.createdAt ? new Date(it.createdAt).getTime() : NaN))
              .filter((t) => Number.isFinite(t));
            if (groupCreatedTimes.length === 0) return false;
            return Math.abs(groupCreatedTimes[0] - createdTs) <= LEGACY_BURST_WINDOW_MS;
          });
        } else {
          targetGroup = candidates.find((g) => g.items.every((it) => !it.createdAt));
        }

        if (!targetGroup) {
          const clusterKey = `${baseBucket}::legacy-${candidates.length}`;
          targetGroup = {
            groupKey: clusterKey,
            receiveDate: dateKey || r.receiveDate,
            clientName: r.clientName,
            clientPhone: r.clientPhone || "",
            priceCategory: r.priceCategory || "Regular",
            returnType: typeKey,
            activeQty: 0,
            cancelledQty: 0,
            totalQty: 0,
            latestSortTs: sortTs,
            items: [],
          };
          candidates.push(targetGroup);
          legacyGroupsByBucket.set(baseBucket, candidates);
          groups.push(targetGroup);
        }
      }

      const qtyVal = Number(r.quantity || 0);
      const isRowCancelled = Boolean(r.isCancelled || r.status === "Cancelled");
      targetGroup.items.push(r);
      if (isRowCancelled) {
        targetGroup.cancelledQty += qtyVal;
      } else {
        targetGroup.activeQty += qtyVal;
      }
      targetGroup.totalQty += qtyVal;
      if (sortTs > targetGroup.latestSortTs) {
        targetGroup.latestSortTs = sortTs;
      }
    }

    // Keep multi-line items in user-entered order when retgrp indices exist
    for (const g of groups) {
      g.items.sort((a, b) => {
        const aMeta = parseSubmissionKey(a.idempotencyKey);
        const bMeta = parseSubmissionKey(b.idempotencyKey);
        if (aMeta && bMeta && aMeta.groupId === bMeta.groupId) {
          return aMeta.itemIndex - bMeta.itemIndex;
        }
        return 0;
      });
    }

    return groups.sort((a, b) => b.latestSortTs - a.latestSortTs);
  }, [returns]);

  const filteredReturnGroups = useMemo(() => {
    if (!filter.trim()) return allGroupedReturns;
    const q = filter.toLowerCase().trim();
    return allGroupedReturns.filter((g) => {
      if (
        (g.clientName || "").toLowerCase().includes(q) ||
        (g.clientPhone || "").toLowerCase().includes(q) ||
        (g.priceCategory || "").toLowerCase().includes(q)
      ) {
        return true;
      }
      return g.items.some(
        (r) =>
          (r.productName || "").toLowerCase().includes(q) ||
          (r.batchNo || "").toLowerCase().includes(q) ||
          (r.challanNo || "").toLowerCase().includes(q) ||
          (r.notes || "").toLowerCase().includes(q),
      );
    });
  }, [allGroupedReturns, filter]);

  const filteredReturns = useMemo(
    () => filteredReturnGroups.flatMap((g) => g.items),
    [filteredReturnGroups],
  );

  useEffect(() => {
    setReturnPage(1);
  }, [filter]);

  const totalReturnPages = Math.max(1, Math.ceil(filteredReturnGroups.length / returnPageSize));

  const paginatedReturnGroups = useMemo(() => {
    const start = (returnPage - 1) * returnPageSize;
    return filteredReturnGroups.slice(start, start + returnPageSize);
  }, [filteredReturnGroups, returnPage, returnPageSize]);

  const filteredClients = useMemo(() => {
    const q = clientName.toLowerCase().trim();
    if (!q) return clients.slice(0, 10);
    return clients.filter(c =>
      (c.name || '').toLowerCase().includes(q) ||
      (c.phone || '').toLowerCase().includes(q) ||
      (c.priceCategory || '').toLowerCase().includes(q)
    ).slice(0, 10);
  }, [clients, clientName]);

  useEffect(() => {
    if (selectedClientIndex >= 0 && clientContainerRef.current) {
      const activeElement = clientContainerRef.current.children[selectedClientIndex] as HTMLElement;
      activeElement?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [selectedClientIndex]);

  useEffect(() => {
    if (selectedProductIndex >= 0 && productContainerRef.current) {
      const activeElement = productContainerRef.current.children[selectedProductIndex] as HTMLElement;
      activeElement?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [selectedProductIndex]);

  const pickClient = (client: Client) => {
    setClientName(client.name);
    setClientPhone(client.phone || '');
    setPriceCategory(client.priceCategory || 'Regular');
    setShowClientSuggestions(false);
    setSelectedClientIndex(-1);
    setTimeout(() => {
      receiveDateInputRef.current?.focus();
    }, 0);
  };

  const updateItem = (index: number, fields: Partial<ReturnItemRow>) => {
    setItems(prev => {
      const updated = [...prev];
      updated[index] = { ...updated[index], ...fields };
      return updated;
    });
  };

  const pickProduct = (index: number, name: string) => {
    const matchedBatches = batches.filter(b => (b.productName || '').trim().toLowerCase() === name.trim().toLowerCase());
    const batchNo = matchedBatches.length > 0 ? (matchedBatches[0].batchNumber || "0") : "";
    updateItem(index, { productName: name, batchNo });
    setActiveProductIndex(null);
    setSelectedProductIndex(-1);
    setTimeout(() => {
      qtyInputsRef.current[index]?.focus();
    }, 50);
  };

  const addItemRow = () => {
    const newIdx = items.length;
    setItems(prev => [...prev, { productName: "", batchNo: "", quantity: 0, notes: "" }]);
    setTimeout(() => {
      productInputsRef.current[newIdx]?.focus();
    }, 50);
  };

  const removeItemRow = (index: number) => {
    if (items.length <= 1) return;
    setItems(prev => prev.filter((_, i) => i !== index));
  };

  const activeClientChallans = useMemo(() => {
    const normClient = clientName.trim().toLowerCase();
    return challans.filter((c) => {
      if (c.isCancelled || c.status === "Cancelled" || Number(c.quantity || 0) <= 0) {
        return false;
      }
      if (!normClient) return true;
      return (c.customer || "").trim().toLowerCase() === normClient;
    });
  }, [challans, clientName]);

  const handleSubmit = async () => {
    if (isSubmitting) return;
    if (!clientName.trim()) {
      toast({ title: "Please select or enter a client name", variant: "destructive" });
      return;
    }

    const validItems = items.filter(i => i.productName.trim() && i.quantity > 0);
    if (validItems.length === 0) {
      toast({ title: "Please add at least one product with quantity greater than 0", variant: "destructive" });
      return;
    }

    if (returnType === "sales_linked") {
      for (const item of validItems) {
        if (!item.challanId) {
          toast({
            title: "Select a delivery challan",
            description: `Please select the original challan for "${item.productName}" or switch to Independent Stock Return.`,
            variant: "destructive",
          });
          return;
        }
        const ch = challans.find((c) => c.id === item.challanId);
        if (ch) {
          const alreadyRet = Number(ch.returnedQty || 0);
          const remaining = Math.max(0, Number(ch.quantity || 0) - alreadyRet);
          if (item.quantity > remaining) {
            toast({
              title: "Return exceeds challan quantity",
              description: `Challan ${ch.challanNo} (${ch.product}) only has ${remaining} returnable unit(s) remaining.`,
              variant: "destructive",
            });
            return;
          }
        }
      }
    }

    setIsSubmitting(true);
    try {
      const submissionGroupId =
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

      await Promise.all(
        validItems.map((item, idx) =>
          addSalesReturn({
            returnType,
            challanId: returnType === "sales_linked" ? item.challanId || null : null,
            salesId: returnType === "sales_linked" ? item.salesId || null : null,
            challanNo: returnType === "sales_linked" ? item.challanNo || null : null,
            idempotencyKey: `retgrp:${submissionGroupId}:${idx}`,
            clientName: clientName.trim(),
            clientPhone: clientPhone || undefined,
            priceCategory: priceCategory || "Regular",
            receiveDate,
            productName: item.productName.trim(),
            quantity: item.quantity,
            batchNo: item.batchNo || undefined,
            notes: item.notes || undefined,
          })
        )
      );

      await refresh();
      window.dispatchEvent(new CustomEvent("erp-stock-updated"));

      setClientName("");
      setClientPhone("");
      setPriceCategory("Regular");
      setReceiveDate(getLocalDateString());
      setItems([{ productName: "", batchNo: "", quantity: 0, notes: "" }]);

      toast({
        title: "Sales return saved",
        description: `Saved ${returnType === "sales_linked" ? "sales-linked" : "independent"} return for ${validItems.length} product(s). Stock list updated.`,
      });
    } catch (err: any) {
      toast({
        title: "Save Failed",
        description: err.message || "Failed to save sales return",
        variant: "destructive",
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-primary">Sales Return</h1>
      </div>

      <Tabs value={activeTab} onValueChange={setActiveTab} className="w-full space-y-4">
        <TabsList className="grid w-full grid-cols-2 max-w-xs">
          <TabsTrigger value="new">Sales Return</TabsTrigger>
          <TabsTrigger value="history" className="flex items-center gap-1.5">
            Return History
            {allGroupedReturns.length > 0 && (
              <span className="ml-1 px-1.5 py-0.5 text-[10px] font-bold rounded-full bg-slate-200 text-slate-700">
                {allGroupedReturns.length}
              </span>
            )}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="new">
          <Card>
            <CardContent className="space-y-4 pt-6">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <div>
                  <Label>Client Name *</Label>
                  <div className="relative">
                    <Input
                      value={clientName}
                      onChange={e => {
                        const value = e.target.value;
                        setClientName(value);
                        setShowClientSuggestions(true);
                        if (!value) {
                          setClientPhone('');
                          setPriceCategory('Regular');
                        }
                      }}
                      onFocus={() => {
                        setShowClientSuggestions(true);
                        setSelectedClientIndex(-1);
                      }}
                      onBlur={() => setTimeout(() => {
                        setShowClientSuggestions(false);
                        setSelectedClientIndex(-1);
                      }, 200)}
                      onKeyDown={e => {
                        if (!showClientSuggestions || filteredClients.length === 0) return;
                        if (e.key === 'ArrowDown') {
                          e.preventDefault();
                          setSelectedClientIndex(prev => (prev < filteredClients.length - 1 ? prev + 1 : prev));
                        } else if (e.key === 'ArrowUp') {
                          e.preventDefault();
                          setSelectedClientIndex(prev => (prev > 0 ? prev - 1 : prev));
                        } else if (e.key === 'Enter' && selectedClientIndex >= 0) {
                          e.preventDefault();
                          pickClient(filteredClients[selectedClientIndex]);
                        } else if (e.key === 'Tab' && selectedClientIndex >= 0) {
                          e.preventDefault();
                          pickClient(filteredClients[selectedClientIndex]);
                        } else if (e.key === 'Escape') {
                          setShowClientSuggestions(false);
                          setSelectedClientIndex(-1);
                        }
                      }}
                      placeholder="Client name"
                      autoComplete="off"
                    />
                    {showClientSuggestions && filteredClients.length > 0 && (
                      <div ref={clientContainerRef} className="absolute z-[110] w-full mt-1 bg-popover border rounded-md shadow-lg max-h-60 overflow-y-auto">
                        {filteredClients.map((c, i) => (
                          <div
                            key={c.id}
                            className={`px-3 py-2 cursor-pointer text-sm text-popover-foreground border-b last:border-0 ${selectedClientIndex === i ? 'bg-accent' : 'hover:bg-accent'}`}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              pickClient(c);
                            }}
                          >
                            <div className="font-medium">{c.name}</div>
                            <div className="text-xs text-muted-foreground flex flex-wrap gap-2">
                              <span>{c.phone || 'No phone'}</span>
                              <span>{c.priceCategory || 'No price category'}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
                <div>
                  <Label>Client Phone</Label>
                  <Input value={clientPhone} placeholder="Phone number" disabled />
                </div>
                <div>
                  <Label>Price Category</Label>
                  <Select
                    value={PRICE_CATEGORIES.includes(priceCategory) ? priceCategory : 'custom'}
                    disabled
                  >
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {PRICE_CATEGORIES.map(c => <SelectItem key={c} value={c}>{c}</SelectItem>)}
                      <SelectItem value="custom">Custom value</SelectItem>
                    </SelectContent>
                  </Select>
                  <Input
                    className="mt-2"
                    placeholder="Or type a custom price category"
                    value={PRICE_CATEGORIES.includes(priceCategory) ? '' : priceCategory}
                    disabled
                  />
                </div>
                <div>
                  <Label>Receive Date</Label>
                  <Popover open={isCalendarOpen} onOpenChange={setIsCalendarOpen}>
                    <PopoverTrigger asChild>
                      <Button
                        ref={receiveDateInputRef}
                        variant="outline"
                        className={`w-full justify-start text-left font-normal h-9 text-xs bg-background border-input ${!receiveDate ? 'text-slate-400' : 'text-slate-900 font-medium'}`}
                        onKeyDown={e => {
                          if (e.key === 'Tab' && !e.shiftKey) {
                            const nextInput = productInputsRef.current[0];
                            if (nextInput) {
                              e.preventDefault();
                              nextInput.focus();
                            }
                          }
                        }}
                      >
                        <CalendarIcon className="mr-2 h-4 w-4 text-slate-500 shrink-0" />
                        {receiveDate ? format(parseLocalDate(receiveDate), "dd-MM-yyyy") : <span>Pick a date</span>}
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent className="w-auto p-0" align="start">
                      <Calendar
                        mode="single"
                        selected={receiveDate ? parseLocalDate(receiveDate) : undefined}
                        onSelect={(d) => {
                          if (d) {
                            setReceiveDate(getLocalDateString(d));
                            setIsCalendarOpen(false);
                            setTimeout(() => {
                              receiveDateInputRef.current?.focus();
                            }, 50);
                          }
                        }}
                        initialFocus
                      />
                    </PopoverContent>
                  </Popover>
                </div>
              </div>

              <div className="border-t pt-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <Label className="text-base font-semibold text-slate-900">Return Products *</Label>
                  <div className="flex items-center gap-2">
                    <Label className="text-xs text-slate-600">Return Workflow:</Label>
                    <Select
                      value={returnType}
                      onValueChange={(val: "sales_linked" | "independent") => {
                        setReturnType(val);
                        if (val === "independent") {
                          setItems((prev) => prev.map((it) => ({ ...it, challanId: undefined, salesId: undefined, challanNo: undefined })));
                        }
                      }}
                    >
                      <SelectTrigger className="h-8 w-56 text-xs font-medium">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="sales_linked" className="text-xs">Sales / Challan Return (Linked)</SelectItem>
                        <SelectItem value="independent" className="text-xs">Independent Stock Return</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>

                <div className="border rounded-md divide-y bg-background overflow-visible shadow-sm">
                  <div className="grid grid-cols-12 gap-3 px-3 py-2.5 bg-slate-100/70 font-semibold text-xs text-slate-700 border-b">
                    <div className="col-span-12 sm:col-span-4">
                      {returnType === "sales_linked" ? "Delivery Challan & Product *" : "Product Name *"}
                    </div>
                    <div className="col-span-6 sm:col-span-2">Batch No</div>
                    <div className="col-span-6 sm:col-span-2">Return Qty *</div>
                    <div className="col-span-10 sm:col-span-3">Notes</div>
                    <div className="col-span-2 sm:col-span-1 text-center">Action</div>
                  </div>

                  {items.map((item, index) => {
                    const currentProductBatches = item.productName
                      ? batches.filter(b => (b.productName || '').trim().toLowerCase() === item.productName.trim().toLowerCase())
                      : [];
                    const suggestions = getFilteredProductSuggestions(item.productName);
                    const selectedChallan = item.challanId ? challans.find((c) => c.id === item.challanId) : null;
                    const maxLinkedRemaining = selectedChallan
                      ? Math.max(0, Number(selectedChallan.quantity || 0) - Number(selectedChallan.returnedQty || 0))
                      : undefined;

                    return (
                      <div key={index} className="grid grid-cols-12 gap-3 items-center px-3 py-3 relative border-b last:border-0 hover:bg-slate-50/50">
                        {/* Linked Challan selector OR Free Product Name */}
                        <div className="col-span-12 sm:col-span-4 relative">
                          {returnType === "sales_linked" ? (
                            <Select
                              value={item.challanId || ""}
                              onValueChange={(chId) => {
                                const ch = challans.find((c) => c.id === chId);
                                if (ch) {
                                  const remaining = Math.max(0, Number(ch.quantity || 0) - Number(ch.returnedQty || 0));
                                  updateItem(index, {
                                    challanId: ch.id,
                                    salesId: ch.salesId,
                                    challanNo: ch.challanNo,
                                    productName: ch.product,
                                    batchNo: ch.batchNo || "0",
                                    quantity: item.quantity > 0 ? Math.min(item.quantity, remaining) : remaining,
                                  });
                                }
                              }}
                            >
                              <SelectTrigger className="h-9 text-xs">
                                <SelectValue placeholder={clientName.trim() ? "Select delivery challan..." : "Enter client first or select challan..."} />
                              </SelectTrigger>
                              <SelectContent>
                                {activeClientChallans.length === 0 ? (
                                  <div className="px-3 py-2 text-xs text-muted-foreground">No active challans found for client</div>
                                ) : (
                                  activeClientChallans.map((ch) => {
                                    const rem = Math.max(0, Number(ch.quantity || 0) - Number(ch.returnedQty || 0));
                                    return (
                                      <SelectItem key={ch.id} value={ch.id} disabled={rem <= 0} className="text-xs">
                                        {ch.challanNo} | {ch.product} (B: {ch.batchNo || "0"}) — Rem: {rem}/{ch.quantity} [{ch.status}]
                                      </SelectItem>
                                    );
                                  })
                                )}
                              </SelectContent>
                            </Select>
                          ) : (
                            <>
                              <Input
                                ref={el => { productInputsRef.current[index] = el; }}
                                value={item.productName}
                                onChange={e => {
                                  const val = e.target.value;
                                  const matched = batches.filter(b => (b.productName || '').trim().toLowerCase() === val.trim().toLowerCase());
                                  const defaultBatch = matched.length > 0 ? (matched[0].batchNumber || "0") : "";
                                  updateItem(index, { productName: val, batchNo: defaultBatch });
                                  setActiveProductIndex(index);
                                  setSelectedProductIndex(-1);
                                }}
                                onFocus={() => {
                                  setActiveProductIndex(index);
                                  setSelectedProductIndex(-1);
                                }}
                                onBlur={() => setTimeout(() => {
                                  if (activeProductIndex === index) {
                                    setActiveProductIndex(null);
                                    setSelectedProductIndex(-1);
                                  }
                                }, 200)}
                                onKeyDown={e => {
                                  if (activeProductIndex === index && suggestions.length > 0) {
                                    if (e.key === 'ArrowDown') {
                                      e.preventDefault();
                                      setSelectedProductIndex(prev => (prev < suggestions.length - 1 ? prev + 1 : prev));
                                    } else if (e.key === 'ArrowUp') {
                                      e.preventDefault();
                                      setSelectedProductIndex(prev => (prev > 0 ? prev - 1 : prev));
                                    } else if (e.key === 'Enter') {
                                      if (selectedProductIndex >= 0 && selectedProductIndex < suggestions.length) {
                                        e.preventDefault();
                                        pickProduct(index, suggestions[selectedProductIndex]);
                                      } else {
                                        e.preventDefault();
                                        qtyInputsRef.current[index]?.focus();
                                      }
                                    } else if (e.key === 'Tab') {
                                      if (selectedProductIndex >= 0 && selectedProductIndex < suggestions.length) {
                                        pickProduct(index, suggestions[selectedProductIndex]);
                                      }
                                    } else if (e.key === 'Escape') {
                                      setActiveProductIndex(null);
                                      setSelectedProductIndex(-1);
                                    }
                                  } else if (e.key === 'Enter') {
                                    e.preventDefault();
                                    qtyInputsRef.current[index]?.focus();
                                  }
                                }}
                                placeholder="Search product from stock"
                                autoComplete="off"
                                className="h-9 text-xs"
                              />
                              {activeProductIndex === index && suggestions.length > 0 && (
                                <div ref={productContainerRef} className="absolute z-[110] w-full mt-1 bg-popover border rounded-md shadow-lg max-h-60 overflow-y-auto left-0">
                                  {suggestions.map((p, i) => (
                                    <div
                                      key={p}
                                      className={`px-3 py-2 cursor-pointer text-xs text-popover-foreground border-b last:border-0 ${selectedProductIndex === i ? 'bg-blue-100 text-slate-950 ring-2 ring-inset ring-blue-400 border-blue-300 font-medium' : 'hover:bg-slate-100'}`}
                                      onMouseDown={e => {
                                        e.preventDefault();
                                        pickProduct(index, p);
                                      }}
                                    >
                                      <div className="font-medium">{p}</div>
                                      <div className="text-[11px] text-muted-foreground">
                                        {batches.filter(b => (b.productName || '').trim().toLowerCase() === p.trim().toLowerCase()).reduce((sum, b) => sum + (b.availableQty || 0), 0)} available in stock
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </>
                          )}
                        </div>

                        {/* Batch No Select */}
                        <div className="col-span-6 sm:col-span-2">
                          {returnType === "sales_linked" ? (
                            <Input value={item.batchNo || ""} disabled placeholder="Batch" className="h-9 text-xs" />
                          ) : item.productName ? (
                            <Select value={item.batchNo} onValueChange={val => updateItem(index, { batchNo: val })} disabled={currentProductBatches.length <= 1}>
                              <SelectTrigger className="h-9 text-xs">
                                <SelectValue placeholder="Select Batch" />
                              </SelectTrigger>
                              <SelectContent>
                                {currentProductBatches.map(b => {
                                  const batchVal = b.batchNumber || "0";
                                  return (
                                    <SelectItem key={b.id} value={batchVal} className="text-xs">
                                      {batchVal} (Avail: {b.availableQty})
                                    </SelectItem>
                                  );
                                })}
                              </SelectContent>
                            </Select>
                          ) : (
                            <Input disabled placeholder="Select product first" className="h-9 text-xs" />
                          )}
                        </div>

                        {/* Return Quantity Input */}
                        <div className="col-span-6 sm:col-span-2">
                          <Input
                            ref={el => { qtyInputsRef.current[index] = el; }}
                            type="number"
                            value={item.quantity || ""}
                            onChange={e => updateItem(index, { quantity: Number(e.target.value) })}
                            min={1}
                            max={maxLinkedRemaining}
                            placeholder={maxLinkedRemaining !== undefined ? `Max ${maxLinkedRemaining}` : "Return qty"}
                            className="h-9 text-xs font-semibold"
                          />
                        </div>

                        {/* Notes */}
                        <div className="col-span-10 sm:col-span-3">
                          <Input
                            value={item.notes}
                            onChange={e => updateItem(index, { notes: e.target.value })}
                            placeholder="Reason for return, condition, etc."
                            className="h-9 text-xs"
                          />
                        </div>

                        {/* Action Buttons (+ Add and Trash) */}
                        <div className="col-span-2 sm:col-span-1 flex items-center justify-center gap-1">
                          <Button
                            ref={el => { addBtnRefs.current[index] = el; }}
                            type="button"
                            variant="outline"
                            size="icon"
                            className="h-8 w-8 text-emerald-600 hover:text-emerald-700 hover:bg-emerald-50 border-emerald-300"
                            onClick={addItemRow}
                            title="Add another product row"
                          >
                            <Plus className="h-4 w-4" />
                          </Button>

                          {items.length > 1 && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8 text-destructive hover:bg-destructive/10"
                              onClick={() => removeItemRow(index)}
                              title="Remove this product row"
                            >
                              <Trash2 className="h-4 w-4" />
                            </Button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="flex justify-end pt-2">
                <Button onClick={handleSubmit} disabled={isSubmitting} size="lg" className="px-6">
                  <Plus className="mr-2 h-4 w-4" /> Save Return ({items.filter(i => i.productName.trim() && i.quantity > 0).length} items)
                </Button>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="history" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative w-full sm:w-80">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                placeholder="Search client, phone, product, batch or notes..."
                value={filter}
                onChange={e => setFilter(e.target.value)}
                className="pl-9 h-9"
              />
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                exportCSV(
                  buildSalesReturnCsvRows(filteredReturns),
                  `sales-returns-${new Date().toISOString().slice(0, 10)}.csv`,
                )
              }
            >
              <Download className="mr-1 h-4 w-4" /> Export CSV
            </Button>
          </div>

          <Card>
            <CardContent className="p-0">
              <Table className="border-collapse border-2 border-slate-300 w-full" wrapperClassName="max-h-[calc(100vh-250px)]">
                <TableHeader className="sticky top-0 bg-slate-100 z-10 shadow-2xs border-b-2 border-slate-300">
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="border-2 border-slate-300 text-xs font-bold text-slate-600 px-4 py-3">Receive Date</TableHead>
                    <TableHead className="border-2 border-slate-300 text-xs font-bold text-slate-600 px-4 py-3">Client Name</TableHead>
                    <TableHead className="border-2 border-slate-300 text-xs font-bold text-slate-600 px-4 py-3">Phone</TableHead>
                    <TableHead className="border-2 border-slate-300 text-xs font-bold text-slate-600 px-4 py-3">Product</TableHead>
                    <TableHead className="border-2 border-slate-300 text-xs font-bold text-slate-600 px-4 py-3">Price Category</TableHead>
                    <TableHead className="border-2 border-slate-300 text-xs font-bold text-slate-600 px-4 py-3 text-right">Qty</TableHead>
                    <TableHead className="border-2 border-slate-300 text-xs font-bold text-slate-600 px-4 py-3">Batch</TableHead>
                    <TableHead className="border-2 border-slate-300 text-xs font-bold text-slate-600 px-4 py-3">Link / Type</TableHead>
                    <TableHead className="border-2 border-slate-300 text-xs font-bold text-slate-600 px-4 py-3">Notes</TableHead>
                    <TableHead className="border-2 border-slate-300 text-xs font-bold text-slate-600 px-4 py-3 text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {paginatedReturnGroups.length === 0 ? (
                    <TableRow><TableCell colSpan={10} className="border-2 border-slate-300 text-center text-muted-foreground py-8">No sales returns found</TableCell></TableRow>
                  ) : paginatedReturnGroups.map(group => (
                    <TableRow key={group.groupKey} className="hover:bg-slate-50/40">
                      <TableCell className="border-2 border-slate-300 px-4 py-3 text-sm text-slate-700 font-medium whitespace-nowrap align-top">
                        {group.receiveDate ? formatLocalDate(group.receiveDate) : "-"}
                      </TableCell>
                      <TableCell className="border-2 border-slate-300 px-4 py-3 text-sm min-w-[150px] max-w-[220px] break-words align-top">
                        {renderCustomer(group.clientName)}
                        {(group.items.length > 1 || group.cancelledQty > 0) && (
                          <div className="text-[11px] font-semibold text-slate-500 mt-1">
                            {group.items.length} {group.items.length === 1 ? "product" : "products"} &bull;{" "}
                            {group.cancelledQty > 0
                              ? `Active: ${group.activeQty} Qty \u2022 Cancelled: ${group.cancelledQty} Qty \u2022 Total: ${group.totalQty} Qty`
                              : `Active: ${group.activeQty} Qty \u2022 Total: ${group.totalQty} Qty`}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="border-2 border-slate-300 px-4 py-3 text-sm text-slate-700 align-top">
                        {group.clientPhone || "-"}
                      </TableCell>
                      <TableCell className="border-2 border-slate-300 px-4 py-3 text-sm text-slate-900 font-semibold align-top">
                        <div className="space-y-1">
                          {group.items.map((item) => (
                            <div key={item.id} className="border-b border-slate-100 last:border-0 pb-1 min-h-[36px] flex items-center">
                              {item.productName}
                            </div>
                          ))}
                        </div>
                      </TableCell>
                      <TableCell className="border-2 border-slate-300 px-4 py-3 text-sm text-slate-700 align-top">
                        {group.priceCategory || "-"}
                      </TableCell>
                      <TableCell className="border-2 border-slate-300 px-4 py-3 text-sm text-right font-bold text-slate-800 align-top">
                        <div className="space-y-1">
                          {group.items.map((item) => {
                            const isRowCancelled = Boolean(item.isCancelled || item.status === "Cancelled");
                            return (
                              <div
                                key={item.id}
                                className={`border-b border-slate-100 last:border-0 pb-1 min-h-[36px] flex items-center justify-end ${
                                  isRowCancelled ? "line-through text-slate-400 font-normal" : ""
                                }`}
                              >
                                {item.quantity}
                              </div>
                            );
                          })}
                        </div>
                      </TableCell>
                      <TableCell className="border-2 border-slate-300 px-4 py-3 text-sm text-slate-700 align-top">
                        <div className="space-y-1">
                          {group.items.map((item) => (
                            <div key={item.id} className="border-b border-slate-100 last:border-0 pb-1 min-h-[36px] flex items-center">
                              {item.batchNo || "-"}
                            </div>
                          ))}
                        </div>
                      </TableCell>
                      <TableCell className="border-2 border-slate-300 px-4 py-3 text-xs whitespace-nowrap align-top">
                        <div className="space-y-1">
                          {group.items.map((item) => {
                            const isRowCancelled = Boolean(item.isCancelled || item.status === "Cancelled");
                            return (
                              <div key={item.id} className="border-b border-slate-100 last:border-0 pb-1 min-h-[36px] flex flex-col justify-center gap-0.5">
                                {isRowCancelled ? (
                                  <div className="flex flex-col gap-0.5">
                                    <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 font-semibold w-fit">
                                      Cancelled {item.returnType === "sales_linked" ? `(${item.challanNo || "Linked"})` : "(Independent)"}
                                    </span>
                                    {(item.cancelledAt || item.cancelNotes) && (
                                      <span className="text-[11px] text-slate-500 whitespace-normal">
                                        {item.cancelledAt ? formatLocalDate(String(item.cancelledAt).slice(0, 10)) : ""}
                                        {item.cancelledAt && item.cancelNotes ? " • " : ""}
                                        {item.cancelNotes || ""}
                                      </span>
                                    )}
                                  </div>
                                ) : item.returnType === "sales_linked" ? (
                                  <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 font-semibold w-fit">
                                    Linked: {item.challanNo || item.challanId?.slice(0, 8) || "Sale"}
                                  </span>
                                ) : item.returnType === "legacy_unallocated" ? (
                                  <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 font-semibold w-fit">
                                    Unallocated (Legacy)
                                  </span>
                                ) : Number(item.allocatedQty || 0) > 0 ? (
                                  <div className="flex flex-col gap-0.5">
                                    <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800 font-semibold w-fit">
                                      {(item.remainingIndependentQty ?? 0) > 0
                                        ? `Partial: ${item.allocatedQty} Allocated / ${item.remainingIndependentQty} Indep`
                                        : `Allocated (${item.allocatedQty})`}
                                    </span>
                                    {item.allocations && item.allocations.length > 0 && (
                                      <span className="text-[11px] text-slate-600">
                                        {item.allocations
                                          .map((a) => `${a.challanNo}: ${a.allocatedQty}`)
                                          .join(", ")}
                                      </span>
                                    )}
                                  </div>
                                ) : (
                                  <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 font-medium w-fit">
                                    Independent
                                  </span>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </TableCell>
                      <TableCell className="border-2 border-slate-300 px-4 py-3 text-sm text-slate-700 max-w-[200px] align-top">
                        <div className="space-y-1">
                          {group.items.map((item) => (
                            <div key={item.id} className="border-b border-slate-100 last:border-0 pb-1 min-h-[36px] flex items-center truncate" title={item.cancelNotes || item.notes}>
                              {item.cancelNotes ? `${item.notes ? `${item.notes} | ` : ""}Cancel: ${item.cancelNotes}` : (item.notes || "-")}
                            </div>
                          ))}
                        </div>
                      </TableCell>
                      <TableCell className="border-2 border-slate-300 px-4 py-3 text-right align-top">
                        <div className="space-y-1">
                          {group.items.map((item) => {
                            const isRowCancelled = Boolean(item.isCancelled || item.status === "Cancelled");
                            return (
                              <div key={item.id} className="border-b border-slate-100 last:border-0 pb-1 min-h-[36px] flex items-center justify-end gap-1">
                                {!isRowCancelled ? (
                                  <>
                                    {item.returnType === "independent" &&
                                      (item.remainingIndependentQty ?? item.quantity) > 0 && (
                                        <Button
                                          variant="ghost"
                                          size="icon"
                                          className="h-8 w-8 text-indigo-600 hover:bg-indigo-50"
                                          onClick={() => handleOpenAllocate(item)}
                                          title="Allocate Independent Return to Order / Challan"
                                        >
                                          <Link2 className="h-4 w-4" />
                                        </Button>
                                      )}
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      className="h-8 w-8 text-blue-600"
                                      onClick={() => {
                                        editKeyRef.current = null;
                                        setEditingOriginalReturn({ ...item });
                                        setEditingReturn({ ...item });
                                      }}
                                      title={item.returnType === "legacy_unallocated" ? "Resolve Historical Return" : "Edit Return"}
                                    >
                                      <Pencil className="h-4 w-4" />
                                    </Button>
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      className="h-8 w-8 text-rose-600 hover:bg-rose-50"
                                      onClick={() => handleOpenCancel(item)}
                                      title="Cancel Return"
                                    >
                                      <Ban className="h-4 w-4" />
                                    </Button>
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      className="h-8 w-8 text-destructive"
                                      onClick={() => handleDelete(item.id)}
                                      title="Delete Return"
                                    >
                                      <Trash2 className="h-4 w-4" />
                                    </Button>
                                  </>
                                ) : (
                                  <span className="text-[11px] font-medium text-slate-400 italic pr-1">
                                    Cancelled
                                  </span>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {filteredReturnGroups.length > 0 && (
                <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-between p-3 border-t bg-slate-50 text-xs gap-2 no-print shadow-xs">
                  <span className="text-muted-foreground">
                    Showing <strong>{(returnPage - 1) * returnPageSize + 1}</strong> to{" "}
                    <strong>{Math.min(returnPage * returnPageSize, filteredReturnGroups.length)}</strong> of{" "}
                    <strong>{filteredReturnGroups.length}</strong> return entries ({filteredReturns.length} items)
                  </span>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 px-3"
                      onClick={() => setReturnPage((p) => Math.max(1, p - 1))}
                      disabled={returnPage <= 1}
                    >
                      Previous
                    </Button>
                    <span className="font-semibold text-slate-700 min-w-[70px] text-center">
                      Page {returnPage} of {totalReturnPages}
                    </span>
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-8 px-3"
                      onClick={() => setReturnPage((p) => Math.min(totalReturnPages, p + 1))}
                      disabled={returnPage >= totalReturnPages}
                    >
                      Next
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <Dialog
        open={Boolean(editingReturn)}
        onOpenChange={(open) => {
          if (!open && !isEditSubmitting) {
            setEditingReturn(null);
            setEditingOriginalReturn(null);
            editKeyRef.current = null;
          }
        }}
      >
        {editingReturn && (() => {
          const isLegacyOrig =
            editingOriginalReturn?.returnType === "legacy_unallocated" &&
            !editingOriginalReturn?.challanId;
          const origLinkedCh = editingOriginalReturn?.challanId
            ? challans.find((c) => c.id === editingOriginalReturn.challanId)
            : null;
          const isLockedCancelledLinked = Boolean(
            !isLegacyOrig &&
            editingOriginalReturn?.returnType === "sales_linked" &&
            origLinkedCh?.isCancelled,
          );
          const hasExistingAllocations = Number(editingOriginalReturn?.allocatedQty || 0) > 0;
          const anyAllocChallanCancelled = Boolean(
            editingOriginalReturn?.allocations?.some((a) => a.challanCancelled),
          );
          const selectedEditChallan = editingReturn.challanId
            ? challans.find((c) => c.id === editingReturn.challanId)
            : null;
          const isQuantityFrozen =
            isLockedCancelledLinked ||
            anyAllocChallanCancelled ||
            Boolean(isLegacyOrig && selectedEditChallan?.isCancelled);
          const eligibleEditChallans = challans.filter((c) => {
            const clientMatches =
              !editingReturn.clientName ||
              (c.customer || "").trim().toLowerCase() ===
                editingReturn.clientName.trim().toLowerCase();
            if (!clientMatches) return false;
            if (isLegacyOrig) {
              const prodMatches =
                (c.product || "").trim().toLowerCase() ===
                (editingOriginalReturn?.productName || "").trim().toLowerCase();
              const batchMatches =
                (c.batchNo || "0").trim().toLowerCase() ===
                (editingOriginalReturn?.batchNo || "0").trim().toLowerCase();
              return prodMatches && batchMatches;
            }
            return !c.isCancelled || c.id === editingOriginalReturn?.challanId;
          });

          return (
            <DialogContent className="max-w-md max-h-[85vh] overflow-y-auto">
              <DialogHeader>
                <DialogTitle>
                  {isLegacyOrig ? "Resolve Historical Sales Return" : "Edit Sales Return"}
                </DialogTitle>
                <DialogDescription className="text-xs">
                  {isLegacyOrig
                    ? "Associate this unallocated historical return with its original challan (metadata only, without changing stock) or classify as Independent."
                    : isLockedCancelledLinked
                      ? `Linked challan ${origLinkedCh?.challanNo || ""} is already cancelled; link and quantity are locked.`
                      : "Update sales return details or link."}
                </DialogDescription>
              </DialogHeader>
              {isLegacyOrig && (
                <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                  Historical Resolution Mode: cancelled matching challans appear below for attribution only. Linking preserves existing stock and ledger history.
                </div>
              )}
              <div className="grid grid-cols-2 gap-3 py-2 text-left">
                <div className="grid gap-1">
                  <Label className="text-xs">Client Name</Label>
                  <Input
                    value={editingReturn.clientName || ''}
                    onChange={e => setEditingReturn({ ...editingReturn, clientName: e.target.value })}
                    disabled={isLegacyOrig || isLockedCancelledLinked || hasExistingAllocations}
                    className="h-8 text-xs"
                  />
                </div>
                <div className="grid gap-1">
                  <Label className="text-xs">Client Phone</Label>
                  <Input
                    value={editingReturn.clientPhone || ''}
                    onChange={e => setEditingReturn({ ...editingReturn, clientPhone: e.target.value })}
                    className="h-8 text-xs"
                  />
                </div>
                <div className="grid gap-1">
                  <Label className="text-xs">Price Category</Label>
                  <Select
                    value={editingReturn.priceCategory || 'Regular'}
                    onValueChange={val => setEditingReturn({ ...editingReturn, priceCategory: val })}
                  >
                    <SelectTrigger className="h-8 text-xs"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      {PRICE_CATEGORIES.map(c => <SelectItem key={c} value={c}>{c}</SelectItem>)}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-1">
                  <Label className="text-xs">Receive Date</Label>
                  <Input
                    type="date"
                    value={editingReturn.receiveDate ? editingReturn.receiveDate.slice(0, 10) : ''}
                    onChange={e => setEditingReturn({ ...editingReturn, receiveDate: e.target.value })}
                    className="h-8 text-xs"
                  />
                </div>
                <div className="grid gap-1 col-span-2">
                  <Label className="text-xs">Product Name</Label>
                  <Input
                    value={editingReturn.productName || ''}
                    disabled
                    readOnly
                    className="h-8 text-xs bg-slate-50 text-slate-700"
                  />
                </div>
                <div className="grid gap-1">
                  <Label className="text-xs">Batch No</Label>
                  <Input
                    value={editingReturn.batchNo || '0'}
                    disabled
                    readOnly
                    className="h-8 text-xs bg-slate-50 text-slate-700"
                  />
                </div>
                <div className="grid gap-1">
                  <Label className="text-xs">Quantity</Label>
                  <Input
                    type="number"
                    min={hasExistingAllocations ? Number(editingOriginalReturn?.allocatedQty || 1) : 1}
                    value={editingReturn.quantity || ''}
                    onChange={e => setEditingReturn({ ...editingReturn, quantity: Number(e.target.value) })}
                    disabled={isQuantityFrozen}
                    className="h-8 text-xs"
                  />
                </div>
                <div className="col-span-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px] text-slate-600">
                  Product and batch are locked on existing returns. To change the product or batch, cancel this return and create a new return.
                </div>
                <div className="grid gap-1 col-span-2">
                  <Label className="text-xs">Return Workflow</Label>
                  <Select
                    disabled={isLockedCancelledLinked || hasExistingAllocations}
                    value={editingReturn.returnType === "sales_linked" ? "sales_linked" : "independent"}
                    onValueChange={(val: "sales_linked" | "independent") =>
                      setEditingReturn({
                        ...editingReturn,
                        returnType: val,
                        ...(val === "independent" ? { challanId: null, salesId: null, challanNo: null } : {}),
                      })
                    }
                  >
                    <SelectTrigger className="h-8 text-xs"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="sales_linked" className="text-xs">Sales / Challan Return (Linked)</SelectItem>
                      <SelectItem value="independent" className="text-xs">Independent Stock Return</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                {editingReturn.returnType === "sales_linked" && (
                  <div className="grid gap-1 col-span-2">
                    <Label className="text-xs">
                      {isLegacyOrig ? "Historical Delivery Challan" : "Linked Delivery Challan"}
                    </Label>
                    <Select
                      disabled={isLockedCancelledLinked}
                      value={editingReturn.challanId || ""}
                      onValueChange={(chId) => {
                        const ch = challans.find((c) => c.id === chId);
                        if (ch) {
                          setEditingReturn({
                            ...editingReturn,
                            challanId: ch.id,
                            salesId: ch.salesId,
                            challanNo: ch.challanNo,
                            productName: ch.product,
                            batchNo: ch.batchNo || "0",
                          });
                        }
                      }}
                    >
                      <SelectTrigger className="h-8 text-xs"><SelectValue placeholder="Select challan..." /></SelectTrigger>
                      <SelectContent>
                        {eligibleEditChallans.map((ch) => (
                          <SelectItem key={ch.id} value={ch.id} className="text-xs">
                            {ch.isCancelled ? "[Cancelled] " : ""}
                            {ch.challanNo} | {ch.product} (B: {ch.batchNo || "0"}, Qty: {ch.quantity}
                            {ch.isCancelled ? `, Restored: ${ch.restoredQty ?? ch.quantity}` : ""})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
                <div className="grid gap-1 col-span-2">
                  <Label className="text-xs">Notes</Label>
                  <Input
                    value={editingReturn.notes || ''}
                    onChange={e => setEditingReturn({ ...editingReturn, notes: e.target.value })}
                    className="h-8 text-xs"
                  />
                </div>
              </div>
              <DialogFooter>
                <Button onClick={handleEditSave} disabled={isEditSubmitting} size="sm">
                  {isEditSubmitting ? "Saving..." : "Save Changes"}
                </Button>
              </DialogFooter>
            </DialogContent>
          );
        })()}
      </Dialog>

      <Dialog
        open={Boolean(cancellingReturn)}
        onOpenChange={(open) => {
          if (!open && !isCancelling) {
            setCancellingReturn(null);
            setCancelNotes("");
          }
        }}
      >
        {cancellingReturn && (
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-rose-700">
                <Ban className="h-5 w-5" /> Cancel Sales Return
              </DialogTitle>
              <DialogDescription className="text-xs">
                Cancelling reverses this return&apos;s stock addition with a compensating OUT movement and keeps the cancelled return record visible for audit history.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3 py-1 text-xs">
              <div className="rounded-md border border-slate-200 bg-slate-50 p-3 space-y-1.5">
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Client:</span>
                  <span className="font-semibold text-slate-900">{cancellingReturn.clientName}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Product:</span>
                  <span className="font-semibold text-slate-900">{cancellingReturn.productName}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Batch:</span>
                  <span className="font-semibold text-slate-900">{cancellingReturn.batchNo || "0"}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Quantity to Reverse:</span>
                  <span className="font-bold text-rose-700">{cancellingReturn.quantity}</span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-slate-500">Return Type:</span>
                  <span className="font-semibold text-slate-900">
                    {cancellingReturn.returnType === "sales_linked"
                      ? `Sales-Linked${cancellingReturn.challanNo ? ` (${cancellingReturn.challanNo})` : ""}`
                      : cancellingReturn.returnType === "legacy_unallocated"
                        ? "Unallocated (Legacy)"
                        : "Independent Stock Return"}
                  </span>
                </div>
              </div>
              <div className="grid gap-1">
                <Label className="text-xs">Cancellation Date</Label>
                <Input
                  type="date"
                  value={cancelDate}
                  onChange={(e) => setCancelDate(e.target.value)}
                  disabled={isCancelling}
                  className="h-8 text-xs"
                />
              </div>
              <div className="grid gap-1">
                <Label className="text-xs">Reason / Notes (Optional)</Label>
                <Input
                  value={cancelNotes}
                  onChange={(e) => setCancelNotes(e.target.value)}
                  placeholder="e.g. Wrong product selected"
                  disabled={isCancelling}
                  className="h-8 text-xs"
                />
              </div>
            </div>
            <DialogFooter className="gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setCancellingReturn(null);
                  setCancelNotes("");
                }}
                disabled={isCancelling}
              >
                Keep Return
              </Button>
              <Button
                variant="destructive"
                size="sm"
                onClick={handleConfirmCancelReturn}
                disabled={isCancelling}
              >
                {isCancelling ? "Cancelling..." : "Confirm Cancel Return"}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>

      <Dialog
        open={Boolean(allocatingReturn)}
        onOpenChange={(open) => {
          if (!open && !isAllocating) setAllocatingReturn(null);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-indigo-700">
              <Link2 className="h-5 w-5" /> Allocate Independent Return
            </DialogTitle>
            <DialogDescription className="text-xs">
              Link part or all of this independent return to its original Sales Order and CH/P challan without creating duplicate stock movements.
            </DialogDescription>
          </DialogHeader>
          {allocatingReturn && (() => {
            const remReturn =
              allocatingReturn.remainingIndependentQty ?? allocatingReturn.quantity;
            const selectedOrd = allocEligibleOrders.find(
              (o) => o.orderNo === allocOrderNo,
            );
            const selectedCh = selectedOrd?.challans.find(
              (c) => c.id === allocChallanId,
            );
            const maxChallanRem = selectedCh
              ? Math.max(0, Number(selectedCh.quantity || 0) - Number(selectedCh.returnedQty || 0))
              : remReturn;
            const maxAllocatable = Math.min(remReturn, maxChallanRem);
            return (
              <div className="space-y-3 text-xs">
                <div className="rounded-md border bg-slate-50 p-3 space-y-1">
                  <div>
                    <span className="text-slate-500">Product / Batch: </span>
                    <span className="font-semibold text-slate-900">
                      {allocatingReturn.productName} (Batch: {allocatingReturn.batchNo || "0"})
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500">Client / Date: </span>
                    <span className="font-semibold text-slate-900">
                      {allocatingReturn.clientName} &bull; {allocatingReturn.receiveDate?.slice(0, 10)}
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500">Available to Allocate: </span>
                    <span className="font-bold text-indigo-700">
                      {remReturn} of {allocatingReturn.quantity} unit(s)
                    </span>
                  </div>
                </div>

                <div className="grid gap-1.5">
                  <Label className="text-xs">Original Sales Order *</Label>
                  <Select
                    value={allocOrderNo}
                    onValueChange={(ord) => {
                      setAllocOrderNo(ord);
                      const grp = allocEligibleOrders.find((o) => o.orderNo === ord);
                      const firstCh = grp?.challans[0];
                      setAllocChallanId(firstCh?.id || "");
                      if (firstCh) {
                        const chRem = Math.max(
                          0,
                          Number(firstCh.quantity || 0) - Number(firstCh.returnedQty || 0),
                        );
                        setAllocQty(Math.min(remReturn, chRem));
                      }
                    }}
                  >
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue placeholder="Select original sales order..." />
                    </SelectTrigger>
                    <SelectContent>
                      {allocEligibleOrders.length === 0 ? (
                        <div className="px-3 py-2 text-xs text-muted-foreground">
                          No active CH/P challans match this exact product and batch.
                        </div>
                      ) : (
                        allocEligibleOrders.map((ord) => (
                          <SelectItem key={ord.orderNo} value={ord.orderNo} className="text-xs">
                            {ord.orderNo} — {ord.customer} ({ord.challans.length} challan(s))
                          </SelectItem>
                        ))
                      )}
                    </SelectContent>
                  </Select>
                </div>

                <div className="grid gap-1.5">
                  <Label className="text-xs">Original CH / P Challan *</Label>
                  <Select
                    value={allocChallanId}
                    disabled={!selectedOrd}
                    onValueChange={(chId) => {
                      setAllocChallanId(chId);
                      const ch = selectedOrd?.challans.find((c) => c.id === chId);
                      if (ch) {
                        const chRem = Math.max(
                          0,
                          Number(ch.quantity || 0) - Number(ch.returnedQty || 0),
                        );
                        setAllocQty(Math.min(remReturn, chRem));
                      }
                    }}
                  >
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue placeholder="Select CH / P challan..." />
                    </SelectTrigger>
                    <SelectContent>
                      {(selectedOrd?.challans || []).map((ch) => {
                        const chRem = Math.max(
                          0,
                          Number(ch.quantity || 0) - Number(ch.returnedQty || 0),
                        );
                        return (
                          <SelectItem key={ch.id} value={ch.id} className="text-xs">
                            {ch.challanNo} [{ch.status}] — Eligible: {chRem}/{ch.quantity}
                          </SelectItem>
                        );
                      })}
                    </SelectContent>
                  </Select>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div className="grid gap-1.5">
                    <Label className="text-xs">Allocate Quantity *</Label>
                    <Input
                      type="number"
                      min={1}
                      max={maxAllocatable}
                      value={allocQty || ""}
                      onChange={(e) => setAllocQty(Math.floor(Number(e.target.value) || 0))}
                      className="h-8 text-xs"
                    />
                    <span className="text-[11px] text-slate-500">
                      Remaining independent after save: {Math.max(0, remReturn - Math.max(0, allocQty || 0))}
                    </span>
                  </div>
                  <div className="grid gap-1.5">
                    <Label className="text-xs">Allocation Notes</Label>
                    <Input
                      value={allocNotes}
                      onChange={(e) => setAllocNotes(e.target.value)}
                      placeholder="Optional note..."
                      className="h-8 text-xs"
                    />
                  </div>
                </div>
              </div>
            );
          })()}
          <DialogFooter className="gap-2 sm:gap-0">
            <Button
              type="button"
              variant="outline"
              onClick={() => setAllocatingReturn(null)}
              disabled={isAllocating}
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={handleConfirmAllocate}
              disabled={isAllocating || !allocChallanId || allocQty <= 0}
            >
              {isAllocating ? "Allocating..." : "Confirm Allocation"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
