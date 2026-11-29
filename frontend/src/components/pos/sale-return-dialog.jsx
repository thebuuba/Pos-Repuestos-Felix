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

const RETURN_REASONS = [
  "Pieza no le sirvió",
  "Pieza defectuosa",
  "Cambio por otra medida",
  "Error en venta",
];

const METHOD_LABELS = {
  credito: "Nota de crédito (CxC)",
  efectivo: "Efectivo en caja",
  transferencia: "Transferencia",
  tarjeta: "Tarjeta",
};

function computeReturnPreview(sale, qtyByDetailId) {
  if (!sale) return { items: [], totalCents: 0n, hasError: false, error: null };
  const details = sale.lines ?? [];
  const saleTotalCents = cents(String(sale.total ?? 0));
  const grossTotalCents = details.reduce((s, d) => s + cents(String(d.subtotal ?? 0)), 0n);
  const prevReturnedTotalCents = cents(String(sale.returned ?? 0));
  const remainingPool = saleTotalCents > prevReturnedTotalCents ? saleTotalCents - prevReturnedTotalCents : 0n;

  const selected = [];
  const reqMap = new Map();
  let error = null;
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
    const sold = quantityUnits(String(line.quantity ?? 0), "la cantidad vendida", 0.01);
    const already = quantityUnits(String(line.returned ?? 0), "la cantidad devuelta");
    const avail = sold - already;
    if (qty > avail) {
      error = `No puedes devolver más de ${formatNumber(decimalUnits(avail, 2))} uds. de ${line.name}.`;
      continue;
    }
    reqMap.set(line.id, qty);
    const lineTotal = cents(String(line.subtotal ?? 0));
    let part = qty === sold && already === 0n ? lineTotal : (lineTotal * qty + sold / 2n) / sold;
    if (grossTotalCents > 0n && saleTotalCents !== grossTotalCents) {
      part = (part * saleTotalCents + grossTotalCents / 2n) / grossTotalCents;
    }
    selected.push({ detailId: line.id, quantity: decimalUnits(qty, 2), refundCents: part });
  }
  if (!selected.length) return { items: [], totalCents: 0n, hasError: Boolean(error), error };

  const allRemaining = details.every((d) => {
    const sold = quantityUnits(String(d.quantity ?? 0), "la cantidad vendida", 0.01);
    const already = quantityUnits(String(d.returned ?? 0), "la cantidad devuelta");
    const req = reqMap.get(d.id) ?? 0n;
    return already + req === sold;
  });
  let totalCents = selected.reduce((s, r) => s + r.refundCents, 0n);
  if (allRemaining) {
    const diff = remainingPool - totalCents;
    selected[selected.length - 1].refundCents += diff;
    if (selected[selected.length - 1].refundCents < 0n) selected[selected.length - 1].refundCents = 0n;
    totalCents = selected.reduce((s, r) => s + r.refundCents, 0n);
  } else if (totalCents > remainingPool) {
    const excess = totalCents - remainingPool;
    selected[selected.length - 1].refundCents = selected[selected.length - 1].refundCents > excess
      ? selected[selected.length - 1].refundCents - excess
      : 0n;
    totalCents = selected.reduce((s, r) => s + r.refundCents, 0n);
  }
  return { items: selected, totalCents, hasError: Boolean(error), error };
}

