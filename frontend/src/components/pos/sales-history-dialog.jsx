import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { Ban, Printer, ReceiptText, RotateCcw, Search } from "lucide-react";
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
import { formatDateTime } from "../../lib/accounts.js";
import { formatMoney, formatNumber } from "../../lib/format.js";
import { businessDay, paymentLabel } from "../../lib/sales-analytics.js";
import { buildSalesProductLookup, matchSaleByQuery } from "../../lib/sales-search.js";
import { cn } from "../../lib/utils.js";

const STATUS_UI = {
  pagada: "border-emerald-600/40 text-emerald-700 dark:text-emerald-400",
  pendiente: "border-foreground/50 text-foreground",
  anulada: "border-primary/50 text-primary line-through",
};

function canReturnSale(sale) {
  if (!sale || sale.status === "anulada") return false;
  const lines = sale.lines ?? [];
  if (!lines.length || lines.some((l) => l.code === "CXC-NETPOS")) return false;
  return lines.some((l) => (Number(l.quantity) || 0) - (Number(l.returned) || 0) > 0.0001);
}

export function SalesHistoryDialog(props) {
  if (!props.open) return null;
  return <SalesHistoryDialogBody {...props} />;
}

function SalesHistoryDialogBody({ open, onOpenChange, sales, products = [], onSelect, onReturn = null, onVoid = null }) {
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [scope, setScope] = useState("hoy");
  const [highlight, setHighlight] = useState(0);
  const [toVoid, setToVoid] = useState(null);
  const [voidReason, setVoidReason] = useState("");
  const [voiding, setVoiding] = useState(false);
  const [voidError, setVoidError] = useState(null);
  const [voidRetry, setVoidRetry] = useState(null);
  const searchRef = useRef(null);
  const today = businessDay();
  const deferredCleanQuery = deferredQuery.trim();
  const productLookup = useMemo(
    () => (deferredCleanQuery ? buildSalesProductLookup(products) : null),
    [products, Boolean(deferredCleanQuery)],
  );

  const filtered = useMemo(() => {
    const q = deferredCleanQuery;
    const out = [];
    for (const s of sales ?? []) {
      if (scope !== "todas") {
        const day = businessDay(s.date);
        if (day < today) break;
        if (day !== today) continue;
      }
      const m = matchSaleByQuery(s, q, productLookup);
      if (m.matched) {
        out.push({ sale: s, matchedLines: m.matchedLines });
        if (out.length >= 40) break;
      }
    }
    return out;
  }, [sales, scope, today, deferredCleanQuery, productLookup]);

  useEffect(() => {
    if (!open) return;
    setHighlight(0);
    window.requestAnimationFrame(() => searchRef.current?.focus());
  }, [open]);

  useEffect(() => {
    setHighlight((h) => Math.max(0, Math.min(h, Math.max(0, filtered.length - 1))));
  }, [filtered.length]);

  return (
    <>
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setQuery("");
        onOpenChange(next);
      }}
    >
      <DialogContent className="sales-history-dialog max-w-2xl rounded-2xl p-0 gap-0 overflow-hidden">
        <DialogHeader className="px-6 pt-6 pb-4">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent text-primary">
              <ReceiptText className="h-5 w-5" />
            </span>
            <div className="min-w-0 text-left">
              <DialogTitle className="text-lg">{"Facturas recientes"}</DialogTitle>
              <DialogDescription className="text-xs">
                {"Busca una venta (↑ ↓ y Enter para reimprimir) o registra una devolución."}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="space-y-3 border-y border-border bg-muted/50 px-6 py-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                ref={searchRef}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setHighlight(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown" && filtered.length > 0) {
                    e.preventDefault();
                    setHighlight((h) => Math.min(h + 1, filtered.length - 1));
                  } else if (e.key === "ArrowUp" && filtered.length > 0) {
                    e.preventDefault();
                    setHighlight((h) => Math.max(h - 1, 0));
                  } else if (e.key === "Enter" && filtered.length > 0) {
                    e.preventDefault();
                    const picked = filtered[highlight]?.sale ?? filtered[0]?.sale;
                    if (picked) onSelect(picked);
                  }
                }}
                aria-label="Buscar factura para reimprimir"
                placeholder="Factura, NCF, cliente o código…"
                className="h-10 rounded-xl bg-card pl-9"
              />
            </div>
            <div className="flex rounded-full bg-card p-1 shadow-sm ring-1 ring-border">
              {[
                { value: "hoy", label: "Hoy" },
                { value: "todas", label: "Todas" },
              ].map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={scope === option.value}
                  onClick={() => setScope(option.value)}
                  className={cn(
                    "h-8 rounded-full px-3.5 text-xs font-medium transition-colors",
                    scope === option.value
                      ? "bg-foreground text-background"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="sales-history-list overflow-y-auto px-6 py-4">
          {filtered.length === 0 ? (
            <div className="py-12 text-center">
              <p className="text-sm font-medium text-foreground">
                {scope === "hoy" && !query.trim()
                  ? "No hay facturas registradas hoy"
                  : "No se encontraron facturas"}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {scope === "hoy" && !query.trim()
                  ? "Cambia a «Todas» para buscar ventas de días anteriores."
                  : "Prueba con otro número de factura, NCF, cliente o código de producto."}
              </p>
              {scope === "hoy" && !query.trim() && (sales?.length ?? 0) > 0 && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-3 rounded-xl"
                  onClick={() => setScope("todas")}
                >
                  {"Ver todas las facturas"}
                </Button>
              )}
            </div>
          ) : (
            <div className="space-y-2.5">
              {filtered.map(({ sale, matchedLines }, index) => {
                const returnable = Boolean(onReturn) && canReturnSale(sale);
                const voidable = Boolean(onVoid) && sale.status !== "anulada" && !(sale.returned > 0);
                const firstMatch = matchedLines?.[0] ?? null;
                return (
                <div
                  key={sale.id}
                  onMouseEnter={() => setHighlight(index)}
                  className={cn(
                    "flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card p-4 transition-colors hover:bg-muted/50",
                    highlight === index ? "border-primary/50 bg-accent/60" : "border-border",
                  )}
                >
                  <button
                    type="button"
                    className="min-w-0 flex-1 text-left"
                    onClick={() => onSelect(sale)}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-foreground">
                        {sale.number}
                      </span>
                      <span
                        className={cn(
                          "rounded-full border px-2.5 py-0.5 text-[11px] font-medium capitalize",
                          STATUS_UI[sale.status],
                        )}
                      >
                        {sale.status ?? "Registrada"}
                      </span>
                      {sale.returned > 0 && (
                        <span className="rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-400 tabular-nums">
                          {`Devuelto ${formatMoney(sale.returned)}`}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 truncate text-sm text-foreground">
                      {sale.customerName}
                    </p>
                    {firstMatch && (
                      <p className="mt-0.5 truncate text-[11px] font-medium text-primary">
                        {`${firstMatch.code ? `${firstMatch.code} · ` : ""}${firstMatch.name} × ${formatNumber(firstMatch.quantity)}${matchedLines.length > 1 ? ` (+${matchedLines.length - 1})` : ""}`}
                      </p>
                    )}
                    <p className="text-xs text-muted-foreground">
                      {formatDateTime(sale.createdAt || sale.date)}
                      {" · "}
                      {paymentLabel(sale)}
                      {sale.ncf ? ` · ${sale.ncf}` : ""}
                    </p>
                  </button>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <span
                      className={cn(
                        "text-sm font-semibold tabular-nums",
                        sale.status === "anulada" && "text-muted-foreground line-through",
                      )}
                    >
                      {formatMoney(sale.total)}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-9 rounded-xl px-3 text-xs"
                      aria-label={`Reimprimir ${sale.number}`}
                      onClick={() => onSelect(sale)}
                    >
                      <Printer className="h-3.5 w-3.5" />
                      <span>{"Reimprimir"}</span>
                    </Button>
                    {returnable && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-9 rounded-xl px-2.5 text-xs"
                        aria-label={`Devolver piezas de ${sale.number}`}
                        title="Devolución parcial de piezas"
                        onClick={() => onReturn(sale)}
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        <span>{"Devolver"}</span>
                      </Button>
                    )}
                    {voidable && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="h-9 w-9 rounded-xl text-muted-foreground hover:bg-accent hover:text-primary"
                        aria-label={`Anular ${sale.number}`}
                        title="Anular factura completa"
                        onClick={() => {
                          setToVoid(sale);
                          setVoidReason("");
                          setVoidError(null);
                          setVoidRetry(null);
                        }}
                      >
                        <Ban className="h-4 w-4" />
                      </Button>
                    )}
                  </div>
                </div>
                );
              })}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
    <Dialog
      open={Boolean(toVoid)}
      onOpenChange={(next) => {
        if (!next && !voiding) {
          setToVoid(null);
          setVoidReason("");
          setVoidError(null);
          setVoidRetry(null);
        }
      }}
    >
      <DialogContent className="max-w-md rounded-2xl">
        <DialogHeader>
          <DialogTitle>{`¿Anular la factura ${toVoid?.number ?? ""}?`}</DialogTitle>
          <DialogDescription>
            {"La mercancía regresará al inventario y, si era a crédito, se revierte la cuenta por cobrar."}
          </DialogDescription>
        </DialogHeader>
        <Field label="Motivo de anulación" htmlFor="history-void-reason">
          <Input
            id="history-void-reason"
            value={voidReason}
            disabled={voiding || Boolean(voidRetry)}
            onChange={(e) => setVoidReason(e.target.value)}
            placeholder="Ej. Error en artículo o precio"
            className={inputClass}
            autoFocus
          />
        </Field>
        {voidError && (
          <p role="alert" className="text-sm text-primary">
            {voidError}
          </p>
        )}
        <DialogFooter className="gap-2 sm:gap-2">
          <Button
            type="button"
            variant="outline"
            className="rounded-xl"
            disabled={voiding}
            onClick={() => {
              setToVoid(null);
              setVoidReason("");
              setVoidError(null);
              setVoidRetry(null);
            }}
          >
            {"Cancelar"}
          </Button>
          <Button
            type="button"
            className="rounded-xl bg-primary text-primary-foreground hover:bg-primary/90"
            disabled={voiding || (!voidRetry && !voidReason.trim())}
            onClick={async () => {
              if (!toVoid || voiding || (!voidRetry && !voidReason.trim()) || !onVoid) return;
              setVoiding(true);
              setVoidError(null);
              try {
                if (voidRetry) await voidRetry();
                else await onVoid(toVoid, voidReason.trim());
                ue.success(`Factura ${toVoid.number} anulada`);
                setToVoid(null);
                setVoidReason("");
                setVoidRetry(null);
              } catch (cause) {
                setVoidError(cause?.message || "No se pudo anular la factura.");
                if (cause?.uncertain && typeof cause.retry === "function") {
                  setVoidRetry(() => cause.retry);
                } else if (cause?.definitive) {
                  setVoidRetry(null);
                }
              } finally {
                setVoiding(false);
              }
            }}
          >
            {voiding ? "Anulando…" : voidRetry ? "Reintentar anulación" : "Anular factura"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </>
  );
}
