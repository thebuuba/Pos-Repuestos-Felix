import { useMemo, useState } from "react";
import { Check, Plus, Search, Sparkles, X } from "lucide-react";
import { toast as ue } from "sonner";
import { cn } from "../../lib/utils.js";
import { formatNumber, formatUnitMoney } from "../../lib/format.js";
import { Button } from "../ui/button.jsx";
import { Input } from "../ui/input.jsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.jsx";

const TABS = [
  { id: "all", label: "Todos" },
  { id: "urgent", label: "Urgentes" },
  { id: "manual", label: "Bajo mínimo" },
  { id: "out", label: "Agotados" },
];

function normalize(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

export function RestockRecommendationsDialog({
  open,
  onOpenChange,
  insights,
  existingQuantities = null,
  onAddToPurchase = null,
  onApplySuggestedMin = null,
}) {
  const [tab, setTab] = useState("all");
  const [query, setQuery] = useState("");
  const [qtyDrafts, setQtyDrafts] = useState({});
  const [savingMinId, setSavingMinId] = useState(null);

  const items = insights?.recommendations ?? [];
  const filtered = useMemo(() => {
    if (!open) return [];
    const q = normalize(query.trim());
    return items.filter((item) => {
      if (tab === "urgent" && item.urgency !== "critical" && item.urgency !== "high") return false;
      if (tab === "manual" && item.bucket !== "manual") return false;
      if (tab === "out" && item.stock > 0) return false;
      if (!q) return true;
      const p = item.product;
      return (
        normalize(p.name).includes(q) ||
        normalize(p.code).includes(q) ||
        normalize(p.reference).includes(q)
      );
    });
  }, [open, items, tab, query]);

  if (!open) return null;

  const handleAdd = (item) => {
    if (!onAddToPurchase) return;
    const raw = qtyDrafts[item.product.id] ?? String(item.recommendedOrderQty);
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) {
      ue.error("Indica una cantidad válida mayor que 0.");
      return;
    }
    const ok = onAddToPurchase(item.product, String(raw));
    if (ok) {
      ue.success("Agregado a la compra", {
        description: `${item.product.name} · ${formatNumber(num)} uds.`,
      });
    }
  };

  const handleApplyMin = async (item) => {
    if (!onApplySuggestedMin || item.suggestedMin == null || savingMinId != null) return;
    setSavingMinId(item.product.id);
    try {
      await onApplySuggestedMin(item.product, item.suggestedMin);
      ue.success("Mínimo actualizado", {
        description: `${item.product.name}: mínimo ahora en ${formatNumber(item.suggestedMin)} uds.`,
      });
    } catch (err) {
      if (err?.cancelled) return;
      ue.error(err?.message || "No se pudo actualizar el mínimo del producto.");
    } finally {
      setSavingMinId(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-3xl gap-4 rounded-2xl p-6"
        style={{ width: "calc(100vw - 2rem)", maxHeight: "calc(100dvh - 2rem)" }}
      >
        <DialogHeader className="space-y-1.5 text-left">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent text-primary">
              <Sparkles className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <DialogTitle className="text-base font-semibold">
                {"Recomendados para comprar"}
              </DialogTitle>
              <DialogDescription className="text-xs">
                {"Combina el mínimo configurado en cada producto con la velocidad real de ventas de los últimos 30 días."}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1 rounded-xl bg-muted p-1">
            {TABS.map((t) => {
              const active = tab === t.id;
              const count = t.id === "all"
                ? (insights?.counts?.total ?? 0)
                : t.id === "urgent"
                  ? (insights?.counts?.urgent ?? 0)
                  : t.id === "manual"
                    ? (insights?.counts?.manual ?? 0)
                    : (insights?.counts?.out ?? 0);
              return (
                <button
                  key={t.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setTab(t.id)}
                  className={cn(
                    "inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors",
                    active ? "bg-card text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <span>{t.label}</span>
                  <span className="tabular-nums opacity-75">{count}</span>
                </button>
              );
            })}
          </div>

          <div className="relative flex-1 max-w-xs" style={{ minWidth: "180px" }}>
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Buscar recomendado…"
              aria-label="Buscar en recomendados para comprar"
              className="h-9 rounded-xl bg-card pl-8 pr-8 text-xs"
            />
            {query && (
              <button
                type="button"
                aria-label="Limpiar búsqueda de recomendados"
                onClick={() => setQuery("")}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>

        <div className="overflow-y-auto rounded-xl border border-border" style={{ maxHeight: "55dvh" }}>
          {filtered.length === 0 ? (
            <p className="py-10 text-center text-sm text-muted-foreground">
              {items.length === 0
                ? "Todo tu inventario está por encima de los mínimos y sin alertas de rotación."
                : "No hay artículos que coincidan con este filtro."}
            </p>
          ) : (
            <ul className="divide-y divide-border" data-arrow-list>
              {filtered.slice(0, 120).map((item) => {
                const p = item.product;
                const inPurchase = existingQuantities?.get(p.id) ?? 0;
                const draftVal = qtyDrafts[p.id] ?? String(item.recommendedOrderQty);
                const urgencyClass = item.urgency === "critical"
                  ? "bg-accent text-primary"
                  : item.urgency === "high"
                    ? "bg-amber-500/15 text-amber-700 dark:text-amber-400"
                    : "bg-muted text-muted-foreground";

                return (
                  <li key={p.id} data-arrow-row className="flex flex-col gap-2.5 px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <p className="font-medium text-sm text-foreground leading-snug">{p.name}</p>
                        {inPurchase > 0 && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums">
                            <Check className="h-3 w-3" />
                            {`En compra: ${formatNumber(inPurchase)}`}
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                        <span className="font-mono">{p.code}</span>
                        {p.reference && <span className="font-mono">{`Ref. ${p.reference}`}</span>}
                        <span className="tabular-nums">{`Stock ${formatNumber(item.stock)}`}</span>
                        <span className="tabular-nums">{`Mín. actual ${formatNumber(item.manualMin)}`}</span>
                        {item.suggestedMin !== null && (
                          <span className="font-medium text-foreground tabular-nums">
                            {`Mín. sug. ${formatNumber(item.suggestedMin)}`}
                          </span>
                        )}
                        <span className="tabular-nums">{`Costo ${formatUnitMoney(p.costExact ?? p.cost)}`}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={cn("inline-flex rounded-md px-2 py-0.5 text-[11px] font-medium", urgencyClass)}>
                          {item.reason}
                        </span>
                        {item.suggestUpdateMin && onApplySuggestedMin && (
                          <button
                            type="button"
                            disabled={savingMinId === p.id}
                            onClick={() => handleApplyMin(item)}
                            className="text-[11px] font-medium text-primary hover:underline disabled:opacity-50"
                          >
                            {savingMinId === p.id
                              ? "Guardando mínimo…"
                              : `Guardar mín. ${formatNumber(item.suggestedMin)}`}
                          </button>
                        )}
                      </div>
                    </div>

                    {onAddToPurchase && (
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Input
                          type="number"
                          min="0.01"
                          step="any"
                          data-arrow-col="restock-qty"
                          aria-label={`Cantidad sugerida para ${p.name}`}
                          value={draftVal}
                          onChange={(e) => setQtyDrafts((prev) => ({ ...prev, [p.id]: e.target.value }))}
                          className="h-9 w-20 rounded-xl text-center text-sm tabular-nums"
                        />
                        <Button
                          type="button"
                          size="sm"
                          data-row-primary-action
                          disabled={savingMinId === p.id}
                          onClick={() => handleAdd(item)}
                          className="h-9 rounded-xl"
                        >
                          <Plus className="h-3.5 w-3.5" />
                          <span>{"Agregar"}</span>
                        </Button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        {filtered.length > 120 && (
          <p className="text-right text-[11px] text-muted-foreground">
            {`Mostrando los 120 más urgentes de ${formatNumber(filtered.length)}. Usa el buscador para localizar cualquier otro artículo.`}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}
