import { useEffect, useRef, useState } from "react";
import { SlidersHorizontal } from "lucide-react";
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
import { formatNumber } from "../../lib/format.js";
import { cn } from "../../lib/utils.js";

const QUICK_REASONS = [
  "Faltante / sin existencia",
  "Conteo físico",
  "Merma / daño",
  "Uso interno",
  "Error de digitación",
];

export function QuickStockAdjustDialog({
  product,
  open,
  onOpenChange,
  pinEditActive = false,
  onSave,
}) {
  const [mode, setMode] = useState("remove"); // 'remove' | 'add'
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("Faltante / sin existencia");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);
  const [retryPayload, setRetryPayload] = useState(null);
  const qtyInputRef = useRef(null);

  useEffect(() => {
    if (!open || !product) return;
    setMode("remove");
    setValue("");
    setReason("Faltante / sin existencia");
    setError(null);
    setRetryPayload(null);
  }, [open, product?.id, product?.version]);

  const currentStock = Number(product?.stock) || 0;
  const trimmed = value.trim();
  const parsed = Number(trimmed);
  const validNum = trimmed !== "" && Number.isFinite(parsed) && parsed >= 0;
  const nextStock = !validNum
    ? null
    : mode === "remove"
      ? Math.round((currentStock - parsed) * 100) / 100
      : Math.round((currentStock + parsed) * 100) / 100;
  const delta = nextStock === null ? 0 : Math.round((nextStock - currentStock) * 100) / 100;
  const invalidNegative = nextStock !== null && nextStock < 0;
  const noChange = nextStock !== null && delta === 0;

  const submitDisabled = sending || (!retryPayload && (!validNum || invalidNegative || noChange || !reason.trim()));

  const handleConfirm = async () => {
    if (!product || submitDisabled) return;
    setSending(true);
    setError(null);
    const payload = retryPayload ?? {
      databaseId: product.databaseId,
      id: product.id,
      version: product.version,
      code: product.code,
      reference: product.reference ?? "",
      name: product.name,
      brand: product.brand ?? "",
      category: product.category ?? "",
      location: product.location ?? "",
      cost: product.costExact ?? String(product.cost),
      stock: String(nextStock),
      minStock: String(product.minStock ?? 0),
      notifyMinStock: product.notifyMinStock !== false,
      taxable: product.taxable,
      prices: product.prices,
      pricesExact: product.pricesExact,
      altCodes: product.altCodes ?? [],
      adjustmentReason: reason.trim(),
    };
    try {
      const saved = await onSave(payload);
      const fallbackFinal = nextStock ?? (Number.isFinite(parsed) ? parsed : Number(payload.stock));
      const finalStock = saved?.result?.resolvedStock ?? fallbackFinal;
      setRetryPayload(null);
      ue.success("Existencia ajustada", {
        description: `${product.name}: ${formatNumber(currentStock)} → ${formatNumber(finalStock)} uds.`,
      });
      onOpenChange(false);
    } catch (cause) {
      if (cause?.cancelled) return;
      setError(cause?.message || "No se pudo ajustar la existencia.");
      if (cause?.uncertain) setRetryPayload(payload);
      else if (cause?.definitive) setRetryPayload(null);
    } finally {
      setSending(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !sending) onOpenChange(false);
      }}
    >
      <DialogContent className="max-w-md rounded-2xl">
        <DialogHeader className="text-left">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent text-primary">
              <SlidersHorizontal className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <DialogTitle className="text-base font-semibold">{"Ajustar existencia"}</DialogTitle>
              <DialogDescription className="text-xs truncate">
                {product ? `${product.code} · ${product.name}` : ""}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-1 rounded-xl bg-muted p-1">
            {[
              { id: "remove", label: "Sacar unidades" },
              { id: "add", label: "Agregar unidades" },
            ].map((tab) => (
              <button
                key={tab.id}
                type="button"
                disabled={sending}
                aria-pressed={mode === tab.id}
                onClick={() => {
                  setMode(tab.id);
                  setValue("");
                  if (tab.id === "remove" && !reason.trim()) setReason("Faltante / sin existencia");
                  if (tab.id === "add" && (!reason.trim() || reason === "Faltante / sin existencia")) setReason("Conteo físico");
                  window.requestAnimationFrame(() => qtyInputRef.current?.focus());
                }}
                className={cn(
                  "h-9 rounded-lg text-xs font-medium transition-colors",
                  mode === tab.id
                    ? "bg-card text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex items-end gap-2">
            <Field
              label={mode === "remove" ? "Unidades a sacar" : "Unidades a agregar"}
              htmlFor="quick-stock-qty"
              className="flex-1"
            >
              <div className="relative">
                <Input
                  id="quick-stock-qty"
                  ref={qtyInputRef}
                  type="text"
                  inputMode="decimal"
                  autoComplete="off"
                  autoFocus
                  disabled={sending}
                  placeholder="0"
                  value={value}
                  onChange={(e) => {
                    const raw = e.target.value.replace(/[^0-9.]/g, "");
                    const firstDot = raw.indexOf(".");
                    const singleDot = firstDot === -1 ? raw : raw.slice(0, firstDot + 1) + raw.slice(firstDot + 1).replace(/\./g, "");
                    setValue(singleDot);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !submitDisabled) {
                      e.preventDefault();
                      handleConfirm();
                    }
                  }}
                  className={cn(inputClass, "tabular-nums")}
                />
              </div>
            </Field>
            {currentStock > 0 && (
              <Button
                type="button"
                variant="outline"
                disabled={sending}
                onClick={() => {
                  setMode("remove");
                  setValue(String(currentStock));
                  setReason("Faltante / sin existencia");
                }}
                className="h-10 rounded-xl text-xs whitespace-nowrap"
              >
                {"Poner en 0"}
              </Button>
            )}
          </div>

          <div className="flex items-center justify-between rounded-xl border border-border bg-muted/40 px-3.5 py-2.5 text-xs">
            <span className="text-muted-foreground">
              {`En sistema: ${formatNumber(currentStock)} uds.`}
            </span>
            <span
              className={cn(
                "font-semibold tabular-nums",
                invalidNegative
                  ? "text-primary"
                  : delta < 0
                    ? "text-amber-700 dark:text-amber-400"
                    : delta > 0
                      ? "text-emerald-700 dark:text-emerald-400"
                      : "text-muted-foreground",
              )}
            >
              {nextStock === null
                ? "—"
                : invalidNegative
                  ? "Supera la existencia actual"
                  : `Quedará en ${formatNumber(nextStock)} uds. (${delta > 0 ? `+${formatNumber(delta)}` : formatNumber(delta)})`}
            </span>
          </div>

          <Field
            label="Motivo del ajuste"
            htmlFor="quick-stock-reason"
            hint="Se registra en el historial de movimientos del artículo."
          >
            <Input
              id="quick-stock-reason"
              value={reason}
              disabled={sending}
              onChange={(e) => setReason(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !submitDisabled) {
                  e.preventDefault();
                  handleConfirm();
                }
              }}
              placeholder="Ej. No había existencia en tramo"
              className={inputClass}
            />
            <div className="flex flex-wrap gap-1.5 pt-1">
              {QUICK_REASONS.map((r) => (
                <button
                  key={r}
                  type="button"
                  disabled={sending}
                  onClick={() => setReason(r)}
                  className="rounded-full border border-border px-2.5 py-1 text-[11px] text-muted-foreground hover:text-foreground"
                >
                  {r}
                </button>
              ))}
            </div>
          </Field>

          {error && (
            <p role="alert" className="text-xs font-medium text-primary">
              {error}
            </p>
          )}
        </div>

        <DialogFooter className="gap-2 sm:gap-2">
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
            {sending ? "Guardando…" : "Guardar ajuste"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
