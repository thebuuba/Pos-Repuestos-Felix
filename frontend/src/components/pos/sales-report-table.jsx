// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { Search } from "lucide-react";
import { Input } from "../ui/input.jsx";
import { EmptyState } from "./section-card.jsx";
import { ReceiptText } from "lucide-react";
import { formatDateTime } from "../../lib/accounts.js";
import { formatMoney, formatNumber } from "../../lib/format.js";
import { cn } from "../../lib/utils.js";
import { Button } from "../ui/button.jsx";
import { Ban, Package, Printer, RotateCcw } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "../ui/dialog.jsx";
import { Field, inputClass } from "./form-field.jsx";
import { toast as ue } from "sonner";
import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { paymentLabel } from "../../lib/sales-analytics.js";
import { buildSalesProductLookup, matchSaleByQuery, parseSaleQuery, summarizeMatchedSaleLines } from "../../lib/sales-search.js";
import { useIsDesktop } from "../../lib/use-media-query.js";
var STATUS_UI = {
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
function formatMatchedLineSummary(matchedLines) {
  if (!matchedLines?.length) return "";
  const first = matchedLines[0];
  const qty = Number(first.quantity) || 0;
  const code = first.code ? `${first.code} · ` : "";
  const extra = matchedLines.length > 1 ? ` (+${matchedLines.length - 1})` : "";
  return `${code}${first.name} × ${formatNumber(qty)}${extra}`;
}
function SalesReportTable({ sales, allSales, products = [], onVoid, onReturn, onReprint, operational = false }) {
  const [params] = useSearchParams();
  const urlQuery = params.get("buscar") ?? "";
  const [query, setQuery] = useState(urlQuery);
  const [searchScope, setSearchScope] = useState("todo");
  const [limit, setLimit] = useState(15);
  useEffect(() => {
    if (urlQuery) { setQuery(urlQuery); setLimit(15); }
  }, [urlQuery]);
  const [toVoid, setToVoid] = useState(null);
  const [reason, setReason] = useState("");
  const [voiding, setVoiding] = useState(false);
  const [voidError, setVoidError] = useState(null);
  const [voidRetry, setVoidRetry] = useState(null);
  const isDesktop = useIsDesktop();
  const deferredQuery = useDeferredValue(query);
  const q = deferredQuery.trim();
  const parsedQuery = useMemo(() => parseSaleQuery(q), [q]);
  const productLookup = useMemo(() => (q ? buildSalesProductLookup(products) : null), [products, Boolean(q)]);
  const hasAllScope = Boolean(q && Array.isArray(allSales));
  const periodSaleIds = useMemo(() => {
    const set = new Set();
    for (let i = 0; i < sales.length; i += 1) set.add(sales[i].id);
    return set;
  }, [sales]);
  const allMatches = useMemo(() => {
    if (!q) return null;
    const base = Array.isArray(allSales) ? allSales : sales;
    const out = [];
    for (let i = 0; i < base.length; i += 1) {
      const s = base[i];
      const m = matchSaleByQuery(s, parsedQuery, productLookup);
      if (m.matched) out.push({ sale: s, matchedLines: m.matchedLines });
    }
    return out;
  }, [q, parsedQuery, allSales, sales, productLookup]);
  const periodMatches = useMemo(() => {
    if (!q) return sales.map((s) => ({ sale: s, matchedLines: [] }));
    if (allMatches) {
      return allMatches.filter((entry) => periodSaleIds.has(entry.sale.id));
    }
    const out = [];
    for (let i = 0; i < sales.length; i += 1) {
      const s = sales[i];
      const m = matchSaleByQuery(s, parsedQuery, productLookup);
      if (m.matched) out.push({ sale: s, matchedLines: m.matchedLines });
    }
    return out;
  }, [q, parsedQuery, sales, allMatches, periodSaleIds, productLookup]);
  const filteredEntries = q
    ? (hasAllScope && searchScope === "todo" ? allMatches : periodMatches)
    : periodMatches;
  const filteredCount = filteredEntries.length;
  const matchedSummary = useMemo(
    () => (q ? summarizeMatchedSaleLines(filteredEntries) : null),
    [q, filteredEntries],
  );
  const rows = useMemo(() => filteredEntries.slice(0, limit), [filteredEntries, limit]);
  return (
    <section className="overflow-hidden rounded-2xl border border-border bg-card">
      <div className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-base font-semibold">{"Facturas del período"}</h2>
          <p className="text-xs text-muted-foreground">
            {onReprint && onVoid
              ? "Haz clic en una factura para verla o reimprimirla. Busca por factura, NCF, cliente o código de producto."
              : onReprint
                ? "Haz clic en una factura para verla o reimprimirla. Busca por número, NCF, cliente o código de producto."
                : onVoid
                  ? "Busca por factura, cliente o código de producto. Al anular, la mercancía vuelve al inventario."
                  : "Busca por número de registro, NCF, cliente o código de producto."}
          </p>
        </div>
        <div className="relative w-full sm:w-80">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            data-shortcut-search="true"
            value={query}
            aria-label="Buscar facturas"
            onChange={(e) => { setQuery(e.target.value); setLimit(15); }}
            placeholder="Factura, NCF, cliente o código…"
            className="h-10 rounded-xl pl-9"
          />
        </div>
      </div>
      {q && (matchedSummary?.hasLineMatches || hasAllScope) && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-muted/35 px-5 py-2.5 text-xs"
          data-testid="sales-product-filter-summary"
        >
          <div className="flex flex-wrap items-center gap-2 text-muted-foreground tabular-nums">
            <Package className="h-3.5 w-3.5 shrink-0 text-primary" />
            {matchedSummary?.hasLineMatches ? (
              <span>
                <strong className="font-semibold text-foreground">{`«${q}»`}</strong>
                {`: ${formatNumber(matchedSummary.matchedLineInvoices)} ${matchedSummary.matchedLineInvoices === 1 ? "factura" : "facturas"} · `}
                <strong className="font-semibold text-foreground">{`${formatNumber(matchedSummary.netUnits)} und. vendidas`}</strong>
                {` · `}
                <strong className="font-semibold text-foreground">{formatMoney(matchedSummary.netTotal)}</strong>
              </span>
            ) : (
              <span>
                {`${formatNumber(filteredEntries.length)} ${filteredEntries.length === 1 ? "coincidencia" : "coincidencias"} para «${q}»`}
              </span>
            )}
          </div>
          {hasAllScope && (
            <div className="inline-flex items-center gap-1 rounded-lg bg-muted p-0.5">
              <button
                type="button"
                onClick={() => { setSearchScope("todo"); setLimit(15); }}
                className={cn(
                  "rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors",
                  searchScope === "todo" ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {`Todo el historial (${formatNumber(allMatches?.length ?? 0)})`}
              </button>
              <button
                type="button"
                onClick={() => { setSearchScope("periodo"); setLimit(15); }}
                className={cn(
                  "rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors",
                  searchScope === "periodo" ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {`Solo este período (${formatNumber(periodMatches.length)})`}
              </button>
            </div>
          )}
        </div>
      )}
      {rows.length === 0 ? (
        <EmptyState icon={ReceiptText} title="Sin facturas" />
      ) : !isDesktop ? (
          <div className="grid gap-3 border-t border-border p-4">
            {rows.map(({ sale: s, matchedLines }) => {
              const matchedLabel = formatMatchedLineSummary(matchedLines);
              return (
              <article
                key={s.id}
                onClick={onReprint ? () => onReprint(s) : undefined}
                className={cn(
                  "space-y-3 rounded-2xl border border-border bg-card p-4",
                  onReprint && "cursor-pointer transition-colors hover:bg-muted/30",
                )}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className={cn("font-semibold", onReprint ? "text-primary" : "text-foreground")}>{s.number}</p>
                    <p className="truncate font-mono text-[11px] text-muted-foreground">
                      {s.ncf ?? s.comprobante}
                    </p>
                    {matchedLabel && (
                      <p className="mt-1 truncate text-[11px] font-medium text-primary">
                        {matchedLabel}
                      </p>
                    )}
                  </div>
                  <span
                    className={cn(
                      "shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-medium capitalize",
                      STATUS_UI[s.status],
                    )}
                    title={s.voidReason || undefined}
                  >
                    {s.status ?? "Registrada"}
                  </span>
                </div>
                <div className="space-y-0.5 text-xs">
                  <p className="truncate text-sm font-medium text-foreground">{s.customerName}</p>
                  <p className="text-muted-foreground">
                    {formatDateTime(s.createdAt || s.date)}
                    {" · "}
                    {paymentLabel(s)}
                  </p>
                  {s.status === "anulada" && s.voidReason && (
                    <p className="text-[11px] text-muted-foreground">{`Motivo: ${s.voidReason}`}</p>
                  )}
                </div>
                <div className="flex items-center justify-between gap-2 rounded-xl bg-muted/50 px-3 py-2 text-xs tabular-nums">
                  <span className="text-muted-foreground">
                    {"ITBIS "}
                    {formatMoney(s.itbis)}
                  </span>
                  <span className="text-sm font-semibold text-foreground">
                    {formatMoney(s.total)}
                  </span>
                </div>
                {(onReprint || (onVoid && s.status !== "anulada")) && (
                  <div className="flex gap-2 pt-0.5">
                    {onReprint && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-11 flex-1 rounded-xl text-xs"
                        onClick={(e) => {
                          e.stopPropagation();
                          onReprint(s);
                        }}
                        aria-label={`Reimprimir ${s.number}`}
                      >
                        <Printer className="h-3.5 w-3.5" />
                        <span>{"Imprimir"}</span>
                      </Button>
                    )}
                    {onReturn && canReturnSale(s) && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-11 flex-1 rounded-xl text-xs"
                        onClick={(e) => {
                          e.stopPropagation();
                          onReturn(s);
                        }}
                        aria-label={`Devolver piezas de ${s.number}`}
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        <span>{"Devolver"}</span>
                      </Button>
                    )}
                    {onVoid && s.status !== "anulada" && !(s.returned > 0) && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-11 flex-1 rounded-xl text-xs hover:bg-accent hover:text-primary"
                        onClick={(e) => {
                          e.stopPropagation();
                          setToVoid(s);
                          setReason("");
                          setVoidError(null);
                        }}
                        aria-label="Anular"
                      >
                        <Ban className="h-3.5 w-3.5" />
                        <span>{"Anular"}</span>
                      </Button>
                    )}
                  </div>
                )}
              </article>
              );
            })}
          </div>
      ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] text-sm">
            <thead>
              <tr className="border-y border-border bg-muted/50 text-left text-xs text-muted-foreground">
                <th className="px-5 py-2.5 font-medium">{"Factura"}</th>
                <th className="px-3 py-2.5 font-medium">{"Fecha"}</th>
                <th className="px-3 py-2.5 font-medium">{"Cliente"}</th>
                <th className="px-3 py-2.5 font-medium">{"Pago"}</th>
                <th className="px-3 py-2.5 text-right font-medium">
                  {"ITBIS"}
                </th>
                <th className="px-3 py-2.5 text-right font-medium">
                  {"Total"}
                </th>
                <th className="px-3 py-2.5 font-medium">{"Estado"}</th>
                <th className="w-24 px-5 py-2.5 text-right font-medium" />
              </tr>
            </thead>
            <tbody>
              {rows.map(({ sale: s, matchedLines }) => {
                const matchedLabel = formatMatchedLineSummary(matchedLines);
                return (
                <tr
                  className={cn(
                    "border-b border-border last:border-0 hover:bg-muted/30",
                    onReprint && "cursor-pointer",
                  )}
                  onClick={onReprint ? () => onReprint(s) : undefined}
                  key={s.id}
                >
                  <td className="px-5 py-3">
                    <p className={cn("font-medium", onReprint && "text-primary hover:underline")}>{s.number}</p>
                    <p className="font-mono text-[11px] text-muted-foreground">
                      {s.ncf ?? s.comprobante}
                    </p>
                    {matchedLabel && (
                      <p className="mt-0.5 max-w-[240px] truncate text-[11px] font-medium text-primary" title={matchedLabel}>
                        {matchedLabel}
                      </p>
                    )}
                  </td>
                  <td className="px-3 py-3 text-muted-foreground">
                    {formatDateTime(s.createdAt || s.date)}
                  </td>
                  <td className="max-w-[200px] truncate px-3 py-3">
                    {s.customerName}
                  </td>
                  <td className="px-3 py-3 text-muted-foreground">
                    {paymentLabel(s)}
                  </td>
                  <td className="px-3 py-3 text-right tabular-nums text-muted-foreground">
                    {formatMoney(s.itbis)}
                  </td>
                  <td className="px-3 py-3 text-right font-semibold tabular-nums">
                    {formatMoney(s.total)}
                  </td>
                  <td className="px-3 py-3">
                    <span
                      className={cn(
                        "rounded-full border px-2.5 py-0.5 text-[11px] font-medium capitalize",
                        STATUS_UI[s.status],
                      )}
                      title={s.voidReason || undefined}
                    >
                      {s.status ?? "Registrada"}
                    </span>
                    {s.returned > 0 && (
                      <p className="mt-1 text-[11px] font-medium text-amber-700 dark:text-amber-400 tabular-nums">
                        {`Devuelto ${formatMoney(s.returned)}`}
                      </p>
                    )}
                    {s.status === "anulada" && s.voidReason && (
                      <p className="mt-1 max-w-[180px] truncate text-[11px] text-muted-foreground">
                        {s.voidReason}
                      </p>
                    )}
                  </td>
                  <td className="px-5 py-3 text-right">
                    <div className="inline-flex items-center justify-end gap-1">
                      {onReprint && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-muted-foreground hover:bg-muted hover:text-foreground"
                          onClick={(e) => {
                            e.stopPropagation();
                            onReprint(s);
                          }}
                          title={`Reimprimir ${s.number}`}
                          aria-label={`Reimprimir ${s.number}`}
                        >
                          <Printer className="h-4 w-4" />
                        </Button>
                      )}
                      {onReturn && canReturnSale(s) && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-muted-foreground hover:bg-muted hover:text-foreground"
                          onClick={(e) => {
                            e.stopPropagation();
                            onReturn(s);
                          }}
                          title={`Devolver piezas de ${s.number}`}
                          aria-label={`Devolver piezas de ${s.number}`}
                        >
                          <RotateCcw className="h-4 w-4" />
                        </Button>
                      )}
                      {onVoid && s.status !== "anulada" && !(s.returned > 0) && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8 text-muted-foreground hover:bg-accent hover:text-primary"
                          onClick={(e) => {
                            e.stopPropagation();
                            setToVoid(s);
                            setReason("");
                            setVoidError(null);
                          }}
                          title="Anular"
                          aria-label="Anular"
                        >
                          <Ban />
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
          </div>
      )}
      <div className="flex items-center justify-between border-t border-border px-5 py-3 text-xs text-muted-foreground">
        <span>
          {"Mostrando "}
          {rows.length}
          {" de "}
          {filteredCount}
        </span>
        {filteredCount > limit && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setLimit((l) => l + 15)}
          >
            {"Ver más"}
          </Button>
        )}
      </div>
      <Dialog
        open={Boolean(toVoid)}
        onOpenChange={(o) => {
          if (!o && !voiding) {
            setToVoid(null);
            setReason("");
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
          <Field
            label="Motivo de anulación"
            htmlFor="void-sale-reason"
            hint="Se guarda en el historial de la factura."
          >
            <Input
              id="void-sale-reason"
              value={reason}
              disabled={voiding || Boolean(voidRetry)}
              onChange={(e) => setReason(e.target.value)}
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
                setReason("");
                setVoidError(null);
                setVoidRetry(null);
              }}
            >
              {"Cancelar"}
            </Button>
            <Button
              type="button"
              className="rounded-xl bg-primary text-primary-foreground hover:bg-primary/90"
              disabled={voiding || (!voidRetry && operational && !reason.trim())}
              onClick={async () => {
                if (!toVoid || voiding) return;
                if (!voidRetry && operational && !reason.trim()) {
                  setVoidError("Indica el motivo de la anulación.");
                  return;
                }
                setVoiding(true);
                setVoidError(null);
                try {
                  if (voidRetry) await voidRetry();
                  else await onVoid(toVoid, reason.trim() || "Anulada por el usuario");
                  ue.success(`Factura ${toVoid.number} anulada`);
                  setToVoid(null);
                  setReason("");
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
    </section>
  );
}
export { SalesReportTable };
