import { useState, useMemo, useEffect, useCallback, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { addSale, addSaleBulk, addClient, getBatches, getClients, getSales, getChallans, getRecentBatchUpdateProducts, addHold, cancelHold, updateHoldGroup, updateSale, deleteSale, deleteChallanGroup, exportCSV, confirmSale, deliverSale, updateChallanGroup, updateDeliveredOrderGroup, updateOrderGroup, Sale, Client, StockBatch, Challan, generateWhatsAppLink, getLocalDateString } from "@/lib/store";
import { CancelOrderDialog } from "@/components/CancelOrderDialog";
import { Hand } from "lucide-react";

import { printElement } from "@/lib/print";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { format } from "date-fns";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";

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

const getBatchStatusInfo = (b?: StockBatch) => {
  if (!b) return null;
  if (b.isCancelled) {
    return {
      label: 'Dead Stock',
      bgClass: 'bg-red-200 text-red-950 border-red-400',
      badgeClass: 'text-[10px] font-bold text-white bg-red-600 px-1.5 py-0.5 rounded shadow-xs tracking-wide',
      rowClass: 'bg-red-100/90 border-red-300 text-red-950',
      inputClass: 'bg-red-100 border-red-400 text-red-950 focus-visible:ring-red-500 font-bold',
      sugClass: 'bg-red-100 hover:bg-red-200 text-red-950 border-red-200',
      activeSugClass: 'bg-red-200 text-red-950 ring-2 ring-red-400 border-red-300 font-bold',
      textColor: 'text-red-900 font-bold',
    };
  }
  if (b.isNil) {
    return {
      label: 'Not next Folder',
      bgClass: 'bg-blue-200 text-blue-950 border-blue-400',
      badgeClass: 'text-[10px] font-bold text-white bg-blue-600 px-1.5 py-0.5 rounded shadow-xs tracking-wide',
      rowClass: 'bg-blue-100/90 border-blue-300 text-blue-950',
      inputClass: 'bg-blue-100 border-blue-400 text-blue-950 focus-visible:ring-blue-500 font-bold',
      sugClass: 'bg-blue-100 hover:bg-blue-200 text-blue-950 border-blue-200',
      activeSugClass: 'bg-blue-200 text-blue-950 ring-2 ring-blue-400 border-blue-300 font-bold',
      textColor: 'text-blue-900 font-bold',
    };
  }
  if (b.isDeadStock) {
    return {
      label: 'Nil',
      bgClass: 'bg-slate-300 text-slate-900 border-slate-400',
      badgeClass: 'text-[10px] font-bold text-white bg-slate-700 px-1.5 py-0.5 rounded shadow-xs tracking-wide',
      rowClass: 'bg-slate-200/90 border-slate-300 text-slate-900',
      inputClass: 'bg-slate-200 border-slate-400 text-slate-900 focus-visible:ring-slate-500 font-bold',
      sugClass: 'bg-slate-200 hover:bg-slate-300 text-slate-900 border-slate-300',
      activeSugClass: 'bg-slate-300 text-slate-900 ring-2 ring-slate-500 border-slate-400 font-bold',
      textColor: 'text-slate-950 font-bold',
    };
  }
  return null;
};
import { Download, Printer, MessageCircle, Plus, Trash2, Pencil, CheckCircle2, Truck, Calendar as CalendarIcon, X, Check, Loader2, Ban } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter, DialogTrigger } from "@/components/ui/dialog";

const PRICE_CATEGORIES = ['Regular', 'Premium', 'Only Cash'];

interface SaleItem {
  id?: string;
  salesId?: string;
  mergedIds?: string[];
  mergedSalesIds?: string[];
  productName: string;
  quantity: number;
  stockCategory: 'Available' | 'Display' | 'Damage';
  batchNo?: string;
  isProductSelected?: boolean;
}

const defaultItem: SaleItem = { productName: '', quantity: 0, stockCategory: 'Available', isProductSelected: false };

const parseLocalDate = (dateStr: string) => {
  if (!dateStr) return new Date();
  const [year, month, day] = dateStr.split('-').map(Number);
  if (isNaN(year) || isNaN(month) || isNaN(day)) return new Date();
  return new Date(year, month - 1, day);
};

