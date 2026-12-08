import { useEffect, useMemo, useState } from "react";
import { RotateCcw } from "lucide-react";
import { toast as ue } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.jsx";
import { Button } from "../ui/button.jsx";
import { Input } from "../ui/input.jsx";
import { Field, inputClass } from "./form-field.jsx";
import { formatMoney, formatNumber, formatUnitMoney } from "../../lib/format.js";
import { cn } from "../../lib/utils.js";
import { cents, decimalUnits, money, quantityUnits } from "../../../../src/pos/operation-fields.js";
import { reconcileReturnAmounts } from "../../../../src/domain/sale-pricing.js";

const PURCHASE_RETURN_REASONS = [
  "Mercancía defectuosa",
  "Error en despacho del suplidor",
  "Pieza incorrecta",
  "Acuerdo con suplidor",
];

const METHOD_LABELS = {
  credito: "Nota de crédito (rebaja CxP)",
  efectivo: "Efectivo en caja",
  transferencia: "Transferencia",
  tarjeta: "Tarjeta",
  cheque: "Cheque",
};

function computePurchaseReturnPreview(purchase, qtyByDetailId, stockByProductId, refundMethod = "credito") {
  if (!purchase) return { items: [], totalCents: 0n, hasError: false, error: null };
  const details = purchase.lines ?? [];
  const purchaseTotalCents = cents(String(purchase.total ?? 0));
  const grossTotalCents = details.reduce((s, d) => s + cents(String(d.subtotal ?? 0)), 0n);
  const prevReturnedTotalCents = cents(String(purchase.returned ?? 0));
  const remainingPool = purchaseTotalCents > prevReturnedTotalCents ? purchaseTotalCents - prevReturnedTotalCents : 0n;

  const selected = [];
  const reqMap = new Map();
  let error = null;
  const qtyByProduct = new Map();

  for (const line of details) {
    const raw = String(qtyByDetailId[line.id] ?? "").trim();
    if (!raw || raw === "0") continue;
    let qty;
    try {
      qty = quantityUnits(raw, "la cantidad", 0.01);
    } catch {
      error = `Cantidad inválida en ${line.name}.`;
      continue;
    }
    const bought = quantityUnits(String(line.quantity ?? 0), "la cantidad comprada", 0.01);
    const already = quantityUnits(String(line.returned ?? 0), "la cantidad devuelta");
    const avail = bought - already;
    if (qty > avail) {
      error = `No puedes devolver más de ${formatNumber(decimalUnits(avail, 2))} uds. de ${line.name}.`;
      continue;
    }
    const productStock = stockByProductId.get(line.productId);
    const accProductQty = (qtyByProduct.get(line.productId) ?? 0n) + qty;
    qtyByProduct.set(line.productId, accProductQty);
    if (productStock !== undefined && accProductQty > productStock) {
      error = `Solo hay ${formatNumber(decimalUnits(productStock, 2))} uds. en inventario de ${line.name}.`;
      continue;
    }
    reqMap.set(line.id, qty);
    const lineTotal = cents(String(line.subtotal ?? 0));
    let part = qty === bought && already === 0n ? lineTotal : (lineTotal * qty + bought / 2n) / bought;
    if (grossTotalCents > 0n && purchaseTotalCents !== grossTotalCents) {
      part = (part * purchaseTotalCents + grossTotalCents / 2n) / grossTotalCents;
    }
    selected.push({ detailId: line.id, quantity: decimalUnits(qty, 2), refundCents: part });
  }
  if (!selected.length) return { items: [], totalCents: 0n, hasError: Boolean(error), error };

  const allRemaining = details.every((d) => {
    const bought = quantityUnits(String(d.quantity ?? 0), "la cantidad comprada", 0.01);
    const already = quantityUnits(String(d.returned ?? 0), "la cantidad devuelta");
    const req = reqMap.get(d.id) ?? 0n;
    return already + req === bought;
  });
  let totalCents;
  if (refundMethod === "efectivo") {
    totalCents = reconcileReturnAmounts(selected, remainingPool, allRemaining);
  } else {
    totalCents = selected.reduce((s, r) => s + r.refundCents, 0n);
    if (allRemaining) totalCents = remainingPool;
    else if (totalCents > remainingPool) totalCents = remainingPool;
  }
  return { items: selected, totalCents, hasError: Boolean(error), error };
}