export function SaleReturnDialog({
  sale,
  open,
  onOpenChange,
  cashSession,
  onConfirm,
}) {
  const [qtyMap, setQtyMap] = useState({});
  const [reason, setReason] = useState("");
  const [refundMethod, setRefundMethod] = useState("efectivo");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);
  const [retryFn, setRetryFn] = useState(null);

  const unpaidBalance = useMemo(() => {
    if (!sale || sale.condition !== "credito") return 0;
    return Math.max(0, Math.round(((sale.total ?? 0) - (sale.paid ?? 0) - (sale.returnedCredit ?? 0)) * 100) / 100);
  }, [sale]);

  const availableMethods = useMemo(() => {
    if (!sale) return ["efectivo", "transferencia", "tarjeta"];
    if (sale.condition === "credito") {
      return unpaidBalance > 0
        ? ["credito", "efectivo", "transferencia", "tarjeta"]
        : ["efectivo", "transferencia", "tarjeta"];
    }
    return ["efectivo", "transferencia", "tarjeta"];
  }, [sale, unpaidBalance]);

  useEffect(() => {
    if (!open || !sale) return;
    setQtyMap({});
    setReason("");
    setError(null);
    setRetryFn(null);
    if (sale.condition === "credito" && unpaidBalance > 0) {
      setRefundMethod("credito");
    } else if (cashSession?.open) {
      setRefundMethod("efectivo");
    } else {
      setRefundMethod("transferencia");
    }
  }, [open, sale?.id, sale?.version]);

  const preview = useMemo(() => computeReturnPreview(sale, qtyMap), [sale, qtyMap]);
  const totalAmount = Number(money(preview.totalCents));
  const needsOpenCash = refundMethod === "efectivo" && !cashSession?.open;
  const exceedsCreditBalance = refundMethod === "credito" && preview.totalCents > cents(String(unpaidBalance));

  const linesWithAvail = useMemo(() => {
    return (sale?.lines ?? []).map((line) => {
      const sold = Number(line.quantity) || 0;
      const already = Number(line.returned) || 0;
      const avail = Math.max(0, Math.round((sold - already) * 100) / 100);
      return { ...line, sold, already, avail };
    });
  }, [sale]);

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
    if (!sale || sending || submitDisabled) return;
    setSending(true);
    setError(null);
    try {
      if (retryFn) {
        await retryFn();
      } else {
        await onConfirm({
          sale,
          reason: reason.trim(),
          refundMethod,
          cashSessionId: refundMethod === "efectivo" ? cashSession?.id : undefined,
          items: preview.items.map((i) => ({ detailId: i.detailId, quantity: i.quantity })),
        });
      }
      ue.success(`Devolución registrada en ${sale.number}`, {
        description: `Reingreso al inventario · ${formatMoney(totalAmount)} (${METHOD_LABELS[refundMethod]})`,
      });
      setRetryFn(null);
      onOpenChange(false);
    } catch (cause) {
      setError(cause?.message || "No se pudo registrar la devolución.");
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
      <DialogContent className="max-w-2xl rounded-2xl p-0 gap-0 overflow-hidden">
        <DialogHeader className="border-b border-border px-6 py-5 text-left">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent text-primary">
              <RotateCcw className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <DialogTitle className="text-base font-semibold">
                {sale ? `Devolución parcial · ${sale.number}` : "Devolución parcial"}
              </DialogTitle>
              <DialogDescription className="text-xs">
                {sale
                  ? `${sale.customerName} · ${sale.condition === "credito" ? "Crédito" : "Contado"} · Total ${formatMoney(sale.total)}${sale.returned > 0 ? ` · Ya devuelto ${formatMoney(sale.returned)}` : ""}`
                  : "Selecciona las piezas y cantidades que regresan al inventario."}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="space-y-4 overflow-y-auto px-6 py-5" style={{ maxHeight: "65dvh" }}>
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-foreground">{"Artículos a devolver"}</p>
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
              <ul className="divide-y divide-border">
                {linesWithAvail.map((line) => {
                  const val = qtyMap[line.id] ?? "";
                  return (
                    <li
                      key={line.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-sm"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="font-medium leading-snug text-foreground">{line.name}</p>
                        <p className="text-xs text-muted-foreground tabular-nums">
                          <span className="font-mono">{line.code}</span>
                          {` · Vendido: ${formatNumber(line.sold)}`}
                          {line.already > 0 ? ` · Devuelto: ${formatNumber(line.already)}` : ""}
                          {` · Disponible: ${formatNumber(line.avail)} · ${formatUnitMoney(line.priceExact ?? line.price)} c/u`}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Input
                          type="number"
                          min="0"
                          max={String(line.avail)}
                          step="any"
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
            <p className="text-xs font-semibold text-foreground">{"Forma de reembolso"}</p>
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
                {"Debes abrir la caja para reembolsar en efectivo, o elegir transferencia/tarjeta."}
              </p>
            )}
            {exceedsCreditBalance && (
              <p role="alert" className="text-xs font-medium text-primary">
                {`El saldo pendiente en CxC es ${formatMoney(unpaidBalance)}. Usa efectivo o transferencia para reembolsar montos ya abonados.`}
              </p>
            )}
          </div>

          <Field
            label="Motivo de la devolución"
            htmlFor="sale-return-reason"
            hint="Se guarda en el historial de la factura y del inventario."
          >
            <Input
              id="sale-return-reason"
              value={reason}
              disabled={sending || Boolean(retryFn)}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Ej. El cliente trajo la pieza sin usar"
              className={inputClass}
            />
            <div className="flex flex-wrap gap-1.5 pt-1">
              {RETURN_REASONS.map((r) => (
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
            <span className="text-xs font-medium text-accent-foreground">{"Monto a devolver"}</span>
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

        <DialogFooter className="border-t border-border px-6 py-4 gap-2 sm:gap-2">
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