export default function SalesPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const [activeTab, setActiveTab] = useState('new');
  const [editingChallanNumber, setEditingChallanNumber] = useState<string | null>(null);
  const [isEditingOrder, setIsEditingOrder] = useState(false);
  const [editingOrderNumber, setEditingOrderNumber] = useState<string | null>(null);
  const [editingOrderStatus, setEditingOrderStatus] = useState<string | null>(null);
  const [originalOrderSalesIds, setOriginalOrderSalesIds] = useState<string[]>([]);
  const [removedOrderSalesIds, setRemovedOrderSalesIds] = useState<string[]>([]);
  const [originalChallanIds, setOriginalChallanIds] = useState<string[]>([]);
  const [removedChallanIds, setRemovedChallanIds] = useState<string[]>([]);
  const [isEditingDeliveredOrder, setIsEditingDeliveredOrder] = useState(false);
  const [isEditingHold, setIsEditingHold] = useState(false);
  const [editingHoldId, setEditingHoldId] = useState<string | null>(null);
  const [returnTo, setReturnTo] = useState<string | null>(null);
  const [clientName, setClientName] = useState('');
  const [clientPhone, setClientPhone] = useState('');
  const [priceCategory, setPriceCategory] = useState('Regular');
  const [orderDate, setOrderDate] = useState(getLocalDateString());
  const [narration, setNarration] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const status = 'Pending';
  const [items, setItems] = useState<SaleItem[]>([{ ...defaultItem }]);
  const [activeSuggestionIndex, setActiveSuggestionIndex] = useState<number | null>(null);
  const [selectedSuggestionIndex, setSelectedSuggestionIndex] = useState<number>(-1);
  const [sales, setSales] = useState<Sale[]>([]);
  const [salesLoaded, setSalesLoaded] = useState(false);
  const [challans, setChallans] = useState<Challan[]>([]);
  const [challansLoaded, setChallansLoaded] = useState(false);
  const [salesLoadError, setSalesLoadError] = useState<string | null>(null);
  const initializedNavEditKeyRef = useRef<string | null>(null);
  const [allBatches, setAllBatches] = useState<StockBatch[]>([]);
  const [recentUpdatedProductIds, setRecentUpdatedProductIds] = useState<Set<string>>(new Set());
  const [recentUpdatedProductNames, setRecentUpdatedProductNames] = useState<Set<string>>(new Set());
  const [editingSale, setEditingSale] = useState<any>(null);
  const [cancelOrderTarget, setCancelOrderTarget] = useState<{
    orderNo: string;
    id: string;
    customer: string;
    items: Sale[];
  } | null>(null);
  const productInputsRef = useRef<(HTMLInputElement | null)[]>([]);
  const orderDateRef = useRef<HTMLButtonElement>(null);
  const clientInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (items.length > 1) {
      const lastIndex = items.length - 1;
      const timer = setTimeout(() => {
        const lastInput = productInputsRef.current[lastIndex];
        if (lastInput && !lastInput.value) {
          lastInput.focus();
        }
      }, 50);
      return () => clearTimeout(timer);
    }
  }, [items.length]);
  const [isCalendarOpen, setIsCalendarOpen] = useState(false);
  const [productFilter, setProductFilter] = useState('');
  const [historyPage, setHistoryPage] = useState(1);
  const historyPageSize = 25;
  const [showClientSuggestions, setShowClientSuggestions] = useState(false);
  const [selectedClientId, setSelectedClientId] = useState<string | null>(null);
  const [allClients, setAllClients] = useState<Client[]>([]);
  const suggestionContainerRef = useRef<HTMLDivElement>(null);
  const [selectedClientIndex, setSelectedClientIndex] = useState<number>(-1);
  const { toast } = useToast();
  const clientContainerRef = useRef<HTMLDivElement>(null);

  const scrollToSelected = (containerRef: React.RefObject<HTMLDivElement>, index: number) => {
    if (index >= 0 && containerRef.current) {
      const activeElement = containerRef.current.children[index] as HTMLElement;
      if (activeElement) {
        activeElement.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }
  };

  useEffect(() => scrollToSelected(clientContainerRef, selectedClientIndex), [selectedClientIndex]);

  const refreshSales = useCallback(
    () =>
      getSales()
        .then((rows) => {
          setSales(rows);
          setSalesLoaded(true);
          setSalesLoadError(null);
          return rows;
        })
        .catch((err) => {
          setSalesLoadError(err?.message || "Failed to load sales orders");
          return [] as Sale[];
        }),
    [],
  );
  const refreshBatches = useCallback(() => getBatches().then(setAllBatches).catch(() => [] as StockBatch[]), []);
  const refreshClients = useCallback(() => getClients().then(setAllClients).catch(() => [] as Client[]), []);
  const refreshChallans = useCallback(
    () =>
      getChallans()
        .then((rows) => {
          setChallans(rows);
          setChallansLoaded(true);
          return rows;
        })
        .catch((err) => {
          setSalesLoadError((prev) => prev || err?.message || "Failed to load challans");
          return [] as Challan[];
        }),
    [],
  );
  const refreshRecentBatchUpdates = useCallback(() => {
    getRecentBatchUpdateProducts()
      .then((res) => {
        setRecentUpdatedProductIds(new Set(res.productIds || []));
        setRecentUpdatedProductNames(
          new Set((res.productNames || []).map((n) => n.toLowerCase().trim())),
        );
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    refreshRecentBatchUpdates();
    const handleStockUpdate = () => refreshRecentBatchUpdates();
    window.addEventListener("erp-stock-updated", handleStockUpdate);
    return () => window.removeEventListener("erp-stock-updated", handleStockUpdate);
  }, [refreshRecentBatchUpdates]);

  useEffect(() => {
    const state = location.state as any;
    if (!state) {
      initializedNavEditKeyRef.current = null;
      return;
    }

    const navKey = state.editHold
      ? `hold:${state.editHold.id}`
      : state.editDeliveredOrder
        ? `delivered:${state.editDeliveredOrder.challanNumber}`
        : state.editOrder
          ? `order:${state.editOrder.orderNo}`
          : state.editChallan
            ? `challan:${state.editChallan.challanNumber}`
            : null;

    if (!navKey) return;
    if (initializedNavEditKeyRef.current === navKey) return;

    if (state.editHold) {
      const { editHold } = state;
      initializedNavEditKeyRef.current = navKey;
      setIsEditingHold(true);
      setIsEditingOrder(false);
      setEditingOrderNumber(null);
      setIsEditingDeliveredOrder(false);
      setEditingHoldId(editHold.id);
      setEditingChallanNumber(null);
      setClientName(editHold.clientName || '');
      setClientPhone(editHold.clientPhone || '');
      setPriceCategory(editHold.category || 'Regular');
      setOrderDate(editHold.orderDate || getLocalDateString());
      setNarration(editHold.notes || '');
      if (editHold.items && editHold.items.length > 0) {
        setItems(
          editHold.items.map((it: any) => ({
            id: it.id,
            productName: it.productName || it.product || '',
            quantity: Number(it.quantity || 0),
            stockCategory: it.stockCategory || 'Available',
            batchNo: it.batchNo || '0',
            isProductSelected: true,
          }))
        );
      }
      setReturnTo(editHold.returnTo || '/holds');
      setActiveTab('new');

      if (allClients.length > 0 && editHold.clientName) {
        const matching = allClients.find(
          (c) => c.name.toLowerCase().trim() === editHold.clientName.toLowerCase().trim()
        );
        if (matching) setSelectedClientId(matching.id);
      }

      window.history.replaceState({}, document.title);

      setTimeout(() => {
        if (clientInputRef.current) {
          clientInputRef.current.focus();
          clientInputRef.current.select();
        }
      }, 100);
      return;
    }

    if (state.editDeliveredOrder) {
      if (salesLoadError) {
        initializedNavEditKeyRef.current = navKey;
        toast({
          title: "Failed to load delivered order data",
          description: salesLoadError,
          variant: "destructive",
        });
        window.history.replaceState({}, document.title);
        return;
      }
      if (!salesLoaded || !challansLoaded) return;

      const { editDeliveredOrder } = state;
      initializedNavEditKeyRef.current = navKey;
      setIsEditingDeliveredOrder(true);
      setIsEditingOrder(false);
      setEditingOrderNumber(null);
      setIsEditingHold(false);
      setEditingHoldId(null);
      setClientName(editDeliveredOrder.customer || '');
      setClientPhone(editDeliveredOrder.clientPhone || '');
      setPriceCategory(editDeliveredOrder.category || 'Regular');
      setOrderDate(editDeliveredOrder.orderDate || getLocalDateString());
      setNarration(editDeliveredOrder.notes || '');

      const baseItems: SaleItem[] =
        editDeliveredOrder.items && editDeliveredOrder.items.length > 0
          ? editDeliveredOrder.items.map((it: any) => ({
              id: it.id,
              salesId: it.salesId,
              productName: it.productName || it.product || '',
              quantity: Number(it.quantity || 0),
              stockCategory: it.stockCategory || 'Available',
              batchNo: it.batchNo || '0',
              isProductSelected: true,
            }))
          : [];
      const siblingDelivered = editDeliveredOrder.challanNumber
        ? challans.filter(
            (c) =>
              c.challanNo === editDeliveredOrder.challanNumber &&
              !c.isCancelled &&
              c.status === 'Delivered',
          )
        : [];
      const mergedItems: SaleItem[] = [...baseItems];
      for (const ch of siblingDelivered) {
        if (!mergedItems.some((m) => m.id === ch.id)) {
          mergedItems.push({
            id: ch.id,
            salesId: ch.salesId,
            productName: ch.product,
            quantity: Number(ch.quantity || 0),
            stockCategory: (ch.stockCategory as SaleItem['stockCategory']) || 'Available',
            batchNo: ch.batchNo || '0',
            isProductSelected: true,
          });
        }
      }

      if (mergedItems.length > 0) {
        setItems(mergedItems);
      }
      setEditingChallanNumber(editDeliveredOrder.challanNumber);
      setOriginalChallanIds(
        Array.from(
          new Set(
            [
              ...(editDeliveredOrder.originalChallanIds || []),
              ...mergedItems.map((it) => it.id),
            ].filter(Boolean) as string[],
          ),
        ),
      );
      setRemovedChallanIds([]);
      setOriginalOrderSalesIds([]);
      setRemovedOrderSalesIds([]);
      setReturnTo(editDeliveredOrder.returnTo || '/delivered-orders');
      setActiveTab('new');

      if (allClients.length > 0 && editDeliveredOrder.customer) {
        const matching = allClients.find(
          (c) => c.name.toLowerCase().trim() === editDeliveredOrder.customer.toLowerCase().trim()
        );
        if (matching) setSelectedClientId(matching.id);
      }

      window.history.replaceState({}, document.title);

      setTimeout(() => {
        if (clientInputRef.current) {
          clientInputRef.current.focus();
          clientInputRef.current.select();
        }
      }, 100);
      return;
    }

    if (state.editOrder) {
      if (salesLoadError) {
        initializedNavEditKeyRef.current = navKey;
        toast({
          title: "Failed to load complete order",
          description: salesLoadError,
          variant: "destructive",
        });
        window.history.replaceState({}, document.title);
        return;
      }
      if (!salesLoaded) return;

      const { editOrder } = state;
      initializedNavEditKeyRef.current = navKey;
      setIsEditingOrder(true);
      setEditingOrderNumber(editOrder.orderNo);
      setEditingOrderStatus(editOrder.status || null);
      setIsEditingDeliveredOrder(false);
      setIsEditingHold(false);
      setEditingHoldId(null);
      setEditingChallanNumber(null);
      setClientName(editOrder.customer || '');
      setClientPhone(editOrder.clientPhone || '');
      setPriceCategory(editOrder.category || 'Regular');
      setOrderDate(editOrder.orderDate || getLocalDateString());
      setNarration(editOrder.notes || '');
      const initialItems: SaleItem[] = editOrder.items && editOrder.items.length > 0
        ? editOrder.items.map((it: any) => ({
            id: it.id,
            salesId: it.salesId,
            productName: it.productName || it.product || '',
            quantity: Number(it.quantity || 0),
            stockCategory: it.stockCategory || 'Available',
            batchNo: it.batchNo || '',
            isProductSelected: true,
          }))
        : [];
      const siblingSales = editOrder.orderNo && sales.length > 0
        ? sales.filter((s) => s.orderNo === editOrder.orderNo && s.status !== 'Cancelled')
        : [];
      const mergedItems: SaleItem[] = [...initialItems];
      for (const s of siblingSales) {
        if (!mergedItems.some((m) => m.salesId === s.id || m.id === s.id)) {
          mergedItems.push({
            id: s.id,
            salesId: s.id,
            productName: s.product,
            quantity: Number(s.orderedQty || 0),
            stockCategory: (s.stockCategory as SaleItem['stockCategory']) || 'Available',
            batchNo: s.batchNo || '',
            isProductSelected: true,
          });
        }
      }
      if (mergedItems.length > 0) {
        setItems(mergedItems);
      }
      setOriginalOrderSalesIds(
        Array.from(
          new Set(
            [
              ...(editOrder.originalSalesIds || []),
              ...mergedItems.map((it) => it.salesId || it.id),
            ].filter(Boolean) as string[],
          ),
        ),
      );
      setRemovedOrderSalesIds([]);
      setOriginalChallanIds([]);
      setRemovedChallanIds([]);
      setReturnTo(editOrder.returnTo || '/pending-orders');
      setActiveTab('new');

      if (allClients.length > 0 && editOrder.customer) {
        const matching = allClients.find(
          (c) => c.name.toLowerCase().trim() === editOrder.customer.toLowerCase().trim()
        );
        if (matching) setSelectedClientId(matching.id);
      }

      window.history.replaceState({}, document.title);

      setTimeout(() => {
        if (clientInputRef.current) {
          clientInputRef.current.focus();
          clientInputRef.current.select();
        }
      }, 100);
      return;
    }

    if (state.editChallan) {
      if (salesLoadError) {
        initializedNavEditKeyRef.current = navKey;
        toast({
          title: "Failed to load complete challan",
          description: salesLoadError,
          variant: "destructive",
        });
        window.history.replaceState({}, document.title);
        return;
      }
      if (!salesLoaded || !challansLoaded) return;

      const { editChallan } = state;
      initializedNavEditKeyRef.current = navKey;
      setIsEditingOrder(false);
      setEditingOrderNumber(null);
      setIsEditingDeliveredOrder(false);
      setIsEditingHold(false);
      setEditingHoldId(null);
      setClientName(editChallan.customer || '');
      setClientPhone(editChallan.clientPhone || '');
      setPriceCategory(editChallan.category || 'Regular');
      setOrderDate(editChallan.orderDate || getLocalDateString());
      setNarration(editChallan.notes || '');

      const baseItems: SaleItem[] = editChallan.items && editChallan.items.length > 0
        ? editChallan.items.map((it: any) => ({
            id: it.id,
            salesId: it.salesId,
            productName: it.productName || it.product || '',
            quantity: Number(it.quantity || 0),
            stockCategory: it.stockCategory || 'Available',
            batchNo: it.batchNo || '',
            isProductSelected: true,
          }))
        : [];
      const siblingChallans = editChallan.challanNumber
        ? challans.filter(
            (c) => c.challanNo === editChallan.challanNumber && !c.isCancelled,
          )
        : [];
      const mergedItems: SaleItem[] = [...baseItems];
      for (const ch of siblingChallans) {
        if (!mergedItems.some((m) => m.id === ch.id)) {
          const itemSale = sales.find((s) => s.id === ch.salesId);
          mergedItems.push({
            id: ch.id,
            salesId: ch.salesId,
            productName: ch.product,
            quantity: itemSale ? Number(itemSale.orderedQty || 0) : Number(ch.quantity || 0),
            stockCategory: (ch.stockCategory as SaleItem['stockCategory']) || 'Available',
            batchNo: ch.batchNo || '',
            isProductSelected: true,
          });
        }
      }
      if (mergedItems.length > 0) {
        setItems(mergedItems);
      }
      setEditingChallanNumber(editChallan.challanNumber);
      setOriginalChallanIds(
        Array.from(
          new Set(
            [
              ...(editChallan.originalChallanIds || []),
              ...mergedItems.map((it) => it.id),
            ].filter(Boolean) as string[],
          ),
        ),
      );
      setRemovedChallanIds([]);
      setOriginalOrderSalesIds(
        Array.from(
          new Set(
            [
              ...(editChallan.originalSalesIds || []),
              ...mergedItems.map((it) => it.salesId),
            ].filter(Boolean) as string[],
          ),
        ),
      );
      setRemovedOrderSalesIds([]);
      setReturnTo(editChallan.returnTo || '/challans');
      setActiveTab('new');

      if (allClients.length > 0 && editChallan.customer) {
        const matching = allClients.find(
          (c) => c.name.toLowerCase().trim() === editChallan.customer.toLowerCase().trim()
        );
        if (matching) setSelectedClientId(matching.id);
      }

      window.history.replaceState({}, document.title);

      setTimeout(() => {
        if (clientInputRef.current) {
          clientInputRef.current.focus();
          clientInputRef.current.select();
        }
      }, 100);
    }
  }, [location.state, allClients, sales, salesLoaded, challans, challansLoaded, salesLoadError, toast]);

  useEffect(() => {
    if (clientName && !selectedClientId && allClients.length > 0) {
      const matching = allClients.find(
        (c) => c.name.toLowerCase().trim() === clientName.toLowerCase().trim()
      );
      if (matching) setSelectedClientId(matching.id);
    }
  }, [allClients, clientName, selectedClientId]);
 
  useEffect(() => {
    refreshSales();
    refreshBatches();
    refreshClients();
    refreshChallans();

    const handleStockUpdate = () => {
      refreshSales();
      refreshBatches();
      refreshClients();
      refreshChallans();
    };

    window.addEventListener("erp-stock-updated", handleStockUpdate);
    return () => window.removeEventListener("erp-stock-updated", handleStockUpdate);
  }, [refreshSales, refreshBatches, refreshClients, refreshChallans]);

  const uniqueClients = useMemo(() => {
    return allClients.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  }, [allClients]);

  const filteredClients = useMemo(() => {
    const q = clientName.toLowerCase().trim();
    if (!q) return uniqueClients;
    return uniqueClients.filter(c =>
      (c.name || '').toLowerCase().includes(q) ||
      (c.phone || '').toLowerCase().includes(q) ||
      (c.priceCategory || '').toLowerCase().includes(q)
    );
  }, [uniqueClients, clientName]);

  const productCategoryMap = useMemo(() => {
    const map = new Map<string, string>();
    allBatches.forEach(b => {
      if (b.productName && b.category) {
        map.set(b.productName.toLowerCase(), b.category);
      }
    });
    return map;
  }, [allBatches]);

  const batchesByProductMap = useMemo(() => {
    const map = new Map<string, StockBatch[]>();
    allBatches.forEach(b => {
      const key = (b.productName || '').trim();
      if (!map.has(key)) {
        map.set(key, []);
      }
      map.get(key)!.push(b);
    });
    return map;
  }, [allBatches]);

  const isEligibleForHold = useMemo(() => {
    if (isEditingDeliveredOrder) return false;
    if (editingHoldId || isEditingHold) return false;

    if (editingOrderStatus === "Delivered" || editingOrderStatus === "Cancelled") {
      return false;
    }

    if (isEditingOrder && editingOrderNumber) {
      const relatedSales = sales.filter((s) => s.orderNo === editingOrderNumber);
      if (relatedSales.length > 0) {
        const allCancelled = relatedSales.every((s) => s.status === "Cancelled");
        const allDelivered = relatedSales.every(
          (s) => s.status === "Delivered" || (Number(s.pendingQty) === 0 && Number(s.deliveredQty) > 0)
        );
        if (allCancelled || allDelivered) return false;
      }
      return true;
    }

    if (editingChallanNumber) {
      return !isEditingDeliveredOrder;
    }

    return false;
  }, [
    isEditingDeliveredOrder,
    editingHoldId,
    isEditingHold,
    editingOrderStatus,
    isEditingOrder,
    editingOrderNumber,
    sales,
    editingChallanNumber,
  ]);

  // Group ALL sales by orderNo FIRST so product filters never hide sibling items from an order.
  const allGroupedSales = useMemo(() => {
    const groups: Record<string, Sale[]> = {};
    sales.forEach(s => {
      if (!groups[s.orderNo]) groups[s.orderNo] = [];
      groups[s.orderNo].push(s);
    });
    return Object.entries(groups)
      .map(([orderNo, groupItems]) => {
        const sortedItems = [...groupItems].sort((a, b) =>
          String(a.createdAt || "").localeCompare(String(b.createdAt || "")),
        );
        const totalDelivered = sortedItems.reduce((sum, i) => sum + (Number(i.deliveredQty) || 0), 0);
        const totalPending = sortedItems.reduce((sum, i) => sum + (Number(i.pendingQty) || 0), 0);
        const totalCancelled = sortedItems.reduce((sum, i) => sum + (Number(i.cancelledQty) || 0), 0);
        const allCancelled = sortedItems.every(i => i.status === 'Cancelled');

        let status = sortedItems[0].status;
        if (allCancelled) {
          status = 'Cancelled';
        } else if (totalDelivered > 0 && totalPending === 0 && totalCancelled === 0) {
          status = 'Delivered';
        } else if (totalDelivered > 0 && (totalPending > 0 || totalCancelled > 0)) {
          status = 'Partial';
        } else if (sortedItems.some(i => i.status === 'Partial')) {
          status = 'Partial';
        } else if (sortedItems.some(i => i.status === 'Confirmed')) {
          status = 'Confirmed';
        } else if (sortedItems.some(i => i.status === 'Pending')) {
          status = 'Pending';
        }

        return {
          orderNo,
          customer: sortedItems[0].customer,
          clientPhone: sortedItems[0].clientPhone,
          orderDate: sortedItems[0].orderDate,
          status,
          id: sortedItems[0].id,
          items: sortedItems,
        };
      })
      .sort((a, b) => new Date(b.orderDate).getTime() - new Date(a.orderDate).getTime());
  }, [sales]);

  const groupedSales = useMemo(() => {
    const f = productFilter.toLowerCase().trim();
    if (!f) return allGroupedSales;
    return allGroupedSales.filter((group) => {
      if (
        (group.customer || '').toLowerCase().includes(f) ||
        (group.orderNo || '').toLowerCase().includes(f)
      ) {
        return true;
      }
      return group.items.some((s) => {
        const prodCat = productCategoryMap.get((s.product || '').toLowerCase()) || '';
        return (
          (s.product || '').toLowerCase().includes(f) ||
          (s.category || '').toLowerCase().includes(f) ||
          prodCat.toLowerCase().includes(f)
        );
      });
    });
  }, [allGroupedSales, productFilter, productCategoryMap]);

  const filteredSales = useMemo(() => {
    const f = productFilter.toLowerCase().trim();
    if (!f) {
      return [...sales].sort((a, b) => new Date(b.orderDate).getTime() - new Date(a.orderDate).getTime());
    }
    return sales.filter(s => {
      const prodCat = productCategoryMap.get((s.product || '').toLowerCase()) || '';
      return (
        (s.customer || '').toLowerCase().includes(f) || 
        (s.product || '').toLowerCase().includes(f) ||
        (s.category || '').toLowerCase().includes(f) ||
        (s.orderNo || '').toLowerCase().includes(f) ||
        prodCat.toLowerCase().includes(f)
      );
    }).sort((a, b) => new Date(b.orderDate).getTime() - new Date(a.orderDate).getTime());
  }, [sales, productFilter, productCategoryMap]);

  useEffect(() => {
    setHistoryPage(1);
  }, [productFilter]);

  const totalHistoryPages = Math.max(1, Math.ceil(groupedSales.length / historyPageSize));

  const paginatedGroupedSales = useMemo(() => {
    const start = (historyPage - 1) * historyPageSize;
    return groupedSales.slice(start, start + historyPageSize);
  }, [groupedSales, historyPage, historyPageSize]);

  useEffect(() => scrollToSelected(suggestionContainerRef, selectedSuggestionIndex), [selectedSuggestionIndex]);
  
  useEffect(() => {
    if (selectedSuggestionIndex >= 0 && suggestionContainerRef.current) {
      const activeElement = suggestionContainerRef.current.children[selectedSuggestionIndex] as HTMLElement;
      if (activeElement) {
        activeElement.scrollIntoView({
          behavior: 'smooth',
          block: 'nearest',
        });
      }
    }
  }, [selectedSuggestionIndex]);

  const addItem = useCallback(() => {
    setItems(prev => {
      const nextIdx = prev.length;
      setTimeout(() => {
        const el = productInputsRef.current[nextIdx];
        if (el) {
          el.focus();
        } else {
          setTimeout(() => {
            productInputsRef.current[nextIdx]?.focus();
          }, 50);
        }
      }, 50);
      return [...prev, { ...defaultItem }];
    });
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === '+' && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
        e.preventDefault();
        addItem();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [addItem]);

  const removeItem = (index: number) => {
    const targetItem = items[index];
    if (isEditingOrder || editingChallanNumber) {
      if (items.length <= 1) {
        toast({
          title: "Cannot Remove Last Item",
          description: "An order must retain at least one product item.",
          variant: "destructive",
        });
        return;
      }

      const matchingSale = sales.find(
        (s) => s.id === (targetItem?.salesId || targetItem?.id),
      );
      if (matchingSale && Number(matchingSale.deliveredQty || 0) > 0) {
        toast({
          title: "Cannot Remove Delivered Product",
          description: `"${targetItem?.productName || matchingSale.product}" already has delivered quantities and cannot be removed.`,
          variant: "destructive",
        });
        return;
      }

      if (targetItem?.salesId || targetItem?.id) {
        const label = targetItem.productName || "this product";
        const ok = window.confirm(
          `Remove "${label}" from ${editingOrderNumber || editingChallanNumber}?`,
        );
        if (!ok) return;

        if (isEditingOrder && targetItem.salesId) {
          setRemovedOrderSalesIds((prev) =>
            prev.includes(targetItem.salesId!) ? prev : [...prev, targetItem.salesId!],
          );
        } else if (editingChallanNumber) {
          if (targetItem.id) {
            setRemovedChallanIds((prev) =>
              prev.includes(targetItem.id!) ? prev : [...prev, targetItem.id!],
            );
          }
          if (targetItem.salesId) {
            setRemovedOrderSalesIds((prev) =>
              prev.includes(targetItem.salesId!) ? prev : [...prev, targetItem.salesId!],
            );
          }
        }
      }
    }

    if (items.length > 1) {
      setItems(items.filter((_, i) => i !== index));
      const targetIndex = Math.max(0, index - 1);
      setTimeout(() => {
        productInputsRef.current[targetIndex]?.focus();
      }, 50);
    } else {
      setItems([{ ...defaultItem }]);
      setTimeout(() => {
        productInputsRef.current[0]?.focus();
      }, 50);
    }
  };

  const updateItem = (index: number, updates: Partial<SaleItem>) => {
    setItems(prevItems => {
      const newItems = [...prevItems];
      newItems[index] = { ...newItems[index], ...updates };
      return newItems;
    });
  };

  const getSuggestionsList = useCallback((query: string) => {
    const q = query.toLowerCase().trim();
    // Exclude inactive products/batches from sales product input suggestions
    const activeBatches = allBatches.filter(
      b => !b.status || b.status.toLowerCase() !== 'inactive'
    );
    if (!q) {
      const sorted = [...activeBatches].sort((a, b) => (b.availableQty || 0) - (a.availableQty || 0));
      const list: { batch: StockBatch; category: 'Available' | 'Display' | 'Damage'; label: string }[] = [];
      for (const b of sorted) {
        list.push({ batch: b, category: 'Available', label: 'Available' });
        if ((b.displayQty || 0) > 0) {
          list.push({ batch: b, category: 'Display', label: 'Display' });
        }
        if ((b.damageQty || 0) > 0) {
          list.push({ batch: b, category: 'Damage', label: 'Damage' });
        }
        if (list.length >= 50) break;
      }
      return list;
    }

    const tokens = q.split(/\s+/).filter(Boolean);
    const qCompact = q.replace(/\s+/g, '');

    // Search strictly based on product name
    const scoredBatches: { batch: StockBatch; score: number }[] = [];

    for (const b of activeBatches) {
      const prodName = (b.productName || '').toLowerCase().trim();
      if (!prodName) continue;

      const prodNameCompact = prodName.replace(/\s+/g, '');

      let score = -1;
      if (prodName === q || prodNameCompact === qCompact) {
        score = 0; // Exact match
      } else if (prodName.startsWith(q) || prodNameCompact.startsWith(qCompact)) {
        score = 1; // Starts with query
      } else if (prodName.includes(q)) {
        score = 2; // Contains full query string
      } else if (tokens.every(token => prodName.includes(token))) {
        score = 3; // Contains all query tokens
      } else if (prodNameCompact.includes(qCompact)) {
        score = 4; // Contains query ignoring whitespace
      }

      if (score >= 0) {
        scoredBatches.push({ batch: b, score });
      }
    }

    scoredBatches.sort((a, b) => {
      if (a.score !== b.score) {
        return a.score - b.score;
      }
      return (b.batch.availableQty || 0) - (a.batch.availableQty || 0);
    });

    const list: { batch: StockBatch; category: 'Available' | 'Display' | 'Damage'; label: string }[] = [];
    for (const item of scoredBatches) {
      const b = item.batch;
      list.push({ batch: b, category: 'Available', label: 'Available' });
      if ((b.displayQty || 0) > 0) {
        list.push({ batch: b, category: 'Display', label: 'Display' });
      }
      if ((b.damageQty || 0) > 0) {
        list.push({ batch: b, category: 'Damage', label: 'Damage' });
      }
      if (list.length >= 60) break;
    }
    return list;
  }, [allBatches]);

  const handleDelete = async (group: any) => {
    const password = window.prompt("Please enter admin password to delete entire order:");
    if (password !== 'admin') {
      if (password !== null) toast({ title: "Incorrect password", variant: "destructive" });
      return;
    }
    if (window.confirm(`Delete order ${group.orderNo}? Associated items and challans will also be deleted.`)) {
      try {
        await Promise.all(group.items.map((item: any) => deleteSale(item.id)));
        refreshSales();
        toast({ title: "Order deleted successfully" });
      } catch (err: any) {
        toast({ title: "Failed to delete order", description: err.message, variant: "destructive" });
      }
    }
  };

  const handleEditSave = async () => {
    if (!editingSale) return;
    try {
      await Promise.all(editingSale.items.map((item: any) => {
        return updateSale(item.id, {
          customer: editingSale.customer,
          clientPhone: editingSale.clientPhone,
          orderedQty: item.orderedQty,
          status: editingSale.status,
          remarks: item.remarks,
        });
      }));
      refreshSales();
      window.dispatchEvent(new CustomEvent('erp-stock-updated'));
      setEditingSale(null);
      toast({ title: "Order updated successfully" });
    } catch (err: any) {
      toast({ title: "Update Failed", description: err.message || "Failed to update order", variant: "destructive" });
    }
  };

  const handleConfirmSale = async (group: any) => {
    if (!window.confirm(`Mark order ${group.orderNo} as Confirmed?`)) return;
    try {
      await Promise.all(group.items.map((item: any) => confirmSale(item.id)));
      refreshSales();
      window.dispatchEvent(new CustomEvent('erp-stock-updated'));
      toast({ title: 'Order Confirmed', description: 'All items and associated challans confirmed.' });
    } catch (err: any) {
      toast({ title: 'Failed to confirm order', description: err.message, variant: 'destructive' });
    }
  };

  const handleDeliverSale = async (group: any) => {
    if (!window.confirm(`Deliver order ${group.orderNo}?`)) return;
    try {
      await Promise.all(group.items.map((item: any) => deliverSale(item.id)));
      refreshSales();
      window.dispatchEvent(new CustomEvent('erp-stock-updated'));
      toast({ title: 'Order Delivered', description: 'Order moved to Delivered Orders.' });
    } catch (err: any) {
      toast({ title: 'Delivery Failed', description: err.message, variant: 'destructive' });
    }
  };

  const mergeDuplicateSalesItems = <
    T extends {
      productName?: string;
      batchNo?: string;
      stockCategory?: string;
      quantity?: string | number;
      id?: string;
      salesId?: string;
      mergedIds?: string[];
      mergedSalesIds?: string[];
      damageQty?: number;
    },
  >(
    itemsList: T[],
  ) => {
    const map = new Map<string, T>();
    let hadDuplicates = false;
    for (const item of itemsList) {
      const pName = (item.productName || '').trim().toLowerCase();
      const batch = (item.batchNo || '0').trim().toLowerCase();
      const stockCat = (item.stockCategory || 'Available').trim().toLowerCase();
      const key = `${pName}||${batch}||${stockCat}`;
      const incomingIds = Array.from(
        new Set(
          [
            ...(item.id ? [String(item.id)] : []),
            ...(Array.isArray(item.mergedIds) ? item.mergedIds.map(String) : []),
          ].filter(Boolean),
        ),
      );
      const incomingSalesIds = Array.from(
        new Set(
          [
            ...(item.salesId ? [String(item.salesId)] : []),
            ...(Array.isArray(item.mergedSalesIds) ? item.mergedSalesIds.map(String) : []),
          ].filter(Boolean),
        ),
      );

      if (map.has(key)) {
        hadDuplicates = true;
        const existing = map.get(key)!;
        const totalQty = Number(existing.quantity || 0) + Number(item.quantity || 0);
        existing.quantity = totalQty.toString();
        const combinedIds = Array.from(
          new Set(
            [
              ...(existing.id ? [String(existing.id)] : []),
              ...(Array.isArray(existing.mergedIds) ? existing.mergedIds : []),
              ...incomingIds,
            ].filter(Boolean),
          ),
        );
        const combinedSalesIds = Array.from(
          new Set(
            [
              ...(existing.salesId ? [String(existing.salesId)] : []),
              ...(Array.isArray(existing.mergedSalesIds) ? existing.mergedSalesIds : []),
              ...incomingSalesIds,
            ].filter(Boolean),
          ),
        );
        existing.mergedIds = combinedIds;
        existing.mergedSalesIds = combinedSalesIds;
        if (!existing.id && combinedIds.length > 0) existing.id = combinedIds[0];
        if (!existing.salesId && combinedSalesIds.length > 0) existing.salesId = combinedSalesIds[0];
      } else {
        map.set(key, {
          ...item,
          mergedIds: incomingIds,
          mergedSalesIds: incomingSalesIds,
        });
      }
    }
    return { merged: Array.from(map.values()), hadDuplicates };
  };

  const handleSubmit = async () => {
    if (isSubmitting) return;
    if (!clientName) {
      toast({ title: "Please enter client name", variant: "destructive" }); return;
    }

    const selectedClient = selectedClientId
      ? uniqueClients.find(c => c.id === selectedClientId)
      : filteredClients.find(c => c.name === clientName);
    if (!selectedClient) {
      toast({ title: "Please select an existing client from the suggestions", variant: "destructive" }); return;
    }

    if (items.length === 0) {
      toast({ title: "Please add at least one product", variant: "destructive" }); return;
    }

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item.productName || !item.productName.trim()) {
        toast({ title: "Product Missing", description: `Please select a product for row #${i + 1}.`, variant: "destructive" }); return;
      }
      const q = Number(item.quantity);
      if (!item.quantity || isNaN(q) || q <= 0) {
        toast({ title: "Invalid Quantity", description: `Quantity must be greater than 0 for "${item.productName}".`, variant: "destructive" }); return;
      }
      if (!item.batchNo) {
        toast({ title: "Batch Missing", description: `Please select a batch for "${item.productName}".`, variant: "destructive" }); return;
      }
      const matchingBatch = allBatches.find(
        b => b.productName?.toLowerCase().trim() === item.productName.toLowerCase().trim() &&
             (item.batchNo ? b.batchNumber === item.batchNo : true)
      );
      if (matchingBatch?.status?.toLowerCase() === 'inactive') {
        toast({ title: "Inactive Product", description: `"${item.productName}" is marked as inactive and cannot be sold.`, variant: "destructive" });
        return;
      }
    }

    const valueCategory = 'Standard';

    setIsSubmitting(true);
    try {
      if (isEditingHold && editingHoldId) {
        await cancelHold(editingHoldId);
      }

      const { merged: normalizedItems, hadDuplicates } = mergeDuplicateSalesItems(items);
      if (hadDuplicates) {
        toast({
          title: "Duplicate products merged",
          description: "Lines with the same product, batch, and stock category were combined into one.",
        });
      }

      await addSaleBulk({
        customer: clientName,
        clientPhone,
        orderDate,
        status,
        remarks: narration,
        category: priceCategory,
        items: normalizedItems.map(item => ({
          productName: item.productName,
          quantity: Number(item.quantity),
          batchNo: item.batchNo,
          stockCategory: item.stockCategory,
          damageQty: item.stockCategory === 'Damage' ? Number(item.quantity) : 0,
        }))
      });

      toast({ 
        title: isEditingHold ? "Sale recorded from Hold!" : "Sale recorded!", 
        description: "Stock deducted and/or pending order created." 
      });
      window.dispatchEvent(new CustomEvent("erp-stock-updated"));
      
      const dest = isEditingHold ? (returnTo || '/holds') : null;

      // Reset form
      setClientName('');
      setClientPhone('');
      setItems([{ ...defaultItem }]);
      setNarration('');
      setSelectedClientId(null);
      setIsEditingHold(false);
      setEditingHoldId(null);
      setReturnTo(null);

      if (dest) {
        navigate(dest);
      } else {
        refreshSales();
        refreshClients();
        refreshRecentBatchUpdates();
      }
    } catch (err: any) {
      toast({ title: "Error", description: err.message || "Failed to record sale", variant: "destructive" });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleHold = async () => {
    if (isSubmitting) return;

    if ((isEditingOrder || editingChallanNumber) && !isEligibleForHold) {
      toast({
        title: "Not Eligible",
        description: "Delivered or cancelled orders cannot be moved to Hold.",
        variant: "destructive",
      });
      return;
    }

    if (!clientName) {
      toast({ title: "Please enter client name", variant: "destructive" }); return;
    }

    const selectedClient = selectedClientId
      ? uniqueClients.find(c => c.id === selectedClientId)
      : filteredClients.find(c => c.name.toLowerCase().trim() === clientName.toLowerCase().trim());
    if (!selectedClient) {
      toast({ title: "Please select an existing client from the suggestions", variant: "destructive" }); return;
    }

    if (items.length === 0) {
      toast({ title: "Please add at least one product", variant: "destructive" }); return;
    }

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item.productName || !item.productName.trim()) {
        toast({ title: "Product Missing", description: `Please select a product for row #${i + 1}.`, variant: "destructive" }); return;
      }
      const q = Number(item.quantity);
      if (!item.quantity || isNaN(q) || q <= 0) {
        toast({ title: "Invalid Quantity", description: `Quantity must be greater than 0 for "${item.productName}".`, variant: "destructive" }); return;
      }
      if (!item.batchNo) {
        toast({ title: "Batch Missing", description: `Please select a batch for "${item.productName}".`, variant: "destructive" }); return;
      }
    }

    if (editingOrderNumber || editingChallanNumber) {
      const orderRef = editingOrderNumber || editingChallanNumber;
      if (!window.confirm(`Are you sure you want to move order ${orderRef} to Hold? It will be moved to the Holds section.`)) {
        return;
      }
    }

    setIsSubmitting(true);
    try {
      const { merged: normalizedItems, hadDuplicates } = mergeDuplicateSalesItems(items);
      if (hadDuplicates) {
        toast({
          title: "Duplicate products merged",
          description: "Lines with the same product, batch, and stock category were combined into one.",
        });
      }

      if (isEditingHold && editingHoldId) {
        await updateHoldGroup({
          holdIds: editingHoldId,
          clientName,
          clientPhone,
          category: priceCategory,
          holdDate: orderDate,
          items: normalizedItems.map((item) => ({
            productName: item.productName,
            quantity: Number(item.quantity),
            batchNo: item.batchNo || "",
          })),
        });
      } else {
        if (editingOrderNumber || editingChallanNumber) {
          const targetRef = editingOrderNumber || editingChallanNumber;
          // Collect all sales IDs for this order/challan
          const associatedSalesIds = Array.from(
            new Set(
              items
                .map((it) => it.salesId)
                .concat(
                  sales
                    .filter(
                      (s) =>
                        s.orderNo === targetRef ||
                        (editingOrderNumber && s.orderNo === editingOrderNumber) ||
                        (editingChallanNumber && s.orderNo === editingChallanNumber)
                    )
                    .map((s) => s.id)
                )
                .filter(Boolean) as string[]
            )
          );

          for (const sId of associatedSalesIds) {
            await deleteSale(sId).catch(() => {});
          }
          if (editingChallanNumber) {
            await deleteChallanGroup(editingChallanNumber).catch(() => {});
          }
        }

        for (const item of normalizedItems) {
          await addHold({
            clientName,
            clientPhone,
            productName: item.productName,
            category: priceCategory,
            quantity: Number(item.quantity),
            batchNo: item.batchNo || '',
            holdDate: orderDate
          });
        }
      }

      const orderRef = editingOrderNumber || editingChallanNumber;
      toast({
        title: isEditingHold 
          ? "Hold updated!" 
          : orderRef 
          ? "Order moved to Hold!" 
          : "Products put on hold!",
        description: isEditingHold
          ? "Hold order has been updated successfully."
          : orderRef
          ? `Order ${orderRef} has been moved to Hold successfully.`
          : undefined,
      });
      window.dispatchEvent(new CustomEvent("erp-stock-updated"));
      
      const dest = isEditingHold
        ? (returnTo || '/holds')
        : editingOrderNumber
        ? '/holds'
        : editingChallanNumber
        ? (returnTo || '/challans')
        : null;

      // Reset form
      setClientName('');
      setClientPhone('');
      setItems([{ ...defaultItem }]);
      setNarration('');
      setSelectedClientId(null);
      setIsEditingHold(false);
      setEditingHoldId(null);
      setEditingOrderNumber(null);
      setIsEditingOrder(false);
      setEditingOrderStatus(null);
      setOriginalOrderSalesIds([]);
      setRemovedOrderSalesIds([]);
      setOriginalChallanIds([]);
      setRemovedChallanIds([]);
      setEditingChallanNumber(null);
      setReturnTo(null);

      refreshSales();
      refreshClients();

      if (dest) {
        navigate(dest);
      }
    } catch (err: any) {
      toast({ title: "Hold Failed", description: err.message || "Failed to put on hold", variant: "destructive" });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSaveChallanEdit = async () => {
    if (isSubmitting) return;
    if (!clientName) {
      toast({ title: "Please enter client name", variant: "destructive" });
      return;
    }

    const selectedClient = selectedClientId
      ? uniqueClients.find((c) => c.id === selectedClientId)
      : filteredClients.find(
          (c) => c.name.toLowerCase().trim() === clientName.toLowerCase().trim()
        );
    if (!selectedClient) {
      toast({
        title: "Please select an existing client from the suggestions",
        variant: "destructive",
      });
      return;
    }

    if (items.length === 0) {
      toast({
        title: "Please add at least one product",
        variant: "destructive",
      });
      return;
    }

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item.productName || !item.productName.trim()) {
        toast({
          title: "Product Missing",
          description: `Please select a product for row #${i + 1}.`,
          variant: "destructive",
        });
        return;
      }
      const q = Number(item.quantity);
      if (!item.quantity || isNaN(q) || q <= 0) {
        toast({
          title: "Invalid Quantity",
          description: `Quantity must be greater than 0 for "${item.productName}". If you wish to remove this product, please delete the row using the trash icon.`,
          variant: "destructive",
        });
        return;
      }
      if (!item.batchNo) {
        toast({
          title: "Batch Missing",
          description: `Please select a batch for "${item.productName}".`,
          variant: "destructive",
        });
        return;
      }
    }

    setIsSubmitting(true);
    try {
      const { merged: normalizedItems, hadDuplicates } = mergeDuplicateSalesItems(items);
      if (hadDuplicates) {
        toast({
          title: "Duplicate products merged",
          description: "Lines with the same product, batch, and stock category were combined into one.",
        });
      }

      if (isEditingOrder) {
        await updateOrderGroup(editingOrderNumber!, {
          orderNo: editingOrderNumber!,
          clientName,
          clientPhone,
          date: orderDate,
          originalSalesIds: originalOrderSalesIds,
          removedSalesIds: removedOrderSalesIds,
          items: normalizedItems.map((item) => ({
            id: item.id,
            salesId: item.salesId,
            mergedIds: item.mergedIds,
            mergedSalesIds: item.mergedSalesIds,
            productName: item.productName,
            quantity: Number(item.quantity),
            batchNo: item.batchNo,
            notes: narration,
            stockCategory: item.stockCategory || "Available",
          })),
        });

        toast({
          title: "Sales Order updated!",
          description: `Changes saved for order ${editingOrderNumber}.`,
        });
        window.dispatchEvent(new CustomEvent("erp-stock-updated"));
        refreshSales();
        refreshChallans();
        refreshBatches();

        // Reset form
        initializedNavEditKeyRef.current = null;
        setClientName("");
        setClientPhone("");
        setItems([{ ...defaultItem }]);
        setNarration("");
        setSelectedClientId(null);
        setEditingOrderNumber(null);
        setIsEditingOrder(false);
        setEditingOrderStatus(null);
        setOriginalOrderSalesIds([]);
        setRemovedOrderSalesIds([]);
        setOriginalChallanIds([]);
        setRemovedChallanIds([]);

        const dest = returnTo || "/pending-orders";
        setReturnTo(null);
        if (dest === "/sales") {
          setActiveTab("history");
        }
        navigate(dest);
        return;
      }

      if (isEditingDeliveredOrder) {
        await updateDeliveredOrderGroup(editingChallanNumber!, {
          challanNumber: editingChallanNumber!,
          clientName,
          clientPhone,
          date: orderDate,
          originalChallanIds: originalChallanIds,
          removedChallanIds: removedChallanIds,
          items: normalizedItems.map((item) => ({
            id: item.id,
            salesId: item.salesId,
            mergedIds: item.mergedIds,
            mergedSalesIds: item.mergedSalesIds,
            productName: item.productName,
            quantity: Number(item.quantity),
            batchNo: item.batchNo || "0",
            notes: narration,
            stockCategory: item.stockCategory || "Available",
          })),
        });

        toast({
          title: "Delivered Order Updated!",
          description: `Product replaced and stock adjusted for ${editingChallanNumber}.`,
        });
        window.dispatchEvent(new CustomEvent("erp-stock-updated"));

        // Reset form
        initializedNavEditKeyRef.current = null;
        setClientName("");
        setClientPhone("");
        setItems([{ ...defaultItem }]);
        setNarration("");
        setSelectedClientId(null);
        setEditingChallanNumber(null);
        setIsEditingDeliveredOrder(false);
        setOriginalOrderSalesIds([]);
        setRemovedOrderSalesIds([]);
        setOriginalChallanIds([]);
        setRemovedChallanIds([]);

        const dest = returnTo || "/delivered-orders";
        setReturnTo(null);
        navigate(dest);
        return;
      }

      await updateChallanGroup(editingChallanNumber!, {
        challanNumber: editingChallanNumber!,
        clientName,
        clientPhone,
        date: orderDate,
        originalChallanIds: originalChallanIds,
        removedChallanIds: removedChallanIds,
        originalSalesIds: originalOrderSalesIds,
        removedSalesIds: removedOrderSalesIds,
        items: normalizedItems.map((item) => ({
          id: item.id,
          salesId: item.salesId,
          mergedIds: item.mergedIds,
          mergedSalesIds: item.mergedSalesIds,
          productName: item.productName,
          quantity: Number(item.quantity),
          batchNo: item.batchNo,
          notes: narration,
          stockCategory: item.stockCategory || "Available",
        })),
      });

      toast({
        title: "Order & Challan updated!",
        description: `Changes saved for ${editingChallanNumber}.`,
      });
      window.dispatchEvent(new CustomEvent("erp-stock-updated"));

      // Reset form
      initializedNavEditKeyRef.current = null;
      setClientName("");
      setClientPhone("");
      setItems([{ ...defaultItem }]);
      setNarration("");
      setSelectedClientId(null);
      setEditingChallanNumber(null);
      setIsEditingDeliveredOrder(false);
      setOriginalOrderSalesIds([]);
      setRemovedOrderSalesIds([]);
      setOriginalChallanIds([]);
      setRemovedChallanIds([]);

      const dest = returnTo || "/challans";
      setReturnTo(null);
      navigate(dest);
    } catch (err: any) {
      toast({
        title: "Update Failed",
        description: err.message || "Failed to update order",
        variant: "destructive",
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCancelEdit = () => {
    const dest = returnTo || (isEditingOrder ? "/pending-orders" : isEditingDeliveredOrder ? "/delivered-orders" : isEditingHold ? "/holds" : "/challans");
    setClientName("");
    setClientPhone("");
    setItems([{ ...defaultItem }]);
    setNarration("");
    setSelectedClientId(null);
    setEditingChallanNumber(null);
    setIsEditingOrder(false);
    setEditingOrderNumber(null);
    setEditingOrderStatus(null);
    setOriginalOrderSalesIds([]);
    setRemovedOrderSalesIds([]);
    setOriginalChallanIds([]);
    setRemovedChallanIds([]);
    setIsEditingDeliveredOrder(false);
    setIsEditingHold(false);
    setEditingHoldId(null);
    setReturnTo(null);
    if (dest === "/sales") {
      setActiveTab("history");
    }
    navigate(dest);
  };

  const handleEditFromHistory = (group: any) => {
    // Always load all active (non-cancelled) lines belonging to the parent Sales Order,
    // regardless of any search filter active in the History table.
    const fullOrderSales = sales.filter(
      (s) => s.orderNo === group.orderNo && s.status !== "Cancelled",
    );
    const itemsToLoad =
      fullOrderSales.length > 0 ? fullOrderSales : (group.items || []);

    setIsEditingOrder(true);
    setEditingOrderNumber(group.orderNo);
    setEditingOrderStatus(group.status || null);
    setIsEditingDeliveredOrder(false);
    setIsEditingHold(false);
    setEditingHoldId(null);
    setEditingChallanNumber(null);
    setClientName(group.customer || "");
    setClientPhone(group.clientPhone || "");
    setOrderDate(group.orderDate || getLocalDateString());
    const firstItem = itemsToLoad[0];
    setPriceCategory(firstItem?.category || "Regular");
    setNarration(itemsToLoad.find((i: any) => i.remarks)?.remarks || "");
    setOriginalOrderSalesIds(itemsToLoad.map((i: any) => i.id).filter(Boolean));
    setRemovedOrderSalesIds([]);
    setOriginalChallanIds([]);
    setRemovedChallanIds([]);
    setItems(
      itemsToLoad.map((i: any) => ({
        id: i.id,
        salesId: i.id,
        productName: i.product,
        quantity: i.orderedQty,
        batchNo: i.batchNo,
        stockCategory: i.stockCategory || "Available",
        isProductSelected: true,
      }))
    );
    setReturnTo("/sales");
    setActiveTab("new");
    setTimeout(() => {
      if (clientInputRef.current) {
        clientInputRef.current.focus();
        clientInputRef.current.select();
      }
    }, 100);
  };

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-bold">Sales Module</h1>
      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList>
          <TabsTrigger value="new">
            {isEditingHold ? "Edit Hold" : isEditingOrder ? "Edit Order" : editingChallanNumber ? (isEditingDeliveredOrder ? "Edit Delivered Order" : "Edit Challan") : "New Sale"}
          </TabsTrigger>
          <TabsTrigger value="history">History</TabsTrigger>
        </TabsList>
        <TabsContent value="new">
          <Card><CardContent className="space-y-6 pt-6">
            {isEditingHold ? (
              <div className="bg-amber-50 border-2 border-amber-300 rounded-lg p-3.5 flex items-center justify-between shadow-2xs">
                <div className="flex items-center gap-3">
                  <div className="h-9 w-9 rounded-full bg-amber-200 flex items-center justify-center text-amber-900 font-bold shrink-0 text-base">
                    <Hand className="h-5 w-5" />
                  </div>
                  <div>
                    <div className="font-bold text-amber-950 text-sm flex items-center gap-2">
                      <span>Editing Hold Order</span>
                      <span className="text-[11px] bg-amber-100 text-amber-900 font-semibold px-2 py-0.5 rounded border border-amber-200">
                        Hold Edit Mode
                      </span>
                    </div>
                    <div className="text-xs text-amber-800 mt-0.5">
                      Client: <span className="font-semibold">{clientName || "N/A"}</span> &bull; Edit quantity, add/remove products, or save as Hold / Sale.
                    </div>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="text-xs text-amber-900 border-amber-300 hover:bg-amber-100 h-8 gap-1.5 font-semibold"
                  onClick={handleCancelEdit}
                >
                  <X className="h-3.5 w-3.5" /> Cancel Edit
                </Button>
              </div>
            ) : editingChallanNumber && (
              isEditingDeliveredOrder ? (
                <div className="bg-amber-50 border-2 border-amber-300 rounded-lg p-3.5 flex items-center justify-between shadow-2xs">
                  <div className="flex items-center gap-3">
                    <div className="h-9 w-9 rounded-full bg-amber-200 flex items-center justify-center text-amber-900 font-bold shrink-0 text-base">
                      🚚
                    </div>
                    <div>
                      <div className="font-bold text-amber-950 text-sm flex items-center gap-2">
                        <span>Editing Delivered Order:</span>
                        <span className="font-mono bg-amber-200/90 text-amber-900 px-2 py-0.5 rounded text-xs font-bold border border-amber-300">
                          {editingChallanNumber}
                        </span>
                        <span className="text-[11px] bg-amber-100 text-amber-900 font-semibold px-2 py-0.5 rounded border border-amber-200">
                          Product Replacement Mode
                        </span>
                      </div>
                      <div className="text-xs text-amber-800 mt-0.5">
                        Client: <span className="font-semibold">{clientName || "N/A"}</span> &bull; Replace existing product or adjust quantity. Stock will be auto-updated upon saving.
                      </div>
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="text-xs text-amber-900 border-amber-300 hover:bg-amber-100 h-8 gap-1.5 font-semibold"
                    onClick={handleCancelEdit}
                  >
                    <X className="h-3.5 w-3.5" /> Cancel Edit
                  </Button>
                </div>
              ) : (
                <div className="bg-blue-50 border border-blue-200 rounded-lg p-3.5 flex items-center justify-between shadow-2xs">
                  <div className="flex items-center gap-3">
                    <div className="h-8 w-8 rounded-full bg-blue-100 flex items-center justify-center text-blue-700 font-bold shrink-0">
                      <Pencil className="h-4 w-4" />
                    </div>
                    <div>
                      <div className="font-bold text-blue-950 text-sm flex items-center gap-2">
                        <span>Editing Order / Challan:</span>
                        <span className="font-mono bg-blue-100 text-blue-800 px-2 py-0.5 rounded text-xs">
                          {editingChallanNumber}
                        </span>
                      </div>
                      <div className="text-xs text-blue-700 mt-0.5">
                        Client: <span className="font-medium">{clientName || "N/A"}</span>
                      </div>
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="text-xs text-blue-700 border-blue-300 hover:bg-blue-100 h-8 gap-1.5"
                    onClick={handleCancelEdit}
                  >
                    <X className="h-3.5 w-3.5" /> Cancel Edit
                  </Button>
                </div>
              )
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 pb-4 border-b">
              <div className="relative">
                <Label>Client Name *</Label>
                <Input 
                  ref={clientInputRef}
                  value={clientName} 
                  onChange={e => {
                    const value = e.target.value;
                    setClientName(value);
                    setShowClientSuggestions(true);
                    setSelectedClientId(null);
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
                    const filtered = filteredClients;
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      setSelectedClientIndex(prev => (prev < filtered.length - 1 ? prev + 1 : 0));
                    } else if (e.key === 'ArrowUp') {
                      e.preventDefault();
                      setSelectedClientIndex(prev => (prev > 0 ? prev - 1 : filtered.length - 1));
                    } else if (e.key === 'Enter' || e.key === 'Tab') {
                      if (showClientSuggestions && filtered.length > 0) {
                        e.preventDefault();
                        const pickIdx = selectedClientIndex >= 0 && selectedClientIndex < filtered.length ? selectedClientIndex : 0;
                        const c = filtered[pickIdx];
                        if (c) {
                          setClientName(c.name);
                          setClientPhone(c.phone);
                          if (c.priceCategory) setPriceCategory(c.priceCategory);
                          setSelectedClientId(c.id);
                          setShowClientSuggestions(false);
                          setSelectedClientIndex(-1);
                          setTimeout(() => {
                            orderDateRef.current?.focus();
                          }, 50);
                        }
                      } else if (e.key === 'Enter') {
                        e.preventDefault();
                        setShowClientSuggestions(false);
                        setSelectedClientIndex(-1);
                        setTimeout(() => {
                          orderDateRef.current?.focus();
                        }, 50);
                      }
                    } else if (e.key === 'Escape') {
                      setShowClientSuggestions(false);
                      setSelectedClientIndex(-1);
                    }
                  }}
                  placeholder="Client Name" 
                  autoComplete="off"
                />
                {showClientSuggestions && (
                  <div ref={clientContainerRef} className="absolute z-[110] w-full mt-1 bg-popover border rounded-md shadow-lg max-h-60 overflow-y-auto">
                    {filteredClients
                      .map((c, i) => (
                        <div 
                           key={c.id} 
                          className={`px-3 py-2 cursor-pointer text-sm text-popover-foreground border-b last:border-0 ${selectedClientIndex === i ? 'bg-blue-100 text-slate-950 ring-2 ring-inset ring-blue-400 border-blue-300 font-medium' : 'hover:bg-slate-100'}`}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            setClientName(c.name);
                            setClientPhone(c.phone);
                            if (c.priceCategory) setPriceCategory(c.priceCategory);
                            setSelectedClientId(c.id);
                            setShowClientSuggestions(false);
                            setTimeout(() => {
                              orderDateRef.current?.focus();
                            }, 50);
                          }}
                        >
                          <div className="font-medium">{c.name}</div>
                          <div className="text-xs text-muted-foreground flex flex-wrap gap-2">
                            <span>{c.phone || 'No phone'}</span>
                            <span>{c.priceCategory || 'No price category'}</span>
                          </div>
                        </div>
                      ))}
                    {filteredClients.length === 0 && (
                      <div className="px-3 py-2 text-sm text-muted-foreground text-center">No matching clients</div>
                    )}
                  </div>
                )}
              </div>
              <div><Label>Client Phone</Label><Input value={clientPhone} placeholder="919876543210" disabled /></div>
              <div><Label>Price Category</Label>
                <Select value={PRICE_CATEGORIES.includes(priceCategory) ? priceCategory : 'custom'} disabled>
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
                <Label>Order Date</Label>
                <Popover open={isCalendarOpen} onOpenChange={setIsCalendarOpen}>
                  <PopoverTrigger asChild>
                    <Button
                      ref={orderDateRef}
                      variant="outline"
                      className={`w-full justify-start text-left font-normal h-9 text-xs bg-background border-input ${!orderDate ? 'text-slate-400' : 'text-slate-900 font-medium'}`}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          productInputsRef.current[0]?.focus();
                        }
                      }}
                    >
                      <CalendarIcon className="mr-2 h-4 w-4 text-slate-500 shrink-0" />
                      {orderDate ? format(parseLocalDate(orderDate), "dd-MM-yyyy") : <span>Pick a date</span>}
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-auto p-0" align="start">
                    <Calendar
                      mode="single"
                      selected={orderDate ? parseLocalDate(orderDate) : undefined}
                      onSelect={(date) => {
                        if (date) {
                          setOrderDate(getLocalDateString(date));
                          setIsCalendarOpen(false);
                          setTimeout(() => {
                            productInputsRef.current[0]?.focus();
                          }, 50);
                        }
                      }}
                      initialFocus
                    />
                  </PopoverContent>
                </Popover>
              </div>
            </div>

            <div className="space-y-4 pb-48">
              <div className="flex justify-between items-center">
                <h3 className="font-semibold">Products</h3>
              </div>

              <div className="space-y-2">
                <div className="grid grid-cols-12 gap-3 px-2 py-1 font-medium text-sm text-muted-foreground border-b">
                  <div className="col-span-4">Product *</div>
                  <div className="col-span-2">Batch No</div>
                  <div className="col-span-2">Quantity *</div>
                  <div className="col-span-3">Category</div>
                  <div className="col-span-1"></div>
                </div>
                {items.map((item, index) => {
                  const productBatches = batchesByProductMap.get((item.productName || '').trim()) || [];
                  const selectedBatch = item.batchNo ? productBatches.find(b => b.batchNumber === item.batchNo) : productBatches[0];
                  const selectedStatusInfo = getBatchStatusInfo(selectedBatch);

                  return (
                    <div 
                      key={index} 
                      className={`grid grid-cols-12 gap-3 items-start relative overflow-visible px-2 py-2 border-b last:border-0 rounded transition-colors ${
                        selectedStatusInfo ? (
                          selectedBatch?.isCancelled ? 'bg-red-50/60 border-red-200' :
                          selectedBatch?.isNil ? 'bg-blue-50/60 border-blue-200' :
                          selectedBatch?.isDeadStock ? 'bg-slate-100/70 border-slate-300' : ''
                        ) : ''
                      }`}
                    >
                      <div className="col-span-4 relative min-w-0">
                        <Input
                          value={item.productName}
                          onChange={e => {
                            updateItem(index, { productName: e.target.value, batchNo: '', isProductSelected: false });
                            setActiveSuggestionIndex(index);
                          }}
                          onFocus={() => {
                            setActiveSuggestionIndex(index);
                            setSelectedSuggestionIndex(-1);
                          }}
                          onBlur={() => setTimeout(() => {
                            setActiveSuggestionIndex(null);
                            setSelectedSuggestionIndex(-1);
                          }, 200)}
                          onKeyDown={e => {
                            const sugList = getSuggestionsList(item.productName);
                            if (e.key === 'ArrowDown') {
                              e.preventDefault();
                              setSelectedSuggestionIndex(prev => (prev < sugList.length - 1 ? prev + 1 : 0));
                            } else if (e.key === 'ArrowUp') {
                              e.preventDefault();
                              setSelectedSuggestionIndex(prev => (prev > 0 ? prev - 1 : sugList.length - 1));
                            } else if (e.key === 'Enter' || e.key === 'Tab') {
                              if (activeSuggestionIndex === index && sugList.length > 0) {
                                e.preventDefault();
                                const pickIdx = selectedSuggestionIndex >= 0 && selectedSuggestionIndex < sugList.length ? selectedSuggestionIndex : 0;
                                const sug = sugList[pickIdx];
                                updateItem(index, { 
                                  productName: sug.batch.productName, 
                                  batchNo: sug.batch.batchNumber,
                                  stockCategory: sug.category,
                                  isProductSelected: true
                                });
                                setActiveSuggestionIndex(null);
                                setSelectedSuggestionIndex(-1);
                                setTimeout(() => {
                                  const qtyInput = document.getElementById(`quantity-input-${index}`);
                                  if (qtyInput) {
                                    qtyInput.focus();
                                  }
                                }, 50);
                              }
                            } else if (e.key === 'Escape') {
                              setActiveSuggestionIndex(null);
                              setSelectedSuggestionIndex(-1);
                            }
                          }}
                          ref={el => { productInputsRef.current[index] = el; }}
                          placeholder="Search product..."
                          autoComplete="off"
                          className={`w-full text-xs h-9 ${selectedStatusInfo ? selectedStatusInfo.inputClass : ''}`}
                        />
                        {activeSuggestionIndex === index && (
                          <div 
                            ref={suggestionContainerRef}
                            className="absolute left-0 right-0 top-full z-[100] mt-1 bg-popover border rounded-md shadow-lg max-h-60 overflow-y-auto min-w-[240px]"
                          >
                            {(() => {
                              const sugList = getSuggestionsList(item.productName);
                              return (
                                <>
                                  {sugList.map((sug, i) => {
                                    const { batch: b, category, label } = sug;
                                    const statusInfo = getBatchStatusInfo(b);
                                    const isSelected = selectedSuggestionIndex === i;
                                    const isRecentlyUpdated =
                                      (b.productId && recentUpdatedProductIds.has(b.productId)) ||
                                      recentUpdatedProductNames.has((b.productName || "").toLowerCase().trim());
                                    return (
                                      <div 
                                        key={`${b.id}-${category}-${i}`} 
                                        className={`px-3 py-2 cursor-pointer text-sm border-b last:border-0 transition-colors ${
                                          isSelected
                                            ? (statusInfo ? statusInfo.activeSugClass : 'bg-blue-100 text-slate-950 ring-2 ring-inset ring-blue-400 border-blue-300 font-medium')
                                            : (statusInfo ? statusInfo.sugClass : 'hover:bg-slate-100 text-popover-foreground')
                                        }`}
                                        onMouseDown={(e) => {
                                          e.preventDefault();
                                          updateItem(index, { 
                                            productName: b.productName, 
                                            batchNo: b.batchNumber,
                                            stockCategory: category,
                                            isProductSelected: true
                                          });
                                          setActiveSuggestionIndex(null);
                                          setSelectedSuggestionIndex(-1);
                                          setTimeout(() => {
                                            const qtyInput = document.getElementById(`quantity-input-${index}`);
                                            if (qtyInput) {
                                              qtyInput.focus();
                                            }
                                          }, 50);
                                        }}
                                      >
                                        <div className="flex items-center justify-between gap-1">
                                          <div className={`font-bold ${statusInfo ? statusInfo.textColor : isSelected ? 'text-blue-900' : 'text-primary'}`}>
                                            {b.productName}
                                          </div>
                                          <div className="flex items-center gap-1.5 shrink-0">
                                            {statusInfo && (
                                              <span className={statusInfo.badgeClass}>
                                                {statusInfo.label}
                                              </span>
                                            )}
                                            {b.category && (
                                              <span className="text-[10px] font-bold text-purple-700 bg-purple-50 px-1.5 py-0.5 rounded border border-purple-200 shrink-0">
                                                {b.category}
                                              </span>
                                            )}
                                          </div>
                                        </div>
                                        <div className={`text-xs mt-0.5 font-medium flex items-center flex-wrap gap-1 ${statusInfo ? 'text-slate-700' : isSelected ? 'text-slate-800' : 'text-muted-foreground'}`}>
                                          <span>Batch: <span className="font-semibold text-slate-800">{b.batchNumber}</span></span>
                                          {isRecentlyUpdated && (
                                            <>
                                              <span>|</span>
                                              <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-300">
                                                Recently Updated
                                              </span>
                                            </>
                                          )}
                                          <span>|</span>
                                          <span className="text-blue-700 font-bold bg-blue-50 px-1 rounded">{label}</span>
                                        </div>
                                        <div className={`flex flex-wrap gap-x-2 gap-y-0.5 text-xs mt-1 p-1 rounded font-medium ${
                                          statusInfo 
                                            ? 'bg-black/5 text-slate-800' 
                                            : isSelected 
                                              ? 'bg-white/80 text-slate-900 shadow-2xs' 
                                              : 'text-muted-foreground bg-muted/30'
                                        }`}>
                                          {category === 'Available' && (
                                            <span>Avail: <span className="font-bold text-slate-900">{b.availableQty}</span></span>
                                          )}
                                          {category === 'Display' && (
                                            <span>Disp: <span className="font-bold text-slate-900">{b.displayQty || 0}</span></span>
                                          )}
                                          {category === 'Damage' && (
                                            <span>Dmg: <span className="font-bold text-slate-900">{b.damageQty || 0}</span></span>
                                          )}
                                        </div>
                                      </div>
                                    );
                                  })}
                                  {sugList.length === 0 && (
                                    <div className="px-3 py-2 text-sm text-muted-foreground text-center">No matches</div>
                                  )}
                                </>
                              );
                            })()}
                          </div>
                        )}
                        {item.isProductSelected && item.productName && (
                          <div className={`text-[10px] mt-1.5 ml-0.5 flex flex-col gap-1 p-2 rounded-md border shadow-2xs ${
                            selectedStatusInfo ? selectedStatusInfo.rowClass : 'text-muted-foreground bg-blue-50/50 border-blue-100/50'
                          }`}>
                            {(() => {
                              const batch = selectedBatch;
                              const productCat = batch?.category || (item.productName ? productCategoryMap.get(item.productName.toLowerCase()) : undefined);
                              return (
                                <>
                                  <div className="flex items-center justify-between w-full font-semibold gap-2">
                                    <div className="flex items-center gap-1.5 flex-wrap">
                                      {selectedStatusInfo && (
                                        <span className={selectedStatusInfo.badgeClass}>
                                          {selectedStatusInfo.label}
                                        </span>
                                      )}
                                      {productCat && (
                                        <span className="text-purple-700 font-bold bg-purple-50 px-1.5 py-0.5 rounded border border-purple-200 shrink-0">
                                          Cat: {productCat}
                                        </span>
                                      )}
                                    </div>
                                    {batch ? (
                                      <span className={`text-right font-bold ${selectedStatusInfo ? 'text-slate-900' : 'text-blue-700'}`}>
                                        Avail: {batch.availableQty} | Disp: {batch.displayQty || 0} | Dmg: {batch.damageQty}
                                      </span>
                                    ) : null}
                                  </div>
                                  {batch?.description && (
                                    <div className="text-[11px] text-slate-800 font-medium italic bg-white/90 px-2 py-0.5 rounded border border-slate-300 text-left mt-0.5">
                                      Desc: {batch.description}
                                    </div>
                                  )}
                                </>
                              );
                            })()}
                          </div>
                        )}
                      </div>
                      <div className="col-span-2 min-w-0">
                        <Select
                          value={item.batchNo || ""}
                          onValueChange={v => {
                            updateItem(index, { batchNo: v });
                          }}
                          disabled
                        >
                          <SelectTrigger className="h-9 text-xs">
                            <SelectValue placeholder="Batch" />
                          </SelectTrigger>
                          <SelectContent>
                            {productBatches.map(b => {
                              const batchVal = b.batchNumber || "0";
                              return (
                                <SelectItem key={b.id} value={batchVal}>
                                  {batchVal} (Avail: {b.availableQty})
                                </SelectItem>
                              );
                            })}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="col-span-2 min-w-0">
                        <Input
                          id={`quantity-input-${index}`}
                          type="number"
                          value={item.quantity || ''}
                          onChange={e => updateItem(index, { quantity: +e.target.value })}
                          onKeyDown={e => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              if (index === items.length - 1) {
                                const addBtn = document.getElementById(`add-product-btn-${index}`);
                                if (addBtn) {
                                  addBtn.focus();
                                } else {
                                  addItem();
                                }
                              } else {
                                const nextInput = productInputsRef.current[index + 1];
                                if (nextInput) {
                                  nextInput.focus();
                                }
                              }
                            }
                          }}
                          placeholder="Qty"
                          className="h-9 text-xs"
                        />
                      </div>
                      <div className="col-span-3 min-w-0">
                        <Select
                          value={item.stockCategory || 'Available'}
                          disabled
                        >
                          <SelectTrigger className="h-9 text-xs font-semibold bg-muted/50 cursor-not-allowed">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="Available">Available</SelectItem>
                            <SelectItem value="Display">Display</SelectItem>
                            <SelectItem value="Damage">Damage</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="col-span-1 flex justify-end gap-1 items-center">
                        {!isEditingDeliveredOrder && index === items.length - 1 && (
                          <Button 
                            id={`add-product-btn-${index}`}
                            type="button" 
                            variant="outline" 
                            size="sm" 
                            onClick={addItem} 
                            onKeyDown={e => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                addItem();
                              }
                            }}
                            className="h-9 px-2 shrink-0 ring-offset-background focus:ring-2 focus:ring-primary focus-visible:ring-2 focus-visible:ring-primary focus:bg-primary/10 transition-all" 
                            title="Add another product"
                          >
                            <Plus className="h-3 w-3" />
                          </Button>
                        )}
                        {!isEditingDeliveredOrder && (
                          <Button 
                            type="button" 
                            variant="ghost" 
                            size="icon" 
                            className="text-destructive hover:text-destructive hover:bg-destructive/10 shrink-0 h-9 w-9 focus-visible:ring-2 focus-visible:ring-destructive" 
                            onClick={() => removeItem(index)} 
                            onKeyDown={e => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                removeItem(index);
                              }
                            }}
                            title="Delete / Clear row"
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

            <div className="flex flex-col sm:flex-row items-stretch sm:items-end justify-between gap-4 mt-6 border-t pt-4">
              <div className="w-full sm:max-w-md space-y-1.5">
                <Label htmlFor="sales-narration" className="text-xs font-semibold text-slate-700">Narration / Notes</Label>
                <div className="flex items-center gap-2">
                  <Input 
                    id="sales-narration"
                    placeholder="Enter narration / notes..." 
                    value={narration} 
                    onChange={(e) => setNarration(e.target.value)} 
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        if (narration.trim()) {
                          toast({ title: "Narration saved", description: "Narration attached to this order." });
                        }
                      }
                    }}
                    className="h-10"
                  />
                  <Button 
                    type="button"
                    variant="outline"
                    className="h-10 px-4 shrink-0 text-blue-600 border-blue-200 hover:bg-blue-50 font-semibold"
                    onClick={() => {
                      if (narration.trim()) {
                        toast({ title: "Narration saved", description: "Narration attached to this order." });
                      } else {
                        toast({ title: "Please enter narration first", variant: "destructive" });
                      }
                    }}
                  >
                    Save
                  </Button>
                </div>
              </div>
              {isEditingHold ? (
                <div className="flex justify-end gap-3 shrink-0">
                  <Button type="button" variant="outline" onClick={handleCancelEdit} disabled={isSubmitting}>
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="text-amber-600 hover:text-amber-700 hover:bg-amber-50 border-amber-200 font-semibold"
                    onClick={handleHold}
                    disabled={isSubmitting}
                  >
                    {isSubmitting ? (
                      <>
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Updating Hold...
                      </>
                    ) : (
                      <>
                        <Hand className="mr-2 h-4 w-4" /> Save as Hold
                      </>
                    )}
                  </Button>
                  <Button 
                    type="button" 
                    onClick={handleSubmit} 
                    disabled={isSubmitting}
                    className="bg-blue-600 hover:bg-blue-700 text-white font-semibold shadow-xs"
                  >
                    {isSubmitting ? (
                      <>
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Processing...
                      </>
                    ) : (
                      <>
                        <Plus className="mr-2 h-4 w-4" /> Record Sale & Save
                      </>
                    )}
                  </Button>
                </div>
              ) : (isEditingOrder || editingChallanNumber) ? (
                <div className="flex justify-end gap-3 shrink-0">
                  <Button type="button" variant="outline" onClick={handleCancelEdit} disabled={isSubmitting}>
                    Cancel
                  </Button>
                  {isEligibleForHold && (
                    <Button
                      type="button"
                      variant="outline"
                      className="text-amber-600 hover:text-amber-700 hover:bg-amber-50 border-amber-200"
                      onClick={handleHold}
                      disabled={isSubmitting}
                    >
                      {isSubmitting ? (
                        <>
                          <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Moving to Hold...
                        </>
                      ) : (
                        <>
                          <Hand className="mr-2 h-4 w-4" /> Move to Hold
                        </>
                      )}
                    </Button>
                  )}
                  <Button
                    type="button"
                    onClick={handleSaveChallanEdit}
                    disabled={isSubmitting}
                    className={`${isEditingDeliveredOrder ? "bg-amber-600 hover:bg-amber-700" : "bg-blue-600 hover:bg-blue-700"} text-white font-semibold shadow-xs`}
                  >
                    {isSubmitting ? (
                      <>
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Saving Changes...
                      </>
                    ) : isEditingDeliveredOrder ? (
                      <>
                        <Check className="mr-2 h-4 w-4" /> Save Delivered Order (Replace Product)
                      </>
                    ) : isEditingOrder ? (
                      <>
                        <Check className="mr-2 h-4 w-4" /> Save Order Changes
                      </>
                    ) : (
                      <>
                        <Check className="mr-2 h-4 w-4" /> Save Changes & Return
                      </>
                    )}
                  </Button>
                </div>
              ) : (
                <div className="flex justify-end gap-3 shrink-0">
                  <Button type="button" variant="outline" className="text-amber-600 hover:text-amber-700 hover:bg-amber-50 border-amber-200" onClick={handleHold} disabled={isSubmitting}>
                    {isSubmitting ? (
                      <>
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Putting on Hold...
                      </>
                    ) : (
                      <>
                        <Hand className="mr-2 h-4 w-4" /> Hold
                      </>
                    )}
                  </Button>
                  <Button type="button" onClick={handleSubmit} disabled={isSubmitting}>
                    {isSubmitting ? (
                      <>
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Processing...
                      </>
                    ) : (
                      <>
                        <Plus className="mr-2 h-4 w-4" /> Record Sale & Save
                      </>
                    )}
                  </Button>
                </div>
              )}
            </div>
          </CardContent></Card>
        </TabsContent>
        <TabsContent value="history">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
            <div className="flex gap-2">
              <Button variant="outline" size="sm" onClick={() => exportCSV(filteredSales as any, `sales-${new Date().toISOString().slice(0,10)}.csv`)}><Download className="mr-1 h-4 w-4" />Export</Button>
              <Button variant="outline" size="sm" onClick={() => printElement('sales-table')}><Printer className="mr-1 h-4 w-4" />Print</Button>
            </div>
            <div className="w-full sm:w-72">
              <Input 
                placeholder="Filter by customer, product or category..." 
                value={productFilter} 
                onChange={e => setProductFilter(e.target.value)} 
                className="h-9"
              />
            </div>
          </div>

          <Card><CardContent className="p-0" id="sales-table">
            <Table className="border-collapse border-2 border-slate-300 w-full" wrapperClassName="max-h-[calc(100vh-250px)]">
              <TableHeader className="sticky top-0 bg-slate-100 z-10 shadow-2xs border-b-2 border-slate-300">
                <TableRow className="hover:bg-transparent">
                  <TableHead className="border-2 border-slate-300 text-xs font-bold text-slate-600 px-4 py-3 min-w-[90px]">Date</TableHead>
                  <TableHead className="border-2 border-slate-300 text-xs font-bold text-slate-600 px-4 py-3 min-w-[140px]">Order #</TableHead>
                  <TableHead className="border-2 border-slate-300 text-xs font-bold text-slate-600 px-4 py-3 min-w-[160px]">Customer</TableHead>
                  <TableHead className="border-2 border-slate-300 text-xs font-bold text-slate-600 px-4 py-3 min-w-[180px]">Product</TableHead>
                  <TableHead className="border-2 border-slate-300 text-xs font-bold text-slate-600 px-4 py-3 text-right min-w-[80px]">Ordered</TableHead>
                  <TableHead className="border-2 border-slate-300 text-xs font-bold text-indigo-600 px-4 py-3 text-right min-w-[90px]">Fulfilled</TableHead>
                  <TableHead className="border-2 border-slate-300 text-xs font-bold text-green-600 px-4 py-3 text-right min-w-[110px]">Delivered</TableHead>
                  <TableHead className="border-2 border-slate-300 text-xs font-bold text-red-600 px-4 py-3 text-right min-w-[80px]">Pending</TableHead>
                  <TableHead className="border-2 border-slate-300 text-xs font-bold text-slate-600 px-4 py-3 text-right min-w-[120px]">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {paginatedGroupedSales.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={8} className="border-2 border-slate-300 text-center text-muted-foreground py-8">No sales records found</TableCell>
                  </TableRow>
                ) : paginatedGroupedSales.map(group => (
                  <TableRow key={group.orderNo} className="hover:bg-slate-50/40">
                    <TableCell className="border-2 border-slate-300 px-4 py-3 text-sm text-slate-700 font-medium whitespace-nowrap align-top">
                      {group.orderDate ? format(new Date(group.orderDate), "dd-MM-yyyy") : ""}
                    </TableCell>
                    <TableCell className="border-2 border-slate-300 px-4 py-3 font-mono text-xs font-bold text-slate-900 align-top">
                      <div>{group.orderNo}</div>
                      {(() => {
                        const orderChallans = challans.filter(
                          (c) => !c.isCancelled && group.items.some((it) => it.id === c.salesId)
                        );
                        const orderChallanNos = Array.from(new Set(orderChallans.map((c) => c.challanNo)));
                        if (orderChallanNos.length === 0) return null;
                        return (
                          <div className="flex flex-wrap gap-1 mt-1.5">
                            {orderChallanNos.map((cn) => {
                              const isCH = cn.startsWith("CH-") || cn.startsWith("CH");
                              return (
                                <button
                                  key={cn}
                                  type="button"
                                  onClick={() => navigate("/challans")}
                                  className={`text-[9px] font-bold px-1.5 py-0.5 rounded border shadow-2xs cursor-pointer transition-colors ${
                                    isCH
                                      ? "bg-emerald-50 text-emerald-800 border-emerald-300 hover:bg-emerald-100"
                                      : "bg-amber-50 text-amber-800 border-amber-300 hover:bg-amber-100"
                                  }`}
                                  title={`View ${cn} in Delivery Challans`}
                                >
                                  {isCH ? `🚚 ${cn}` : `⏳ ${cn}`}
                                </button>
                              );
                            })}
                          </div>
                        );
                      })()}
                    </TableCell>
                    <TableCell className="border-2 border-slate-300 px-4 py-3 text-sm min-w-[150px] max-w-[220px] break-words align-top">
                      {renderCustomer(group.customer)}
                      <div className="text-[10px] text-muted-foreground mt-1">{group.clientPhone || '-'}</div>
                    </TableCell>
                    <TableCell className="border-2 border-slate-300 px-4 py-3 align-top">
                      <div className="space-y-1">
                        {group.items.map((item, idx) => {
                          const pBatches = batchesByProductMap.get((item.product || '').trim()) || [];
                          const mBatch = item.batchNo ? pBatches.find(b => b.batchNumber === item.batchNo) : pBatches[0];
                          const sInfo = getBatchStatusInfo(mBatch);
                          return (
                            <div key={idx} className="flex items-center gap-1.5 flex-nowrap border-b border-slate-100 last:border-0 pb-1 h-8 overflow-hidden">
                              <span className={`font-semibold truncate ${sInfo ? sInfo.textColor : 'text-slate-900'}`}>{item.product}</span>
                              {sInfo && (
                                <span className={sInfo.badgeClass}>
                                  {sInfo.label}
                                </span>
                              )}
                              {item.stockCategory && (
                                <span className={`text-[10px] px-1.5 py-0.5 rounded font-bold shrink-0 ${
                                  item.stockCategory === 'Display' ? 'bg-amber-50 text-amber-800 border border-amber-200' :
                                  item.stockCategory === 'Damage' ? 'bg-red-50 text-red-800 border border-red-200' :
                                  'bg-blue-50 text-blue-800 border border-blue-200'
                                }`}>
                                  {item.stockCategory}
                                </span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </TableCell>
                    <TableCell className="border-2 border-slate-300 px-4 py-3 text-right align-top whitespace-nowrap min-w-[80px]">
                      <div className="space-y-1">
                        {group.items.map((item, idx) => (
                          <div key={idx} className="border-b border-slate-100 last:border-0 pb-1 h-8 flex justify-end items-center font-semibold text-slate-700">
                            {item.orderedQty}
                          </div>
                        ))}
                      </div>
                    </TableCell>
                    <TableCell className="border-2 border-slate-300 px-4 py-3 text-right align-top whitespace-nowrap min-w-[90px]">
                      <div className="space-y-1">
                        {group.items.map((item, idx) => {
                          const itemChallansF = challans.filter((c) => c.salesId === item.id && !c.isCancelled);
                          const activeCHF = itemChallansF.filter(
                            (c) => (c.challanNo.startsWith("CH-") || c.challanNo.startsWith("CH")) && c.status !== "Delivered"
                          );
                          const fulfilledQty = activeCHF.reduce((sum, c) => sum + (Number(c.quantity) || 0), 0);
                          return (
                            <div key={idx} className="border-b border-slate-100 last:border-0 pb-1 h-8 flex justify-end items-center">
                              {fulfilledQty > 0 ? (
                                <span className="font-bold text-indigo-600">{fulfilledQty}</span>
                              ) : (
                                <span className="text-slate-400 font-semibold">0</span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </TableCell>
                    <TableCell className="border-2 border-slate-300 px-4 py-3 text-right align-top whitespace-nowrap min-w-[110px]">
                      <div className="space-y-1">
                        {group.items.map((item, idx) => {
                          const itemChallans = challans.filter((c) => c.salesId === item.id && !c.isCancelled);
                          const activeCH = itemChallans.filter(
                            (c) => (c.challanNo.startsWith("CH-") || c.challanNo.startsWith("CH")) && c.status !== "Delivered"
                          );
                          const inDeliveryQty = activeCH.reduce((sum, c) => sum + (Number(c.quantity) || 0), 0);
                          return (
                            <div key={idx} className="border-b border-slate-100 last:border-0 pb-1 h-8 flex justify-end items-center gap-1.5">
                              <span className={item.deliveredQty > 0 ? "text-green-600 font-bold" : "text-slate-600 font-semibold"}>
                                {item.deliveredQty}
                              </span>
                              {inDeliveryQty > 0 && (
                                <span
                                  className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-300 shadow-2xs whitespace-nowrap cursor-default"
                                  title={`In Delivery Challan (${activeCH.map((c) => c.challanNo).join(", ")}): ${inDeliveryQty}`}
                                >
                                  🚚 {inDeliveryQty}
                                </span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </TableCell>
                    <TableCell className="border-2 border-slate-300 px-4 py-3 text-right align-top whitespace-nowrap min-w-[80px]">
                      <div className="space-y-1">
                        {group.items.map((item, idx) => {
                          const itemChallansP = challans.filter((c) => c.salesId === item.id && !c.isCancelled);
                          const activeCHP = itemChallansP.filter(
                            (c) => (c.challanNo.startsWith("CH-") || c.challanNo.startsWith("CH")) && c.status !== "Delivered"
                          );
                          const inDeliveryQtyP = activeCHP.reduce((sum, c) => sum + (Number(c.quantity) || 0), 0);
                          const truePending = Math.max(0, (item.pendingQty || 0) - inDeliveryQtyP);
                          return (
                            <div key={idx} className="border-b border-slate-100 last:border-0 pb-1 h-8 flex justify-end items-center font-bold text-red-600">
                              {truePending}
                            </div>
                          );
                        })}
                      </div>
                    </TableCell>
                    <TableCell className="border-2 border-slate-300 px-4 py-3 align-middle text-right">
                      <div className="flex flex-col gap-2">
                        {/* Status Badge & Actions row */}
                        <div className="flex items-center justify-end gap-1.5 flex-wrap">
                          <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-semibold ${
                            group.status === 'Delivered' ? 'bg-green-100 text-green-800' :
                            group.status === 'Confirmed' ? 'bg-blue-100 text-blue-800' :
                            group.status === 'Partial'   ? 'bg-amber-100 text-amber-800' :
                            group.status === 'Cancelled' ? 'bg-red-100 text-red-800' :
                            'bg-yellow-100 text-yellow-800'
                          }`}>
                            {group.status}
                          </span>

                          <Button 
                            variant="ghost" 
                            size="icon" 
                            className="h-8 w-8 text-blue-600 hover:bg-blue-50" 
                            onClick={() => handleEditFromHistory(group)} 
                            title={group.status === 'Delivered' || group.status === 'Cancelled' ? "Delivered and Cancelled orders cannot be edited" : "Edit Order in Sales Form"}
                            disabled={group.status === 'Delivered' || group.status === 'Cancelled'}
                          >
                            <Pencil className="h-4 w-4" />
                          </Button>

                          <Button 
                            variant="ghost" 
                            size="icon" 
                            className="h-8 w-8 text-green-600 hover:text-green-700 hover:bg-green-50" 
                            onClick={() => {
                              const productsList = group.items.map((i: any) => `${i.product} (Qty: ${i.orderedQty})`).join(", ");
                              const msg = `Hello ${group.customer}, regarding your order ${group.orderNo} of: ${productsList} on ${group.orderDate}...`;
                              window.open(generateWhatsAppLink(group.clientPhone || '', msg), '_blank');
                            }}
                            title="Send WhatsApp"
                          >
                            <MessageCircle className="h-4 w-4" />
                          </Button>
                          {group.status !== 'Cancelled' && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8 text-amber-600 hover:text-amber-700 hover:bg-amber-50"
                              onClick={() => setCancelOrderTarget(group)}
                              aria-label={`Cancel Order ${group.orderNo}`}
                              title="Cancel Order (cancels all associated CH and P challans)"
                            >
                              <Ban className="h-4 w-4" />
                            </Button>
                          )}
                          <Button variant="ghost" size="icon" className="h-8 w-8 text-destructive hover:bg-red-50" onClick={() => handleDelete(group)} title="Delete Sale Order">
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>

                        {/* Transition Buttons (Confirm / Deliver) */}
                        {group.status === 'Pending' && (
                          <div className="flex gap-1 justify-end mt-1">
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 px-2 text-[10px] text-blue-600 border-blue-200 hover:bg-blue-50"
                              onClick={() => handleConfirmSale(group)}
                              title="Mark order as Confirmed"
                            >
                              <CheckCircle2 className="h-3.5 w-3.5 mr-1" />Confirm
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 px-2 text-[10px] text-green-600 border-green-200 hover:bg-green-50"
                              onClick={() => handleDeliverSale(group)}
                              title="Mark order as Delivered"
                            >
                              <Truck className="h-3.5 w-3.5 mr-1" />Deliver
                            </Button>
                          </div>
                        )}
                        {group.status === 'Confirmed' && (
                          <div className="flex justify-end mt-1">
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 px-2 text-[10px] text-green-600 border-green-200 hover:bg-green-50 w-fit"
                              onClick={() => handleDeliverSale(group)}
                              title="Mark order as Delivered"
                            >
                              <Truck className="h-3.5 w-3.5 mr-1" />Deliver
                            </Button>
                          </div>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {groupedSales.length > 0 && (
              <div className="sticky bottom-0 z-10 flex flex-wrap items-center justify-between p-3 border-t bg-slate-50 text-xs gap-2 no-print shadow-xs">
                <span className="text-muted-foreground">
                  Showing <strong>{(historyPage - 1) * historyPageSize + 1}</strong> to{" "}
                  <strong>{Math.min(historyPage * historyPageSize, groupedSales.length)}</strong> of{" "}
                  <strong>{groupedSales.length}</strong> sales orders
                </span>
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-8 px-3"
                    onClick={() => setHistoryPage((p) => Math.max(1, p - 1))}
                    disabled={historyPage <= 1}
                  >
                    Previous
                  </Button>
                  <span className="font-semibold text-slate-700 min-w-[70px] text-center">
                    Page {historyPage} of {totalHistoryPages}
                  </span>
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-8 px-3"
                    onClick={() => setHistoryPage((p) => Math.min(totalHistoryPages, p + 1))}
                    disabled={historyPage >= totalHistoryPages}
                  >
                    Next
                  </Button>
                </div>
              </div>
            )}
          </CardContent></Card>
        </TabsContent>
      </Tabs>

      <CancelOrderDialog
        open={Boolean(cancelOrderTarget)}
        targetOrderRef={cancelOrderTarget ? cancelOrderTarget.orderNo || cancelOrderTarget.id : null}
        orderNoLabel={cancelOrderTarget?.orderNo || ""}
        customerLabel={cancelOrderTarget?.customer || ""}
        onOpenChange={(open) => {
          if (!open) setCancelOrderTarget(null);
        }}
        onCancelled={async () => {
          await Promise.all([refreshSales(), refreshChallans(), refreshBatches()]);
        }}
      />
    </div>
  );
}