export function PurchaseReturnDialog({
  purchase,
  products = [],
  open,
  onOpenChange,
  cashSession,
  onConfirm,
}) {
  const [qtyMap, setQtyMap] = useState({});
  const [reason, setReason] = useState("");
  const [refundMethod, setRefundMethod] = useState("credito");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);
  const [retryFn, setRetryFn] = useState(null);

  const stockByProductId = useMemo(() => {
    const map = new Map();
    for (const p of products) {
      try {
        map.set(p.id, quantityUnits(String(p.stock ?? 0), "existencia"));
      } catch {
        map.set(p.id, 0n);
      }
    }
    return map;
  }, [products]);

  const unpaidBalance = useMemo(() => {
    if (!purchase || purchase.condition !== "credito") return 0;
    return Math.max(
      0,
      Math.round(((purchase.total ?? 0) - (purchase.paid ?? 0) - (purchase.returnedCredit ?? 0)) * 100) / 100,
    );
  }, [purchase]);

  const availableMethods = useMemo(() => {
    if (!purchase) return ["efectivo", "transferencia", "tarjeta", "cheque"];
    if (purchase.condition === "credito" && unpaidBalance > 0) {
      return ["credito", "efectivo", "transferencia", "tarjeta", "cheque"];
    }
    return ["efectivo", "transferencia", "tarjeta", "cheque"];
  }, [purchase, unpaidBalance]);

  useEffect(() => {
    if (!open || !purchase) return;
    setQtyMap({});
    setReason("");
    setError(null);
    setRetryFn(null);
    if (purchase.condition === "credito" && unpaidBalance > 0) {
      setRefundMethod("credito");
    } else if (cashSession?.open) {
      setRefundMethod("efectivo");
    } else {
      setRefundMethod("transferencia");
    }
  }, [open, purchase?.id, purchase?.version]);

  const preview = useMemo(
    () => computePurchaseReturnPreview(purchase, qtyMap, stockByProductId, refundMethod),
    [purchase, qtyMap, stockByProductId, refundMethod],
  );
  const totalAmount = Number(money(preview.totalCents));
  const needsOpenCash = refundMethod === "efectivo" && !cashSession?.open;
  const exceedsCreditBalance = refundMethod === "credito" && preview.totalCents > cents(String(unpaidBalance));

  const linesWithAvail = useMemo(() => {
    return (purchase?.lines ?? []).map((line) => {
      const bought = Number(line.quantity) || 0;
      const already = Number(line.returned) || 0;
      const docAvail = Math.max(0, Math.round((bought - already) * 100) / 100);
      const liveStockUnits = stockByProductId.get(line.productId);
      const liveStock = liveStockUnits !== undefined ? Number(decimalUnits(liveStockUnits, 2)) : null;
      const avail = liveStock !== null ? Math.max(0, Math.min(docAvail, liveStock)) : docAvail;
      return { ...line, bought, already, docAvail, liveStock, avail };
    });
  }, [purchase, stockByProductId]);

  const setAllRemaining = () => {
    const next = {};
    for (const line of linesWithAvail) {
      if (line.avail > 0) next[line.id] = String(line.avail);
    }
    setQtyMap(next);
  };

  const submitDisabled = sending || (!retryFn && (
    preview.hasError ||
    preview.items.length === 0 ||
    preview.totalCents <= 0n ||
    !reason.trim() ||
    needsOpenCash ||
    exceedsCreditBalance
  ));

  const handleConfirm = async () => {
    if (!purchase || sending || submitDisabled) return;
    setSending(true);
    setError(null);
    try {
      if (retryFn) {
        await retryFn();
      } else {
        await onConfirm({
          purchase,
          reason: reason.trim(),
          refundMethod,
          cashSessionId: refundMethod === "efectivo" ? cashSession?.id : undefined,
          items: preview.items.map((i) => ({ detailId: i.detailId, quantity: i.quantity })),
        });
      }
      ue.success(`Devolución al suplidor registrada en ${purchase.supplierInvoice || purchase.number}`, {
        description: `Salida de inventario · ${formatMoney(totalAmount)} (${METHOD_LABELS[refundMethod]})`,
      });
      setRetryFn(null);
      onOpenChange(false);
    } catch (cause) {
      setError(cause?.message || "No se pudo registrar la devolución al suplidor.");
      if (cause?.uncertain && typeof cause.retry === "function") {
        setRetryFn(() => cause.retry);
      } else if (cause?.definitive) {
        setRetryFn(null);
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !sending) {
          setRetryFn(null);
          setError(null);
          onOpenChange(false);
        }
      }}
    >
      <DialogContent className="max-w-2xl gap-0 overflow-hidden rounded-2xl p-0">
        <DialogHeader className="border-b border-border px-6 py-5 text-left">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent text-primary">
              <RotateCcw className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <DialogTitle className="text-base font-semibold">
                {purchase
                  ? `Devolución al suplidor · ${purchase.supplierInvoice || purchase.number}`
                  : "Devolución al suplidor"}
              </DialogTitle>
              <DialogDescription className="text-xs">
                {purchase
                  ? `${purchase.supplierName} · ${purchase.condition === "credito" ? "Crédito" : "Contado"} · Total ${formatMoney(purchase.total)}${purchase.returned > 0 ? ` · Ya devuelto ${formatMoney(purchase.returned)}` : ""}`
                  : "Selecciona las piezas y cantidades que se devuelven al suplidor."}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="space-y-4 overflow-y-auto px-6 py-5" style={{ maxHeight: "65dvh" }}>
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-foreground">{"Artículos a devolver al suplidor"}</p>
              <button
                type="button"
                disabled={sending || Boolean(retryFn)}
                onClick={setAllRemaining}
                className="text-xs font-medium text-primary hover:underline disabled:opacity-50"
              >
                {"Seleccionar todo lo disponible"}
              </button>
            </div>
            <div className="overflow-hidden rounded-xl border border-border">
              <ul className="divide-y divide-border" data-arrow-list="inputs">
                {linesWithAvail.map((line) => {
                  const val = qtyMap[line.id] ?? "";
                  return (
                    <li
                      key={line.id}
                      data-arrow-row
                      className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-sm"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="font-medium leading-snug text-foreground">{line.name}</p>
                        <p className="text-xs text-muted-foreground tabular-nums">
                          <span className="font-mono">{line.code}</span>
                          {` · Comprado: ${formatNumber(line.bought)}`}
                          {line.already > 0 ? ` · Devuelto: ${formatNumber(line.already)}` : ""}
                          {line.liveStock !== null ? ` · En inventario: ${formatNumber(line.liveStock)}` : ""}
                          {` · ${formatUnitMoney(line.costExact ?? line.cost)} c/u`}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Input
                          type="number"
                          min="0"
                          max={String(line.avail)}
                          step="any"
                          data-arrow-col="purchase-return-qty"
                          disabled={sending || Boolean(retryFn) || line.avail <= 0}
                          aria-label={`Devolver ${line.name}`}
                          placeholder="0"
                          value={val}
                          onChange={(e) => setQtyMap((prev) => ({ ...prev, [line.id]: e.target.value }))}
                          className="h-9 w-20 rounded-xl text-center text-sm tabular-nums"
                        />
                        {line.avail > 0 && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={sending || Boolean(retryFn)}
                            onClick={() =>
                              setQtyMap((prev) => ({
                                ...prev,
                                [line.id]: Number(prev[line.id]) === line.avail ? "" : String(line.avail),
                              }))
                            }
                            className="h-9 rounded-xl px-2.5 text-xs"
                          >
                            {"Todo"}
                          </Button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>

          <div className="space-y-2">
            <p className="text-xs font-semibold text-foreground">{"Cómo se aplica el reembolso"}</p>
            <div className="flex flex-wrap gap-1.5">
              {availableMethods.map((m) => (
                <button
                  key={m}
                  type="button"
                  disabled={sending || Boolean(retryFn)}
                  aria-pressed={refundMethod === m}
                  onClick={() => setRefundMethod(m)}
                  className={cn(
                    "h-9 rounded-xl border px-3 text-xs font-medium transition-colors",
                    refundMethod === m
                      ? "border-primary bg-accent text-primary"
                      : "border-border bg-card text-muted-foreground hover:text-foreground",
                  )}
                >
                  {METHOD_LABELS[m]}
                </button>
              ))}
            </div>
            {needsOpenCash && (
              <p role="alert" className="text-xs font-medium text-primary">
                {"Debes abrir la caja para registrar la entrada de efectivo del reembolso, o elegir otro método."}
              </p>
            )}
            {exceedsCreditBalance && (
              <p role="alert" className="text-xs font-medium text-primary">
                {`El saldo pendiente en CxP es ${formatMoney(unpaidBalance)}. Usa efectivo, transferencia, tarjeta o cheque para reembolsos sobre montos ya pagados.`}
              </p>
            )}
          </div>

          <Field
            label="Motivo de la devolución"
            htmlFor="purchase-return-reason"
            hint="Se descuenta del inventario y queda registrado en la factura de compra."
          >
            <Input
              id="purchase-return-reason"
              value={reason}
              disabled={sending || Boolean(retryFn)}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Ej. Pieza llegó dañada en el pedido"
              className={inputClass}
            />
            <div className="flex flex-wrap gap-1.5 pt-1">
              {PURCHASE_RETURN_REASONS.map((r) => (
                <button
                  key={r}
                  type="button"
                  disabled={sending || Boolean(retryFn)}
                  onClick={() => setReason(r)}
                  className="rounded-full border border-border px-2.5 py-1 text-[11px] text-muted-foreground hover:text-foreground"
                >
                  {r}
                </button>
              ))}
            </div>
          </Field>

          <div className="flex items-center justify-between rounded-xl bg-accent px-4 py-3">
            <span className="text-xs font-medium text-accent-foreground">{"Monto a devolver al suplidor"}</span>
            <span className="text-lg font-semibold text-primary tabular-nums">
              {formatMoney(totalAmount)}
            </span>
          </div>

          {(preview.error || error) && (
            <p role="alert" className="text-xs font-medium text-primary">
              {error || preview.error}
            </p>
          )}
        </div>

        <DialogFooter className="gap-2 border-t border-border px-6 py-4 sm:gap-2">
          <Button
            type="button"
            variant="outline"
            className="rounded-xl"
            disabled={sending}
            onClick={() => onOpenChange(false)}
          >
            {"Cancelar"}
          </Button>
          <Button
            type="button"
            data-shortcut-submit="true"
            className="rounded-xl bg-primary text-primary-foreground hover:bg-primary/90"
            disabled={submitDisabled}
            onClick={handleConfirm}
          >
            {sending ? "Registrando…" : retryFn ? "Reintentar devolución" : "Confirmar devolución"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
