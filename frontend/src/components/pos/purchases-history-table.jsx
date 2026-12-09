// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { SectionCard } from "./section-card.jsx";
import { Eye, ReceiptText, Search, X } from "lucide-react";
import { EmptyState } from "./section-card.jsx";
import { formatDate } from "../../lib/accounts.js";
import { cn } from "../../lib/utils.js";
import { formatMoney, formatNumber } from "../../lib/format.js";
import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { Button } from "../ui/button.jsx";
import { Input } from "../ui/input.jsx";
import { PurchaseInvoiceDialog } from "./purchase-invoice-dialog.jsx";
const INITIAL_VISIBLE = 50;
const DESKTOP_MQ = "(min-width: 1024px)";
function summarizePurchaseLines(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return "Sin desglose de artículos";
  const preview = lines
    .slice(0, 2)
    .map((line) => `${formatNumber(Number(line.quantity) || 0)}× ${line.name || line.code || "Artículo"}`);
  const extra = lines.length - 2;
  return extra > 0 ? `${preview.join(", ")} +${extra} más` : preview.join(", ");
}
function useIsDesktopHistory() {
  const [desktop, setDesktop] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(DESKTOP_MQ).matches
      : true,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return undefined;
    const mq = window.matchMedia(DESKTOP_MQ);
    const sync = () => setDesktop(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  return desktop;
}
function PurchasesHistoryTable({ purchases, suppliers, business, canVoid = false, canReturn = false, onVoidPurchase, onReturnPurchase, onPrintBarcodes }) {
  const [selectedId, setSelectedId] = useState(null);
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const deferredQuery = useDeferredValue(query);
  const isDesktop = useIsDesktopHistory();
  const suppliersById = useMemo(() => new Map(suppliers.map((s) => [s.id, s])), [suppliers]);
  const supplierName = (id) => suppliersById.get(id)?.name ?? "—";
  const selectedPurchase = useMemo(
    () => purchases.find((p) => p.id === selectedId) ?? null,
    [purchases, selectedId],
  );
  const q = deferredQuery.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!q) return purchases;
    return purchases.filter((p) => {
      const sName = p.supplierName ?? supplierName(p.supplierId);
      if ([p.number, p.supplierInvoice, sName].some((v) => String(v || "").toLowerCase().includes(q))) {
        return true;
      }
      return Array.isArray(p.lines) && p.lines.some((line) =>
        [line.name, line.code, line.reference].some((v) => String(v || "").toLowerCase().includes(q)),
      );
    });
  }, [purchases, q, suppliersById]);
  const visible = useMemo(
    () => (showAll || q ? filtered : filtered.slice(0, INITIAL_VISIBLE)),
    [filtered, showAll, q],
  );
  return (
    <SectionCard
      title="Compras registradas"
      description="Ve las piezas de cada factura al instante o toca una compra para ver su desglose completo, imprimir o devolver."
      icon={ReceiptText}
      actions={
        purchases.length > 0 ? (
          <div className="relative w-full sm:w-72">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => { setQuery(e.target.value); setShowAll(false); }}
              placeholder="Buscar factura, suplidor o pieza…"
              aria-label="Buscar compras registradas"
              className={cn("h-9 rounded-xl bg-background pl-8 text-xs", query && "pr-8")}
            />
            {query && (
              <button
                type="button"
                aria-label="Limpiar búsqueda de compras"
                onClick={() => setQuery("")}
                className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        ) : undefined
      }
      bodyClassName="p-0 pt-4"
    >
      {purchases.length === 0 ? (
        <EmptyState icon={ReceiptText} title="Aún no hay compras" />
      ) : filtered.length === 0 ? (
        <EmptyState icon={ReceiptText} title="Sin compras que coincidan" description="Prueba con otro número de factura, suplidor o pieza." />
      ) : (
        <>
          {!isDesktop ? (
          <div className="grid gap-3 border-t border-border p-4">
            {visible.map((p) => {
              const isVoided = p.status === "anulada";
              const piecesSummary = summarizePurchaseLines(p.lines);
              return (
                <button
                  type="button"
                  key={p.id}
                  onClick={() => setSelectedId(p.id)}
                  aria-label={`Ver factura de ${p.number}`}
                  className={cn(
                    "w-full space-y-2.5 rounded-2xl border border-border bg-card p-4 text-left transition-colors hover:bg-muted/30",
                    isVoided && "opacity-65",
                  )}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="font-semibold text-primary">{p.number}</p>
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        {p.supplierInvoice || "Sin número"}
                      </p>
                    </div>
                    <span
                      className={cn(
                        "shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-medium",
                        isVoided
                          ? "border-destructive/40 bg-destructive/10 text-destructive"
                          : p.condition === "credito"
                            ? "border-foreground/50"
                            : p.condition === "contado"
                              ? "border-emerald-600/40 text-emerald-700 dark:text-emerald-400"
                              : "text-muted-foreground",
                      )}
                    >
                      {isVoided
                        ? "Anulada"
                        : p.condition === "credito"
                          ? "Crédito"
                          : p.condition === "contado"
                            ? "Al contado"
                            : "Sin registrar"}
                    </span>
                  </div>
                  <div className="space-y-0.5">
                    <p className="truncate text-sm font-medium text-foreground">
                      {p.supplierName ?? supplierName(p.supplierId)}
                    </p>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {formatDate(p.date)} · {p.lines.length} {p.lines.length === 1 ? "línea" : "líneas"}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      {piecesSummary}
                    </p>
                  </div>
                  <div className="flex items-center justify-between gap-2 border-t border-border/60 pt-2.5">
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-primary">
                      <Eye className="h-3.5 w-3.5" />
                      <span>{"Ver piezas"}</span>
                    </span>
                    <span className={cn("text-sm font-semibold tabular-nums text-foreground", isVoided && "line-through text-muted-foreground")}>
                      {formatMoney(p.total)}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
          ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[780px] text-sm">
            <thead>
              <tr className="border-y border-border bg-muted/50 text-left text-xs text-muted-foreground">
                <th className="px-5 py-2.5 font-medium">{"No."}</th>
                <th className="px-3 py-2.5 font-medium">{"Fecha"}</th>
                <th className="px-3 py-2.5 font-medium">{"Suplidor y piezas"}</th>
                <th className="px-3 py-2.5 font-medium">{"Factura"}</th>
                <th className="px-3 py-2.5 text-center font-medium">{"Líneas"}</th>
                <th className="px-3 py-2.5 font-medium">{"Condición"}</th>
                <th className="px-3 py-2.5 text-right font-medium">
                  {"Total"}
                </th>
                <th className="w-28 px-5 py-2.5 text-right font-medium" />
              </tr>
            </thead>
            <tbody>
              {visible.map((p) => {
                const isVoided = p.status === "anulada";
                const piecesSummary = summarizePurchaseLines(p.lines);
                return (
                  <tr
                    key={p.id}
                    onClick={() => setSelectedId(p.id)}
                    className={cn(
                      "cursor-pointer border-b border-border hover:bg-muted/30",
                      isVoided && "opacity-65",
                    )}
                  >
                    <td className="px-5 py-3 font-medium">
                      <button
                        type="button"
                        aria-label={`Ver factura de ${p.number}`}
                        className="text-left font-semibold text-primary hover:underline"
                      >
                        {p.number}
                      </button>
                    </td>
                    <td className="px-3 py-3 text-muted-foreground whitespace-nowrap">
                      {formatDate(p.date)}
                    </td>
                    <td className="px-3 py-3 max-w-[340px]">
                      <p className="truncate font-medium text-foreground">
                        {p.supplierName ?? supplierName(p.supplierId)}
                      </p>
                      <p className="truncate text-xs text-muted-foreground" title={piecesSummary}>
                        {piecesSummary}
                      </p>
                    </td>
                    <td className="px-3 py-3 font-mono text-xs text-muted-foreground">
                      {p.supplierInvoice || "—"}
                    </td>
                    <td className="px-3 py-3 text-center text-xs font-medium tabular-nums text-muted-foreground">
                      {p.lines.length}
                    </td>
                    <td className="px-3 py-3">
                      <span
                        className={cn(
                          "rounded-full border px-2.5 py-0.5 text-[11px] font-medium",
                          isVoided
                            ? "border-destructive/40 bg-destructive/10 text-destructive"
                            : p.condition === "credito"
                              ? "border-foreground/50"
                              : p.condition === "contado"
                                ? "border-emerald-600/40 text-emerald-700 dark:text-emerald-400"
                                : "text-muted-foreground",
                        )}
                      >
                        {isVoided
                          ? "Anulada"
                          : p.condition === "credito"
                            ? "Crédito"
                            : p.condition === "contado"
                              ? "Al contado"
                              : "Sin registrar"}
                      </span>
                    </td>
                    <td className={cn("px-3 py-3 text-right font-semibold tabular-nums whitespace-nowrap", isVoided && "line-through text-muted-foreground")}>
                      {formatMoney(p.total)}
                    </td>
                    <td className="px-5 py-3 text-right" onClick={(e) => e.stopPropagation()}>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-8 rounded-lg bg-card px-2.5 text-xs"
                        aria-label={`Ver piezas de ${p.number}`}
                        onClick={() => setSelectedId(p.id)}
                      >
                        <Eye className="h-3.5 w-3.5 text-muted-foreground" />
                        <span>{"Ver piezas"}</span>
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-3 text-xs text-muted-foreground">
            <span>
              {q
                ? `${filtered.length} de ${purchases.length} compras coinciden`
                : showAll || filtered.length <= INITIAL_VISIBLE
                  ? `${filtered.length} ${filtered.length === 1 ? "compra" : "compras"}`
                  : `Mostrando ${visible.length} de ${filtered.length} compras`}
            </span>
            {!q && !showAll && filtered.length > INITIAL_VISIBLE && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-7 rounded-lg px-2.5 text-xs"
                onClick={() => setShowAll(true)}
              >
                {`Ver todas (${filtered.length})`}
              </Button>
            )}
          </div>
        </>
      )}
      {selectedPurchase && (
        <PurchaseInvoiceDialog
          purchase={selectedPurchase}
          supplier={suppliersById.get(selectedPurchase.supplierId) ?? null}
          business={business}
          open={true}
          onOpenChange={(open) => { if (!open) setSelectedId(null); }}
          canVoid={canVoid}
          canReturn={canReturn}
          onVoid={onVoidPurchase}
          onReturn={onReturnPurchase ? (p) => { setSelectedId(null); onReturnPurchase(p); } : undefined}
          onPrintBarcodes={onPrintBarcodes ? (p, line) => { setSelectedId(null); onPrintBarcodes(p, line); } : undefined}
        />
      )}
    </SectionCard>
  );
}
export { PurchasesHistoryTable };
