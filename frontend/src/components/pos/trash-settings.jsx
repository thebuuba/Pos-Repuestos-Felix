import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Calculator,
  Package,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Truck,
  Users,
  X,
} from "lucide-react";
import { toast as ue } from "sonner";
import { SectionCard } from "./section-card.jsx";
import { Button } from "../ui/button.jsx";
import { Input } from "../ui/input.jsx";
import { usePosStore } from "../../data/pos-context.jsx";
import { formatMoney, formatNumber } from "../../lib/format.js";
import { formatBusinessDateTime } from "../../lib/dates.js";
import { cn } from "../../lib/utils.js";

const FILTERS = [
  { id: "all", label: "Todos" },
  { id: "productos", label: "Productos" },
  { id: "clientes", label: "Clientes" },
  { id: "suplidores", label: "Suplidores" },
  { id: "formulas", label: "Fórmulas" },
];

const TYPE_META = {
  productos: { label: "Producto", icon: Package },
  clientes: { label: "Cliente", icon: Users },
  suplidores: { label: "Suplidor", icon: Truck },
  formulas: { label: "Fórmula", icon: Calculator },
};

const PAGE_SIZE = 25;

function normalizeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function TrashSettings() {
  const { fetchTrash, restoreDeleted, runtime } = usePosStore();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [restoringKey, setRestoringKey] = useState(null);

  const loadTrash = useCallback(async () => {
    if (!fetchTrash) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const next = await fetchTrash();
      setData(next);
    } catch (err) {
      setError(err?.message || "No se pudo cargar la papelera.");
    } finally {
      setLoading(false);
    }
  }, [fetchTrash]);

  useEffect(() => {
    loadTrash();
  }, [loadTrash]);

  const items = useMemo(() => {
    if (!data) return [];
    const combined = [
      ...(data.productos || []).map((p) => ({
        key: `productos-${p.id}`,
        resource: "productos",
        id: p.id,
        version: p.version,
        title: p.nombre,
        deletedAt: p.eliminadoEn,
        details: [
          p.codigo ? `Cód. ${p.codigo}` : "",
          p.referencia ? `Ref. ${p.referencia}` : "",
          `Stock ${formatNumber(p.stock)}`,
          `P1 ${formatMoney(p.precio1)}`,
        ].filter(Boolean).join(" · "),
        searchBlob: normalizeText(`${p.codigo} ${p.referencia} ${p.nombre} ${p.marca} ${p.categoria}`),
      })),
      ...(data.clientes || []).map((c) => ({
        key: `clientes-${c.id}`,
        resource: "clientes",
        id: c.id,
        version: c.version,
        title: c.nombre,
        deletedAt: c.eliminadoEn,
        details: [
          c.rnc ? `RNC ${c.rnc}` : "",
          c.tel || "",
          c.correo || "",
        ].filter(Boolean).join(" · ") || "Cliente sin datos adicionales",
        searchBlob: normalizeText(`${c.nombre} ${c.rnc} ${c.tel} ${c.correo} ${c.direccion}`),
      })),
      ...(data.suplidores || []).map((s) => ({
        key: `suplidores-${s.id}`,
        resource: "suplidores",
        id: s.id,
        version: s.version,
        title: s.nombre,
        deletedAt: s.eliminadoEn,
        details: [
          s.rnc ? `RNC ${s.rnc}` : "",
          s.contacto || "",
          s.tel || "",
        ].filter(Boolean).join(" · ") || "Suplidor sin datos adicionales",
        searchBlob: normalizeText(`${s.nombre} ${s.rnc} ${s.contacto} ${s.tel} ${s.correo}`),
      })),
      ...(data.formulas || []).map((f) => ({
        key: `formulas-${f.id}`,
        resource: "formulas",
        id: f.id,
        version: f.version,
        title: f.nombre,
        deletedAt: f.eliminadoEn,
        details: `Costo ×${f.factorCosto} · P1 +${f.recargo1}% · P2 +${f.recargo2}%`,
        searchBlob: normalizeText(f.nombre),
      })),
    ];
    return combined.sort((a, b) => {
      const ta = a.deletedAt ? Date.parse(a.deletedAt) : 0;
      const tb = b.deletedAt ? Date.parse(b.deletedAt) : 0;
      if (tb !== ta) return tb - ta;
      return b.id - a.id;
    });
  }, [data]);

  const counts = useMemo(() => ({
    all: items.length,
    productos: data?.productos?.length ?? 0,
    clientes: data?.clientes?.length ?? 0,
    suplidores: data?.suplidores?.length ?? 0,
    formulas: data?.formulas?.length ?? 0,
  }), [data, items.length]);

  const filtered = useMemo(() => {
    const tokens = normalizeText(query).split(/\s+/).filter(Boolean);
    return items.filter((item) => {
      if (filter !== "all" && item.resource !== filter) return false;
      if (!tokens.length) return true;
      return tokens.every((t) => item.searchBlob.includes(t));
    });
  }, [items, filter, query]);

  useEffect(() => {
    setPage(0);
  }, [filter, query]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages - 1);
  const pageItems = filtered.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE);

  const handleRestore = async (item) => {
    if (!restoreDeleted || restoringKey) return;
    setRestoringKey(item.key);
    setError(null);
    try {
      await restoreDeleted({
        resource: item.resource,
        id: item.id,
        version: item.version,
        databaseId: data?.databaseId ?? runtime?.databaseId,
      });
      setData((prev) => prev ? {
        ...prev,
        [item.resource]: (prev[item.resource] || []).filter((row) => row.id !== item.id),
      } : prev);
      ue.success(`${TYPE_META[item.resource].label} restaurado`, {
        description: item.title,
      });
    } catch (err) {
      const msg = err?.message || "No se pudo restaurar el elemento.";
      setError(msg);
      ue.error(msg);
    } finally {
      setRestoringKey(null);
    }
  };

  return (
    <SectionCard
      title="Papelera"
      description="Elementos eliminados que conservan su historial en la base de datos. Restáuralos en un clic si se borraron por error."
      icon={Trash2}
      actions={
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={loading}
          onClick={loadTrash}
          className="rounded-xl bg-card"
        >
          <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
          <span>{"Actualizar"}</span>
        </Button>
      }
    >
      <div className="space-y-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              type="text"
              aria-label="Buscar en la papelera"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && query) {
                  e.preventDefault();
                  setQuery("");
                }
              }}
              placeholder="Buscar por código, referencia, nombre, RNC o teléfono…"
              className="h-10 rounded-xl bg-background pl-9 pr-9 text-sm"
            />
            {query && (
              <button
                type="button"
                aria-label="Limpiar búsqueda de papelera"
                onClick={() => setQuery("")}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Filtrar papelera por tipo">
            {FILTERS.map((f) => {
              const active = filter === f.id;
              return (
                <button
                  key={f.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setFilter(f.id)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors",
                    active
                      ? "bg-foreground text-background shadow-sm"
                      : "bg-muted text-muted-foreground hover:text-foreground",
                  )}
                >
                  <span>{f.label}</span>
                  <span className={cn("tabular-nums text-[11px]", active ? "opacity-80" : "opacity-75")}>
                    {counts[f.id]}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {error && (
          <div role="alert" className="rounded-xl border border-primary/30 bg-accent px-3.5 py-2.5 text-xs text-primary">
            {error}
          </div>
        )}

        {loading && !data ? (
          <p className="py-10 text-center text-sm text-muted-foreground">
            {"Cargando elementos eliminados…"}
          </p>
        ) : pageItems.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border py-10 text-center">
            <p className="text-sm font-medium text-foreground">
              {items.length === 0
                ? "La papelera está vacía"
                : "Ningún elemento coincide con la búsqueda"}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {items.length === 0
                ? "Cuando elimines un producto, cliente, suplidor o fórmula aparecerá aquí para poder recuperarlo."
                : "Prueba con otro código, nombre o selecciona «Todos»."}
            </p>
          </div>
        ) : (
          <div className="divide-y divide-border overflow-hidden rounded-xl border border-border" data-arrow-list>
            {pageItems.map((item) => {
              const meta = TYPE_META[item.resource];
              const Icon = meta.icon;
              const isRestoring = restoringKey === item.key;
              return (
                <div
                  key={item.key}
                  data-trash-item={item.key}
                  data-arrow-row
                  className="flex flex-col gap-3 bg-card p-3.5 transition-colors hover:bg-muted/30 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="flex min-w-0 items-start gap-3">
                    <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent text-primary">
                      <Icon className="h-4 w-4" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded-md bg-muted px-2 py-0.5 text-[11px] font-semibold text-muted-foreground">
                          {meta.label}
                        </span>
                        <p className="truncate text-sm font-semibold text-foreground">
                          {item.title}
                        </p>
                      </div>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {item.details}
                      </p>
                      {item.deletedAt && (
                        <p className="mt-0.5 text-[11px] text-muted-foreground">
                          {`Eliminado el ${formatBusinessDateTime(item.deletedAt)}`}
                        </p>
                      )}
                    </div>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={Boolean(restoringKey)}
                    onClick={() => handleRestore(item)}
                    className="h-9 shrink-0 rounded-xl bg-card"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    <span>{isRestoring ? "Restaurando…" : "Restaurar"}</span>
                  </Button>
                </div>
              );
            })}
          </div>
        )}

        {totalPages > 1 && (
          <div className="flex items-center justify-between gap-2 pt-1 text-xs text-muted-foreground">
            <span className="tabular-nums">
              {`Página ${safePage + 1} de ${totalPages} (${filtered.length} elementos)`}
            </span>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={safePage === 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                className="h-8 rounded-lg"
              >
                {"Anterior"}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={safePage >= totalPages - 1}
                onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                className="h-8 rounded-lg"
              >
                {"Siguiente"}
              </Button>
            </div>
          </div>
        )}
      </div>
    </SectionCard>
  );
}

export { TrashSettings };
