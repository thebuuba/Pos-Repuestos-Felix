// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { ArrowDown, ArrowUp, ArrowUpDown, Barcode, Clock, Copy, History, PackageSearch, Pencil, Search, SlidersHorizontal, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { Input } from "../ui/input.jsx";
import { Select } from "../ui/select.jsx";
import { SelectTrigger } from "../ui/select.jsx";
import { SelectValue } from "../ui/select.jsx";
import { SelectContent } from "../ui/select.jsx";
import { SelectItem } from "../ui/select.jsx";
import { cn } from "../../lib/utils.js";
import { formatAlertTime, formatBusinessDateTime } from "../../lib/dates.js";
import { formatNumber, formatUnitMoney } from "../../lib/format.js";
import { Button } from "../ui/button.jsx";
import { memo, useDeferredValue, useMemo, useRef, useState } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import { filterAndSortCatalog } from "../../data/product-search.js";
import { formatRestockOrderText } from "../../data/smart-notifications.js";
import { useIsDesktop } from "../../lib/use-media-query.js";

const locationCollator = new Intl.Collator("es", { sensitivity: "base" });
const OWNER_ONLY_SORT_PREFIXES = new Set(["cost", "margin"]);

async function copyListToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fallback below */
    }
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}
const PAGE_SIZE = 50;
const INV_SCOPE_OPTIONS = [
  { key: "all", label: "Todo" },
  { key: "reference", label: "Solo ref." },
  { key: "code", label: "Código" },
  { key: "name", label: "Nombre" },
];
const INV_SORT_OPTIONS = [
  { value: "default:asc", label: "Orden original" },
  { value: "stock:asc", label: "Existencia: 0 → +" },
  { value: "stock:desc", label: "Existencia: + → 0" },
  { value: "reference:asc", label: "Referencia (A–Z)" },
  { value: "reference:desc", label: "Referencia (Z–A)" },
  { value: "code:asc", label: "Código (A–Z)" },
  { value: "code:desc", label: "Código (Z–A)" },
  { value: "name:asc", label: "Nombre (A–Z)" },
  { value: "name:desc", label: "Nombre (Z–A)" },
  { value: "category:asc", label: "Categoría (A–Z)" },
  { value: "category:desc", label: "Categoría (Z–A)" },
  { value: "cost:asc", label: "Costo: menor" },
  { value: "cost:desc", label: "Costo: mayor" },
  { value: "p1:asc", label: "Precio 1: menor" },
  { value: "p1:desc", label: "Precio 1: mayor" },
  { value: "p2:asc", label: "Precio 2: menor" },
  { value: "p2:desc", label: "Precio 2: mayor" },
  { value: "margin:asc", label: "Margen: menor" },
  { value: "margin:desc", label: "Margen: mayor" },
];
const STOCK_FILTERS = [
  ["all", "Todos"],
  ["ok", "OK"],
  ["low", "Bajo"],
  ["out", "Agotado"],
];
function needsRestock(p) {
  return p.notifyMinStock !== false && (p.stock <= 0 || (p.stock > 0 && p.stock <= p.minStock));
}
function stockState(p) {
  if (p.stock <= 0) return "out";
  if (needsRestock(p)) return "low";
  return "ok";
}
var STATE_UI = {
  ok: {
    label: "Disponible",
    dot: "bg-emerald-500",
    text: "text-emerald-700 dark:text-emerald-400",
    bg: "bg-emerald-500/10",
  },
  low: {
    label: "Bajo",
    dot: "bg-amber-500",
    text: "text-amber-700 dark:text-amber-400",
    bg: "bg-amber-500/10",
  },
  out: {
    label: "Agotado",
    dot: "bg-primary",
    text: "text-primary",
    bg: "bg-accent",
  },
};
const InventoryTable = memo(function InventoryTable({ products, categories, connected, showCosts = true, recentOut = null, onEdit, onAdjustStock, onPrintBarcode, onDelete, onHistory }) {
  const showActions = Boolean(onEdit || onAdjustStock || onPrintBarcode || onDelete || onHistory);
  const isDesktop = useIsDesktop();
  const [params, setParams] = useSearchParams();
  const { key } = useLocation();
  const inlineStockChangeRef = useRef(false);
  const selectedStock = params.get("existencia");
  const urlQuery = params.get("buscar") ?? "";
  const restock = selectedStock === "reposicion";
  const recentOutActive = selectedStock === "out-recientes";
  const stock = recentOutActive || restock || STOCK_FILTERS.some(([value]) => value === selectedStock) ? selectedStock : "all";
  const [filters, setFilters] = useState({ query: urlQuery, scope: "all", category: "", location: "", sortBy: recentOutActive ? "default" : "name", sortDir: "asc", page: 0, stock, navKey: key, urlQuery });
  const { query, scope = "all", sortDir = "asc" } = filters;
  const rawSortBy = filters.sortBy || "name";
  const sortBy = !showCosts && OWNER_ONLY_SORT_PREFIXES.has(rawSortBy) ? "name" : rawSortBy;
  const visibleSortOptions = useMemo(
    () => (showCosts ? INV_SORT_OPTIONS : INV_SORT_OPTIONS.filter((opt) => !OWNER_ONLY_SORT_PREFIXES.has(opt.value.split(":")[0]))),
    [showCosts],
  );
  const deferredQuery = useDeferredValue(query);
  const recentOutItems = useMemo(() => recentOut?.items ?? [], [recentOut]);
  const recentOutById = recentOut?.byId ?? null;
  const recentOutProducts = useMemo(() => recentOutItems.map((entry) => entry.product), [recentOutItems]);
  const locations = useMemo(() => {
    const used = new Set();
    for (const p of products) {
      const clean = typeof p.location === "string" ? p.location.trim() : "";
      if (clean) used.add(clean);
    }
    return [...used].sort((a, b) => locationCollator.compare(a, b));
  }, [products]);
  const category = categories.includes(filters.category) ? filters.category : "";
  const location = locations.includes(filters.location) ? filters.location : "";
  const rows = useMemo(
    () =>
      filterAndSortCatalog(recentOutActive ? recentOutProducts : products, {
        query: deferredQuery,
        scope,
        stockFilter: recentOutActive ? "all" : restock ? "restock" : stock,
        category,
        location,
        sortBy,
        sortDir,
      }),
    [products, recentOutActive, recentOutProducts, deferredQuery, scope, category, location, stock, restock, sortBy, sortDir],
  );
  const toggleSort = (column) => {
    setFilters((prev) => ({
      ...prev,
      page: 0,
      sortBy: column,
      sortDir: prev.sortBy === column ? (prev.sortDir === "asc" ? "desc" : "asc") : "asc",
    }));
  };
  const renderSortIcon = (column) => {
    if (sortBy !== column) return <ArrowUpDown className="h-3 w-3 opacity-45" />;
    return sortDir === "asc" ? <ArrowUp className="h-3.5 w-3.5 text-primary" /> : <ArrowDown className="h-3.5 w-3.5 text-primary" />;
  };
  const lastPage = Math.max(0, Math.ceil(rows.length / PAGE_SIZE) - 1);
  const resetPage = stock !== filters.stock || category !== filters.category || location !== filters.location;
  const page = resetPage ? 0 : Math.min(filters.page, lastPage);
  const navChanged = filters.navKey !== key;
  if (navChanged) {
    const wasInline = inlineStockChangeRef.current;
    inlineStockChangeRef.current = false;
    if (urlQuery !== filters.urlQuery || !wasInline) {
      setFilters({ query: urlQuery, scope: "all", category: "", location: "", sortBy: recentOutActive ? "default" : "name", sortDir: "asc", page: 0, stock, navKey: key, urlQuery });
    } else {
      setFilters({ ...filters, category, location, page: 0, stock, navKey: key, urlQuery });
    }
  } else if (resetPage || filters.page !== page) {
    setFilters({ ...filters, category, location, page, stock });
  }
  const start = page * PAGE_SIZE;
  const end = Math.min(start + PAGE_SIZE, rows.length);
  const paginated = connected || lastPage > 0;
  const range = rows.length ? `${formatNumber(start + 1)}–${formatNumber(end)}` : "0";
  const setStock = (value) => {
    setFilters({ ...filters, page: 0 });
    if (value === stock) return;
    inlineStockChangeRef.current = true;
    setParams(
      (previous) => {
        const next = new URLSearchParams(previous);
        if (value === "all") next.delete("existencia");
        else next.set("existencia", value);
        return next;
      },
      { replace: true },
    );
  };
  const copyFilteredOrder = async () => {
    if (!rows.length) return;
    const title = recentOutActive
      ? "Agotados con ventas recientes"
      : stock === "out"
        ? "Artículos agotados"
        : stock === "low"
          ? "Artículos bajo mínimo"
          : restock
            ? "Artículos para reposición"
            : "Lista de inventario";
    const items = rows.map((p) => {
      const info = recentOutById?.get(p.id);
      const min = Number(p.minStock) || 0;
      const stk = Number(p.stock) || 0;
      return {
        code: p.code,
        reference: p.reference || "",
        label: p.name,
        stock: stk,
        sold30: info?.sold30 ?? null,
        orderQty: info?.recommendedOrderQty ?? Math.max(1, Math.ceil(Math.max(0, (min > 0 ? min * 2 : 1) - stk))),
        timestamp: info?.lastSoldIso ?? null,
      };
    });
    const ok = await copyListToClipboard(formatRestockOrderText({ title, items, now: new Date() }));
    if (ok) {
      toast.success("Lista copiada para pedido", {
        description: `${rows.length} ${rows.length === 1 ? "artículo listo" : "artículos listos"} para pegar en WhatsApp.`,
      });
    } else {
      toast.error("No se pudo copiar al portapapeles");
    }
  };
  const latestRecentOutIso = recentOutItems[0]?.lastSoldIso ?? null;
  const showShortageCopy = rows.length > 0 && (stock === "out" || stock === "low" || restock);
  return (
    <section className="overflow-hidden rounded-2xl border border-border bg-card">
      <div className="inv-toolbar">
        <div className="inv-toolbar-search">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            aria-label="Buscar por código, nombre o marca"
            data-shortcut-search="true"
            value={query}
            onChange={(e) => setFilters({ ...filters, query: e.target.value, page: 0 })}
            placeholder="Buscar por código, referencia, nombre o marca…"
            className="h-10 rounded-xl pl-9"
          />
        </div>
        <div className="inv-toolbar-controls">
          {connected && (
            <Select
              value={scope}
              onValueChange={(value) => setFilters({ ...filters, scope: value, page: 0 })}
            >
              <SelectTrigger aria-label="Buscar en campo" className="inv-toolbar-select h-10 rounded-xl">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {INV_SCOPE_OPTIONS.map((opt) => (
                  <SelectItem value={opt.key} key={opt.key}>
                    {`En: ${opt.label}`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          {connected && (
            <Select
              value={`${sortBy}:${sortDir}`}
              onValueChange={(value) => {
                const [col, dir] = value.split(":");
                setFilters({ ...filters, sortBy: col, sortDir: dir, page: 0 });
              }}
            >
              <SelectTrigger aria-label="Ordenar inventario" className="inv-toolbar-select h-10 rounded-xl">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {visibleSortOptions.map((opt) => (
                  <SelectItem value={opt.value} key={opt.value}>
                    {opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <Select
            value={category ? `categoria:${category}` : "all"}
            onValueChange={(value) => setFilters({
              ...filters,
              category: value === "all" ? "" : value.slice("categoria:".length),
              page: 0,
            })}
          >
            <SelectTrigger aria-label="Filtrar por categoría" className="inv-toolbar-select h-10 rounded-xl">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{"Todas las categorías"}</SelectItem>
              {categories.map((c) => (
                <SelectItem value={`categoria:${c}`} key={c}>
                  {c}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {locations.length > 0 && (
            <Select
              value={location ? `ubicacion:${location}` : "all"}
              onValueChange={(value) => setFilters({
                ...filters,
                location: value === "all" ? "" : value.slice("ubicacion:".length),
                page: 0,
              })}
            >
              <SelectTrigger aria-label="Filtrar por ubicación" className="inv-toolbar-select h-10 rounded-xl">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{"Todas las ubicaciones"}</SelectItem>
                {locations.map((loc) => (
                  <SelectItem value={`ubicacion:${loc}`} key={loc}>
                    {loc}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <div className="inv-toolbar-stock mobile-touch-controls grid grid-cols-4 gap-1 rounded-xl bg-muted p-1">
            {STOCK_FILTERS.map(([value, label]) => (
              <button
                type="button"
                aria-pressed={stock === value}
                onClick={() => setStock(value)}
                className={cn(
                  "h-8 rounded-lg px-3 text-xs font-medium whitespace-nowrap transition-all focus-visible:ring-1 focus-visible:ring-ring",
                  stock === value
                    ? "bg-card text-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
                key={value}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
      {recentOutActive && (
        <div className="inv-alert-banner" data-testid="recent-out-banner">
          <div className="min-w-0">
            <p className="text-xs font-semibold text-foreground">
              {`Agotados con ventas recientes (${formatNumber(rows.length)})`}
            </p>
            <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground tabular-nums">
              <span>{"Ordenados del más reciente al más antiguo."}</span>
              {latestRecentOutIso && (
                <span
                  className="inline-flex items-center gap-1 font-medium text-primary"
                  title={formatBusinessDateTime(latestRecentOutIso, "")}
                >
                  <Clock className="h-3 w-3" />
                  {`Último: ${formatAlertTime(latestRecentOutIso)}`}
                </span>
              )}
            </p>
          </div>
          <div className="inv-alert-banner-actions">
            {rows.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 rounded-lg bg-card px-2.5 text-xs"
                onClick={copyFilteredOrder}
              >
                <Copy className="h-3.5 w-3.5" />
                {"Copiar para pedido"}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 rounded-lg bg-card px-2.5 text-xs"
              onClick={() => setStock("out")}
            >
              {"Ver todos los agotados"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-8 rounded-lg px-2 text-xs text-muted-foreground"
              onClick={() => setStock("all")}
              aria-label="Quitar filtro de agotados recientes"
            >
              <X className="h-3.5 w-3.5" />
              {"Quitar"}
            </Button>
          </div>
        </div>
      )}
      {rows.length === 0 ? (
        <div className="flex flex-col items-center border-t border-border px-6 py-14 text-center">
          <PackageSearch className="h-8 w-8 text-muted-foreground" />
          <p className="mt-3 text-sm font-semibold">{"Sin resultados"}</p>
          <p className="mt-1 text-sm text-muted-foreground">
            {"Ajusta la búsqueda o los filtros."}
          </p>
        </div>
      ) : !isDesktop ? (
          <div className="grid gap-3 border-t border-border p-4">
            {rows.slice(start, end).map((p) => {
              const state = stockState(p);
              const ui = STATE_UI[state];
              const margin = p.prices.p1 > 0 ? ((p.prices.p1 - p.cost) / p.prices.p1) * 100 : null;
              const fill = p.minStock > 0 ? Math.max(3, Math.min(100, (Math.max(0, p.stock) / (p.minStock * 3)) * 100)) : 0;
              const recentInfo = recentOutById?.get(p.id) ?? null;
              const recentWhen = recentInfo?.lastSoldIso ? formatAlertTime(recentInfo.lastSoldIso) : "";
              const meta = [p.reference && `Ref. ${p.reference}`, p.brand, p.category, p.location].filter(Boolean).join(" · ");
              return (
                <article
                  key={p.id}
                  className="space-y-3 rounded-2xl border border-border bg-card p-4"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="font-medium leading-snug text-foreground">{p.name}</p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        <span
                          className="font-mono"
                          style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
                        >
                          {p.code}
                        </span>
                        {meta ? ` · ${meta}` : ""}
                      </p>
                      {recentOutActive && recentInfo && (
                        <p className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium text-primary tabular-nums">
                          <Clock className="h-3 w-3 shrink-0" />
                          <span>
                            {`${formatNumber(recentInfo.sold30)} vend. (30 d)${recentWhen ? ` · ${recentWhen}` : ""}`}
                          </span>
                        </p>
                      )}
                    </div>
                    <span
                      className={cn(
                        "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium",
                        ui.bg,
                        ui.text,
                      )}
                    >
                      <span className={cn("h-1.5 w-1.5 rounded-full", ui.dot)} />
                      {ui.label}
                    </span>
                  </div>
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-xs tabular-nums">
                      <span className="font-semibold text-foreground">
                        {"Existencia: "}
                        {formatNumber(p.stock)}
                      </span>
                      <span className="text-muted-foreground">
                        {"mín. "}
                        {formatNumber(p.minStock)}
                      </span>
                    </div>
                    <div className="h-1 overflow-hidden rounded-full bg-muted">
                      <div className={cn("h-full rounded-full", ui.dot)} style={{ width: `${fill}%` }} />
                    </div>
                  </div>
                  <div className="space-y-2 rounded-xl bg-muted/50 p-2.5 text-xs tabular-nums">
                    <div className="grid grid-cols-2 gap-2">
                      <div className="min-w-0">
                        <p className="text-[11px] text-muted-foreground">{"P1 · Detalle"}</p>
                        <p className="truncate font-semibold text-foreground">
                          {formatUnitMoney(p.pricesExact?.p1 ?? p.prices.p1)}
                        </p>
                      </div>
                      <div className="min-w-0">
                        <p className="text-[11px] text-muted-foreground">{"P2 · P/Mayor"}</p>
                        <p className="truncate font-medium text-foreground">
                          {formatUnitMoney(p.pricesExact?.p2 ?? p.prices.p2)}
                        </p>
                      </div>
                    </div>
                    {showCosts && (
                      <div className="grid grid-cols-2 gap-2 border-t border-border/60 pt-2">
                        <div className="min-w-0">
                          <p className="text-[11px] text-muted-foreground">{"Costo"}</p>
                          <p className="truncate font-medium text-muted-foreground">
                            {formatUnitMoney(p.costExact ?? p.cost)}
                          </p>
                        </div>
                        <div className="min-w-0 text-right">
                          <p className="text-[11px] text-muted-foreground">{"Margen"}</p>
                          <p className="truncate font-medium text-muted-foreground">
                            {margin === null ? "—" : `${margin.toFixed(1)}%`}
                          </p>
                        </div>
                      </div>
                    )}
                  </div>
                  {showActions && (
                    <div className="flex flex-wrap gap-2 pt-0.5">
                      {onPrintBarcode && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-11 flex-1 rounded-xl text-xs"
                          onClick={() => onPrintBarcode(p)}
                        >
                          <Barcode className="h-3.5 w-3.5" />
                          <span>{"Etiqueta"}</span>
                        </Button>
                      )}
                      {onHistory && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-11 flex-1 rounded-xl text-xs"
                          onClick={() => onHistory(p)}
                        >
                          <History className="h-3.5 w-3.5" />
                          <span>{"Historial"}</span>
                        </Button>
                      )}
                      {onAdjustStock && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-11 flex-1 rounded-xl text-xs"
                          onClick={() => onAdjustStock(p)}
                        >
                          <SlidersHorizontal className="h-3.5 w-3.5" />
                          <span>{"Ajustar"}</span>
                        </Button>
                      )}
                      {onEdit && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-11 flex-1 rounded-xl text-xs"
                          onClick={() => onEdit(p)}
                        >
                          <Pencil className="h-3.5 w-3.5" />
                          <span>{"Editar"}</span>
                        </Button>
                      )}
                      {onDelete && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-11 flex-1 rounded-xl text-xs hover:bg-accent hover:text-primary"
                          onClick={() => onDelete(p)}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          <span>{"Eliminar"}</span>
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
            <table className="inv-desktop-table w-full text-sm">
            <thead>
              <tr className="border-y border-border bg-muted/50 text-left text-xs text-muted-foreground">
                <th className="px-5 py-2.5 font-medium">
                  {connected ? (
                    <div className="inline-flex items-center gap-3">
                      <button type="button" onClick={() => toggleSort("name")} className={cn("inv-sort-btn", sortBy === "name" && "inv-sort-btn-active")}>
                        <span>{"Producto"}</span>
                        {renderSortIcon("name")}
                      </button>
                      <button type="button" onClick={() => toggleSort("reference")} className={cn("inv-sort-btn text-[11px]", sortBy === "reference" && "inv-sort-btn-active")}>
                        <span>{"Ref."}</span>
                        {renderSortIcon("reference")}
                      </button>
                    </div>
                  ) : "Producto"}
                </th>
                <th className="px-3 py-2.5 font-medium">
                  {connected ? (
                    <button type="button" onClick={() => toggleSort("category")} className={cn("inv-sort-btn", sortBy === "category" && "inv-sort-btn-active")}>
                      <span>{"Categoría"}</span>
                      {renderSortIcon("category")}
                    </button>
                  ) : "Categoría"}
                </th>
                <th className="px-3 py-2.5 font-medium">{"Ubic."}</th>
                <th className="px-3 py-2.5 font-medium">
                  {connected ? (
                    <button type="button" onClick={() => toggleSort("stock")} className={cn("inv-sort-btn", sortBy === "stock" && "inv-sort-btn-active")}>
                      <span>{"Existencia"}</span>
                      {renderSortIcon("stock")}
                    </button>
                  ) : "Existencia"}
                </th>
                {showCosts && (
                  <th className="px-3 py-2.5 text-right font-medium">
                    {connected ? (
                      <button type="button" onClick={() => toggleSort("cost")} className={cn("inv-sort-btn ml-auto", sortBy === "cost" && "inv-sort-btn-active")}>
                        <span>{"Costo"}</span>
                        {renderSortIcon("cost")}
                      </button>
                    ) : "Costo"}
                  </th>
                )}
                <th className="px-3 py-2.5 text-right font-medium">
                  {connected ? (
                    <button type="button" onClick={() => toggleSort("p1")} className={cn("inv-sort-btn ml-auto", sortBy === "p1" && "inv-sort-btn-active")}>
                      <span>{"Precio 1"}</span>
                      {renderSortIcon("p1")}
                    </button>
                  ) : "Precio 1"}
                </th>
                <th className="px-3 py-2.5 text-right font-medium">
                  {connected ? (
                    <button type="button" onClick={() => toggleSort("p2")} className={cn("inv-sort-btn ml-auto", sortBy === "p2" && "inv-sort-btn-active")}>
                      <span>{"Precio 2"}</span>
                      {renderSortIcon("p2")}
                    </button>
                  ) : "Precio 2"}
                </th>
                {showCosts && (
                  <th className="px-3 py-2.5 text-right font-medium">
                    {connected ? (
                      <button type="button" onClick={() => toggleSort("margin")} className={cn("inv-sort-btn ml-auto", sortBy === "margin" && "inv-sort-btn-active")}>
                        <span>{"Margen"}</span>
                        {renderSortIcon("margin")}
                      </button>
                    ) : "Margen"}
                  </th>
                )}
                {showActions && (
                  <th className="w-28 px-5 py-2.5 text-right font-medium">
                    {"Acciones"}
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {rows.slice(start, end).map((p) => {
                const state = stockState(p);
                const ui = STATE_UI[state];
                const margin = p.prices.p1 > 0 ? ((p.prices.p1 - p.cost) / p.prices.p1) * 100 : null;
                const fill = p.minStock > 0 ? Math.max(3, Math.min(100, (Math.max(0, p.stock) / (p.minStock * 3)) * 100)) : 0;
                const recentInfo = recentOutById?.get(p.id) ?? null;
                const recentWhen = recentInfo?.lastSoldIso ? formatAlertTime(recentInfo.lastSoldIso) : "";
                return (
                  <tr
                    onDoubleClick={() => onEdit?.(p)}
                    className="border-b border-border last:border-0 hover:bg-muted/30"
                    key={p.id}
                  >
                    <td className="px-5 py-3">
                      <p className="font-medium">{p.name}</p>
                      <p className="text-xs text-muted-foreground">
                        <span
                          className="font-mono"
                          style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
                        >
                          {p.code}
                        </span>
                        {p.reference && (
                          <>
                            {" · "}
                            <span className="font-mono" style={{ overflowWrap: "anywhere" }}>
                              {"Ref. "}
                              {p.reference}
                            </span>
                          </>
                        )}
                        {p.brand ? ` · ${p.brand}` : ""}
                      </p>
                      {recentOutActive && recentInfo && (
                        <p
                          className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium text-primary tabular-nums"
                          title={recentInfo.lastSoldIso ? formatBusinessDateTime(recentInfo.lastSoldIso, "") : undefined}
                        >
                          <Clock className="h-3 w-3 shrink-0" />
                          <span>
                            {`${formatNumber(recentInfo.sold30)} vend. (30 d)${recentWhen ? ` · ${recentWhen}` : ""}`}
                          </span>
                        </p>
                      )}
                    </td>
                    <td className="px-3 py-3 text-muted-foreground">
                      {p.category}
                    </td>
                    <td className="px-3 py-3 font-mono text-xs text-muted-foreground">
                      {p.location}
                    </td>
                    <td className="px-3 py-3">
                      <div className="inv-stock-wrap flex items-center gap-3">
                        <span
                          className={cn(
                            "inv-stock-badge inline-flex w-[92px] items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium",
                            ui.bg,
                            ui.text,
                          )}
                        >
                          <span
                            className={cn("h-1.5 w-1.5 rounded-full", ui.dot)}
                          />
                          {ui.label}
                        </span>
                        <div className="inv-stock-meter w-24" style={{ minWidth: "max-content" }}>
                          <div className="flex justify-between gap-2 whitespace-nowrap text-xs tabular-nums">
                            <span className="font-semibold">{formatNumber(p.stock)}</span>
                            <span className="text-muted-foreground">
                              {"mín. "}
                              {formatNumber(p.minStock)}
                            </span>
                          </div>
                          <div className="mt-1 h-1 overflow-hidden rounded-full bg-muted">
                            <div
                              className={cn("h-full rounded-full", ui.dot)}
                              style={{
                                width: `${fill}%`,
                              }}
                            />
                          </div>
                        </div>
                      </div>
                    </td>
                    {showCosts && (
                      <td className="px-3 py-3 text-right tabular-nums text-muted-foreground">
                        {formatUnitMoney(p.costExact ?? p.cost)}
                      </td>
                    )}
                    <td className="px-3 py-3 text-right font-semibold tabular-nums">
                      {formatUnitMoney(p.pricesExact?.p1 ?? p.prices.p1)}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums">
                      {formatUnitMoney(p.pricesExact?.p2 ?? p.prices.p2)}
                    </td>
                    {showCosts && (
                      <td className="px-3 py-3 text-right tabular-nums text-muted-foreground">
                        {margin === null ? "—" : `${margin.toFixed(1)}%`}
                      </td>
                    )}
                    {showActions && (
                      <td className="px-5 py-3">
                        <div className="mobile-touch-controls flex justify-end gap-1">
                          {onPrintBarcode && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8 text-muted-foreground"
                              onClick={() => onPrintBarcode(p)}
                              aria-label="Imprimir código de barras"
                              title="Imprimir código de barras"
                            >
                              <Barcode />
                            </Button>
                          )}
                          {onHistory && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8 text-muted-foreground"
                              onClick={() => onHistory(p)}
                              aria-label="Historial"
                              title="Historial de movimientos"
                            >
                              <History />
                            </Button>
                          )}
                          {onAdjustStock && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8 text-muted-foreground"
                              onClick={() => onAdjustStock(p)}
                              aria-label="Ajustar existencia"
                              title="Sacar unidades o ajustar existencia"
                            >
                              <SlidersHorizontal />
                            </Button>
                          )}
                          {onEdit && (
                            <Button
                              variant="ghost"
                              size="icon"
                              data-row-primary-action
                              className="h-8 w-8 text-muted-foreground"
                              onClick={() => onEdit(p)}
                              aria-label="Editar"
                              title="Editar artículo"
                            >
                              <Pencil />
                            </Button>
                          )}
                          {onDelete && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-8 w-8 text-muted-foreground hover:bg-accent hover:text-primary"
                              onClick={() => onDelete(p)}
                              aria-label="Eliminar"
                              title="Eliminar artículo"
                            >
                              <Trash2 />
                            </Button>
                          )}
                        </div>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
          </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-3 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-3">
          <p role="status" aria-live="polite">
            {recentOutActive && "Agotados recientes · "}
            {restock && "Reposición · "}
            <span>{paginated
              ? `Mostrando ${range} de ${formatNumber(rows.length)} ${rows.length === 1 ? "producto" : "productos"}`
              : `Mostrando ${formatNumber(rows.length)} de ${formatNumber(products.length)} productos`}</span>
          </p>
          {showShortageCopy && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 rounded-lg bg-card px-2.5 text-xs"
              onClick={copyFilteredOrder}
            >
              <Copy className="h-3 w-3" />
              {"Copiar pedido"}
            </Button>
          )}
        </div>
        {paginated && (
          <nav aria-label="Páginas del inventario" className="mobile-touch-controls flex gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-shortcut-prev="true"
              className="rounded-xl bg-card"
              disabled={page === 0}
              onClick={() => setFilters({ ...filters, page: page - 1 })}
            >
              {"Anterior"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-shortcut-next="true"
              className="rounded-xl bg-card"
              disabled={page === lastPage}
              onClick={() => setFilters({ ...filters, page: page + 1 })}
            >
              {"Siguiente"}
            </Button>
          </nav>
        )}
      </div>
    </section>
  );
});
export { InventoryTable, needsRestock, stockState };
