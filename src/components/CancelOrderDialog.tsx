import { useEffect, useMemo, useState } from "react";
import { Ban, Loader2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  cancelSalesOrder,
  getCancelOrderPreview,
  type CancelOrderAllocationInput,
  type CancelOrderPreview,
} from "@/lib/store";
import { useToast } from "@/hooks/use-toast";

interface CancelOrderDialogProps {
  open: boolean;
  targetOrderRef: string | null;
  orderNoLabel: string;
  customerLabel: string;
  fallbackChallanSummary?: string;
  onOpenChange: (open: boolean) => void;
  onCancelled: () => Promise<void> | void;
}

interface CandidateSelection {
  selected: boolean;
  challanId: string;
  qtyInput: string;
  dirty: boolean;
  idempotencyKey: string;
}

function getCandidateMaxAlloc(
  cand: CancelOrderPreview["candidateIndependentReturns"][number],
  challanId: string,
): number {
  const targetCh = cand.matchingChallans.find((m) => m.challanId === challanId);
  return targetCh
    ? Math.min(cand.remainingIndependentQty, targetCh.remainingEligibleQty)
    : cand.remainingIndependentQty;
}

export function CancelOrderDialog({
  open,
  targetOrderRef,
  orderNoLabel,
  customerLabel,
  fallbackChallanSummary,
  onOpenChange,
  onCancelled,
}: CancelOrderDialogProps) {
  const { toast } = useToast();
  const [preview, setPreview] = useState<CancelOrderPreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [selections, setSelections] = useState<Record<string, CandidateSelection>>({});
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (!open || !targetOrderRef) {
      setPreview(null);
      setPreviewError(null);
      setSelections({});
      return;
    }

    let cancelled = false;
    const loadPreview = () => {
      setLoadingPreview(true);
      setPreviewError(null);

      getCancelOrderPreview(targetOrderRef)
        .then((data) => {
          if (cancelled) return;
          setPreview(data);
          setSelections((prev) => {
            const nextSelections: Record<string, CandidateSelection> = {};
            for (const cand of data.candidateIndependentReturns || []) {
              const existing = prev[cand.id];
              if (existing && existing.dirty) {
                const validCh = cand.matchingChallans.some(
                  (m) => m.challanId === existing.challanId,
                )
                  ? existing.challanId
                  : cand.matchingChallans[0]?.challanId || "";
                nextSelections[cand.id] = {
                  ...existing,
                  challanId: validCh,
                };
                continue;
              }
              const defaultCh = cand.matchingChallans[0];
              const maxPossible = defaultCh
                ? Math.min(cand.remainingIndependentQty, defaultCh.remainingEligibleQty)
                : cand.remainingIndependentQty;
              nextSelections[cand.id] = {
                selected: existing?.selected ?? false,
                challanId: existing?.challanId || defaultCh?.challanId || "",
                qtyInput: String(Math.max(1, maxPossible)),
                dirty: false,
                idempotencyKey:
                  existing?.idempotencyKey ||
                  (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
                    ? crypto.randomUUID()
                    : `${cand.id}-${Date.now()}`),
              };
            }
            return nextSelections;
          });
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          setPreview(null);
          setPreviewError(
            err instanceof Error ? err.message : "Failed to load cancellation preview",
          );
        })
        .finally(() => {
          if (!cancelled) setLoadingPreview(false);
        });
    };

    loadPreview();
    window.addEventListener("erp-stock-updated", loadPreview);

    return () => {
      cancelled = true;
      window.removeEventListener("erp-stock-updated", loadPreview);
    };
  }, [open, targetOrderRef]);

  const {
    confirmedAllocations,
    newlyAllocatedTotal,
    cappedOutstandingRestore,
    remainingIndependentTotal,
    allocationErrors,
  } = useMemo(() => {
    if (!preview) {
      return {
        confirmedAllocations: [] as CancelOrderAllocationInput[],
        newlyAllocatedTotal: 0,
        cappedOutstandingRestore: 0,
        remainingIndependentTotal: 0,
        allocationErrors: {} as Record<string, string>,
      };
    }

    const challanRemainingMap = new Map<string, number>();
    for (const ch of preview.challans) {
      challanRemainingMap.set(ch.id, Number(ch.remainingEligibleQty || 0));
    }

    const list: CancelOrderAllocationInput[] = [];
    const errors: Record<string, string> = {};
    let newAllocSum = 0;
    let remainingIndepSum = 0;

    for (const cand of preview.candidateIndependentReturns) {
      const sel = selections[cand.id];
      if (!sel || !sel.selected || !sel.challanId) {
        remainingIndepSum += Number(cand.remainingIndependentQty || 0);
        continue;
      }

      const chRem = challanRemainingMap.get(sel.challanId) ?? 0;
      const maxForCand = Math.min(cand.remainingIndependentQty, chRem);
      const trimmed = sel.qtyInput.trim();
      const parsed = Number(trimmed);
      if (!trimmed || !Number.isInteger(parsed) || parsed <= 0) {
        errors[cand.id] = "Enter a whole number greater than 0";
        remainingIndepSum += Number(cand.remainingIndependentQty || 0);
        continue;
      }
      if (parsed > cand.remainingIndependentQty) {
        errors[cand.id] = `Cannot exceed remaining return quantity (${cand.remainingIndependentQty})`;
        remainingIndepSum += Number(cand.remainingIndependentQty || 0);
        continue;
      }
      if (parsed > chRem) {
        errors[cand.id] = `Cannot exceed remaining challan quantity (${maxForCand})`;
        remainingIndepSum += Number(cand.remainingIndependentQty || 0);
        continue;
      }

      challanRemainingMap.set(sel.challanId, Math.max(0, chRem - parsed));
      newAllocSum += parsed;
      remainingIndepSum += Math.max(0, cand.remainingIndependentQty - parsed);
      list.push({
        salesReturnId: cand.id,
        challanId: sel.challanId,
        allocatedQty: parsed,
        idempotencyKey: sel.idempotencyKey,
        notes: `Allocated during cancellation of ${preview.orderNo}`,
      });
    }

    const baseRestore = Number(preview.calculation?.outstandingRestoreWithoutNewAlloc || 0);
    return {
      confirmedAllocations: list,
      newlyAllocatedTotal: newAllocSum,
      cappedOutstandingRestore: Math.max(0, baseRestore - newAllocSum),
      remainingIndependentTotal: remainingIndepSum,
      allocationErrors: errors,
    };
  }, [preview, selections]);

  const hasAllocationErrors = Object.keys(allocationErrors).length > 0;

  const handleConfirm = async () => {
    if (!targetOrderRef || isSubmitting || hasAllocationErrors) return;
    setIsSubmitting(true);
    try {
      const res = await cancelSalesOrder(
        targetOrderRef,
        confirmedAllocations.length > 0 ? { allocations: confirmedAllocations } : undefined,
      );
      window.dispatchEvent(new CustomEvent("erp-stock-updated"));
      await onCancelled();
      toast({
        title: res?.alreadyCancelled ? "Order Already Cancelled" : "Order Cancelled",
        description: res?.alreadyCancelled
          ? `Order ${orderNoLabel} was already cancelled.`
          : `Cancelled ${preview?.orderNo || orderNoLabel} and all associated CH/P challans. Restored ${res?.totalRestoredQty ?? 0} unit(s) after accounting for linked returns.`,
      });
      onOpenChange(false);
    } catch (err: unknown) {
      toast({
        title: "Cancel Order Failed",
        description: err instanceof Error ? err.message : "Failed to cancel sales order",
        variant: "destructive",
      });
    } finally {
      setIsSubmitting(false);
    }
  };

  const displayOrderNo = preview?.orderNo || orderNoLabel;
  const displayCustomer = preview?.customer || customerLabel;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !isSubmitting) onOpenChange(false);
      }}
    >
      <DialogContent className="sm:max-w-2xl max-h-[88vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-red-700">
            <Ban className="h-5 w-5" /> Cancel Complete Sales Order
          </DialogTitle>
          <DialogDescription>
            All associated CH and P challans for this order will be cancelled together.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 text-sm">
          <div className="rounded-md border bg-slate-50 p-3 space-y-1">
            <div>
              <span className="text-slate-500">Order No: </span>
              <span className="font-mono font-bold text-slate-900">{displayOrderNo}</span>
            </div>
            <div>
              <span className="text-slate-500">Customer: </span>
              <span className="font-semibold text-slate-900">{displayCustomer}</span>
            </div>
            <div>
              <span className="text-slate-500">Associated CH / P Challans: </span>
              <span className="font-semibold text-slate-900">
                {preview
                  ? preview.challans.length > 0
                    ? preview.challans
                        .map((c) => `${c.challanNo} (${c.quantity} - ${c.status})`)
                        .join(", ")
                    : "None (Unchallaned pending order)"
                  : fallbackChallanSummary || "Loading..."}
              </span>
            </div>
          </div>

          {loadingPreview ? (
            <div className="flex items-center gap-2 py-4 text-xs text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading returns & restoration calculation...
            </div>
          ) : previewError ? (
            <div className="rounded-md border border-red-200 bg-red-50 p-3 text-xs text-red-700">
              {previewError}
            </div>
          ) : preview ? (
            <>
              {(preview.existingReturns.length > 0 || preview.candidateIndependentReturns.length > 0) && (
                <div className="space-y-3">
                  {preview.existingReturns.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-xs font-bold uppercase tracking-wide text-slate-600">
                        Already Linked / Allocated Returns
                      </div>
                      <div className="rounded border overflow-x-auto">
                        <table className="w-full text-xs">
                          <thead className="bg-slate-100 text-slate-600">
                            <tr>
                              <th className="px-2.5 py-1.5 text-left">Return</th>
                              <th className="px-2.5 py-1.5 text-left">Type</th>
                              <th className="px-2.5 py-1.5 text-right">Qty</th>
                              <th className="px-2.5 py-1.5 text-left">Action</th>
                            </tr>
                          </thead>
                          <tbody>
                            {preview.existingReturns.map((ret) => (
                              <tr key={`${ret.source}-${ret.id}`} className="border-t">
                                <td className="px-2.5 py-1.5">
                                  {ret.productName} (B: {ret.batchNo}) — {ret.receiveDate?.slice(0, 10)}
                                </td>
                                <td className="px-2.5 py-1.5">
                                  {ret.source === "sales_linked" ? "Sales-linked" : "Allocated"}
                                </td>
                                <td className="px-2.5 py-1.5 text-right font-semibold">
                                  {ret.quantity}
                                </td>
                                <td className="px-2.5 py-1.5 text-slate-600">
                                  Already linked ({ret.challanNo || "Order"})
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {preview.candidateIndependentReturns.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-xs font-bold uppercase tracking-wide text-amber-800">
                        Candidate Unallocated Independent Returns (Confirm Only If Belonging to This Order)
                      </div>
                      <div className="rounded border border-amber-200 bg-amber-50/40 overflow-x-auto">
                        <table className="w-full text-xs">
                          <thead className="bg-amber-100/70 text-amber-900">
                            <tr>
                              <th className="px-2 py-1.5 text-left">Select</th>
                              <th className="px-2 py-1.5 text-left">Return Info</th>
                              <th className="px-2 py-1.5 text-left">Target Challan</th>
                              <th className="px-2 py-1.5 text-right">Avail Qty</th>
                              <th className="px-2 py-1.5 text-right">Allocate Qty</th>
                            </tr>
                          </thead>
                          <tbody>
                            {preview.candidateIndependentReturns.map((cand) => {
                              const defaultChId = cand.matchingChallans[0]?.challanId || "";
                              const sel = selections[cand.id] || {
                                selected: false,
                                challanId: defaultChId,
                                qtyInput: String(Math.max(1, getCandidateMaxAlloc(cand, defaultChId))),
                                dirty: false,
                                idempotencyKey: cand.id,
                              };
                              const maxAlloc = getCandidateMaxAlloc(cand, sel.challanId);
                              const rowError = allocationErrors[cand.id];
                              const parsedRowQty = Number(sel.qtyInput);
                              const validRowAlloc =
                                sel.selected &&
                                !rowError &&
                                Number.isInteger(parsedRowQty) &&
                                parsedRowQty > 0
                                  ? parsedRowQty
                                  : 0;
                              const rowRemainingIndep = Math.max(
                                0,
                                cand.remainingIndependentQty - validRowAlloc,
                              );
                              return (
                                <tr key={cand.id} className="border-t border-amber-200/70">
                                  <td className="px-2 py-1.5 align-middle">
                                    <Checkbox
                                      aria-label={`Allocate independent return ${cand.id}`}
                                      checked={sel.selected}
                                      disabled={!preview.allocationSupported}
                                      onCheckedChange={(checked) =>
                                        setSelections((prev) => {
                                          const curr = prev[cand.id] || sel;
                                          const chId = curr.challanId || defaultChId;
                                          const initCap = Math.max(
                                            1,
                                            getCandidateMaxAlloc(cand, chId),
                                          );
                                          return {
                                            ...prev,
                                            [cand.id]: {
                                              ...curr,
                                              selected: Boolean(checked),
                                              challanId: chId,
                                              qtyInput: curr.dirty ? curr.qtyInput : String(initCap),
                                            },
                                          };
                                        })
                                      }
                                    />
                                  </td>
                                  <td className="px-2 py-1.5">
                                    <div className="font-semibold text-slate-900">
                                      {cand.productName} (B: {cand.batchNo})
                                    </div>
                                    <div className="text-[11px] text-slate-600">
                                      {cand.clientName} &bull; {cand.receiveDate?.slice(0, 10)}
                                      {!cand.clientMatches && (
                                        <span className="ml-1 text-amber-700 font-semibold">
                                          (Different client name)
                                        </span>
                                      )}
                                    </div>
                                  </td>
                                  <td className="px-2 py-1.5">
                                    <Select
                                      value={sel.challanId}
                                      disabled={!preview.allocationSupported || cand.matchingChallans.length <= 1}
                                      onValueChange={(nextChId) => {
                                        const nextCap = Math.max(
                                          1,
                                          getCandidateMaxAlloc(cand, nextChId),
                                        );
                                        setSelections((prev) => {
                                          const curr = prev[cand.id] || sel;
                                          return {
                                            ...prev,
                                            [cand.id]: {
                                              ...curr,
                                              challanId: nextChId,
                                              qtyInput: curr.dirty ? curr.qtyInput : String(nextCap),
                                            },
                                          };
                                        });
                                      }}
                                    >
                                      <SelectTrigger className="h-7 w-[140px] text-xs bg-white">
                                        <SelectValue />
                                      </SelectTrigger>
                                      <SelectContent>
                                        {cand.matchingChallans.map((mc) => (
                                          <SelectItem key={mc.challanId} value={mc.challanId} className="text-xs">
                                            {mc.challanNo} (Rem: {mc.remainingEligibleQty})
                                          </SelectItem>
                                        ))}
                                      </SelectContent>
                                    </Select>
                                  </td>
                                  <td className="px-2 py-1.5 text-right font-medium">
                                    {cand.remainingIndependentQty} / {cand.totalQuantity}
                                  </td>
                                  <td className="px-2 py-1.5 text-right">
                                    <Input
                                      type="number"
                                      inputMode="numeric"
                                      aria-label={`Allocate quantity for return ${cand.id}`}
                                      min={1}
                                      max={maxAlloc}
                                      disabled={!sel.selected || !preview.allocationSupported}
                                      value={sel.qtyInput}
                                      onChange={(e) => {
                                        const nextVal = e.target.value;
                                        setSelections((prev) => {
                                          const curr = prev[cand.id] || sel;
                                          return {
                                            ...prev,
                                            [cand.id]: {
                                              ...curr,
                                              qtyInput: nextVal,
                                              dirty: true,
                                            },
                                          };
                                        });
                                      }}
                                      onKeyDown={(e) => {
                                        if (e.key === "Enter") {
                                          e.preventDefault();
                                        }
                                      }}
                                      className={`h-7 w-20 text-right text-xs ml-auto bg-white ${
                                        rowError ? "border-red-500 focus-visible:ring-red-500" : ""
                                      }`}
                                    />
                                    {rowError ? (
                                      <div className="text-[10px] text-red-600 font-medium mt-0.5">
                                        {rowError}
                                      </div>
                                    ) : (
                                      <div className="text-[10px] text-slate-600 mt-0.5">
                                        Remaining indep: <span className="font-semibold">{rowRemainingIndep}</span>
                                      </div>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                      <p className="text-[11px] text-slate-600">
                        Candidates match exact product and batch only. Leave unchecked if uncertain
                        so genuine independent returns remain independent and are not deducted
                        from cancellation restoration.
                      </p>
                    </div>
                  )}
                </div>
              )}

              <div className="rounded-md border bg-slate-50 p-3 space-y-1.5 text-xs">
                <div className="font-bold text-slate-700 uppercase tracking-wide text-[11px]">
                  Cancellation Calculation
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-600">Original active / delivered order quantity:</span>
                  <span className="font-semibold">{preview.calculation.totalActiveOrderQty}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-600">Existing linked & allocated returns:</span>
                  <span className="font-semibold">{preview.calculation.existingLinkedAndAllocatedQty}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-600">Newly confirmed allocations:</span>
                  <span className="font-semibold text-blue-700">{newlyAllocatedTotal}</span>
                </div>
                {preview.candidateIndependentReturns.length > 0 && (
                  <div className="flex justify-between">
                    <span className="text-slate-600">Remaining independent:</span>
                    <span className="font-semibold text-slate-800">{remainingIndependentTotal}</span>
                  </div>
                )}
                <div className="flex justify-between border-t pt-1.5 font-bold text-slate-900">
                  <span>Stock restoration upon cancel:</span>
                  <span className="text-emerald-700">{cappedOutstandingRestore}</span>
                </div>
              </div>
            </>
          ) : null}

          <p className="text-xs text-slate-600 leading-relaxed">
            Confirming cancels order <strong>{displayOrderNo}</strong> and all its CH/P
            challans atomically, preserving original ordered quantities and return history.
          </p>
        </div>

        <DialogFooter className="gap-2 sm:gap-0">
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={isSubmitting}
          >
            Keep Order
          </Button>
          <Button
            type="button"
            variant="destructive"
            onClick={handleConfirm}
            disabled={isSubmitting || loadingPreview || hasAllocationErrors}
          >
            {isSubmitting ? (
              <>
                <Loader2 className="mr-1.5 h-4 w-4 animate-spin" /> Cancelling...
              </>
            ) : (
              "Confirm Cancel Order"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
