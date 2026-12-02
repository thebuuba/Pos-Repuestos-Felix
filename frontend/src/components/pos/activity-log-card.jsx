import { useCallback, useEffect, useMemo, useState } from "react";
import { Activity, ArrowRight, RefreshCw, Search, ShieldAlert } from "lucide-react";
import { Button } from "../ui/button.jsx";
import { Input } from "../ui/input.jsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.jsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.jsx";
import { cn } from "../../lib/utils.js";
import { formatDateTime, formatTime } from "../../lib/accounts.js";
import { businessDay } from "../../lib/sales-analytics.js";

const MODULE_LABELS = {
  all: "Todos los módulos",
  inventario: "Inventario",
  ventas: "Ventas",
  compras: "Compras",
  caja: "Caja",
  cuentas: "Cuentas",
  clientes: "Clientes",
  suplidores: "Suplidores",
  taller: "Taller",
  configuracion: "Configuración",
  recordatorios: "Recordatorios",
};

const SEVERITY_DOT = {
  alerta: "bg-primary",
  aviso: "bg-amber-500",
  info: "bg-emerald-500",
};

const SEVERITY_BADGE = {
  alerta: "bg-primary/10 text-primary",
  aviso: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
  info: "bg-muted text-muted-foreground",
};

function formatAuditMoment(iso, today) {
  if (!iso) return "";
  return businessDay(iso) === today ? formatTime(iso) : formatDateTime(iso);
}

function compactSummary(item) {
  if (!item) return "";
  if (item.accion === "editar_producto") {
    const diffParts = String(item.detalle || "")
      .split(" · ")
      .map((part) => part.trim())
      .filter((part) => part && !/^PIN verificado$/i.test(part));
    const codeMatch = String(item.resumen || "").match(/^Editó artículo\s+([^\s·]+)/i);
    if (diffParts.length > 0) {
      const prefix = codeMatch ? `Editó ${codeMatch[1]}` : "Editó artículo";
      const extra = diffParts.length > 1 ? ` (+${diffParts.length - 1})` : "";
      return `${prefix} · ${diffParts[0]}${extra}`;
    }
  }
  return item.resumen || "";
}

function CompactAuditRow({ item, today, onSelect }) {
  const dot = SEVERITY_DOT[item.severidad] || SEVERITY_DOT.info;
  const isAlert = item.severidad === "alerta";
  const line = compactSummary(item);
  const tooltip = [item.resumen, item.detalle].filter(Boolean).join(" — ");

  return (
    <button
      type="button"
      data-arrow-row
      data-audit-id={item.id}
      title={tooltip}
      onClick={onSelect}
      className={cn(
        "flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors hover:bg-muted/60",
        isAlert && "bg-primary/10 hover:bg-primary/10",
      )}
    >
      <span className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full", dot)} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <span className="truncate text-xs font-medium text-foreground">
            {item.usuarioNombre || "Sistema"}
          </span>
          <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
            {formatAuditMoment(item.creadoEn, today)}
          </span>
        </div>
        <p
          className={cn(
            "mt-0.5 truncate text-xs leading-snug",
            isAlert ? "font-medium text-primary" : "text-muted-foreground",
          )}
        >
          {line}
        </p>
      </div>
    </button>
  );
}

function DetailedAuditRow({ item, today }) {
  const dot = SEVERITY_DOT[item.severidad] || SEVERITY_DOT.info;
  const badge = SEVERITY_BADGE[item.severidad] || SEVERITY_BADGE.info;
  const modLabel = MODULE_LABELS[item.modulo] || item.modulo;
  const isAlert = item.severidad === "alerta";

  return (
    <div
      data-arrow-row
      data-audit-id={item.id}
      className={cn(
        "flex items-start gap-2.5 rounded-xl border border-border bg-card p-3 transition-colors hover:bg-muted/40",
        isAlert && "border-primary/30 bg-primary/10",
      )}
    >
      <span className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full", dot)} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-xs font-semibold text-foreground">
              {item.usuarioNombre || "Sistema"}
            </span>
            <span className={cn("shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium", badge)}>
              {modLabel}
            </span>
          </div>
          <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
            {formatAuditMoment(item.creadoEn, today)}
          </span>
        </div>
        <p className="mt-0.5 text-xs leading-snug text-foreground">{item.resumen}</p>
        {item.detalle && (
          <p className="mt-0.5 whitespace-normal text-[11px] leading-snug text-muted-foreground">
            {item.detalle}
          </p>
        )}
      </div>
    </div>
  );
}

function ActivityLogDialog({ open, onOpenChange, initialItems, fetchAuditLog, today }) {
  const [items, setItems] = useState(initialItems || []);
  const [users, setUsers] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [query, setQuery] = useState("");
  const [moduleFilter, setModuleFilter] = useState("all");
  const [userFilter, setUserFilter] = useState("all");
  const [severityFilter, setSeverityFilter] = useState("all");

  const load = useCallback(async () => {
    if (!fetchAuditLog) {
      setItems(initialItems || []);
      setTotal((initialItems || []).length);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res = await fetchAuditLog({
        limit: 120,
        offset: 0,
        module: moduleFilter,
        user: userFilter,
        severity: severityFilter,
        query,
      });
      setItems(res.items || []);
      setUsers(res.users || []);
      setTotal(res.total ?? (res.items || []).length);
    } catch (err) {
      setError(err?.message || "No se pudo consultar la actividad.");
    } finally {
      setLoading(false);
    }
  }, [fetchAuditLog, initialItems, moduleFilter, userFilter, severityFilter, query]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(load, query ? 220 : 0);
    return () => window.clearTimeout(timer);
  }, [open, load, query]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-3xl gap-0 overflow-hidden rounded-2xl p-0"
        style={{ width: "calc(100vw - 2rem)", maxHeight: "calc(100dvh - 2rem)" }}
      >
        <DialogHeader className="border-b border-border px-5 pt-5 pb-4 text-left">
          <div className="flex items-center justify-between gap-3 pr-6">
            <div className="flex items-center gap-2.5">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent text-primary">
                <Activity className="h-4 w-4" />
              </span>
              <div>
                <DialogTitle className="text-base font-semibold">Actividad</DialogTitle>
                <DialogDescription className="text-xs">
                  Historial por usuario, cambios «antes → después» e intentos de PIN.
                </DialogDescription>
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 rounded-xl px-2.5 text-xs"
              disabled={loading}
              onClick={load}
            >
              <RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} />
              <span>Actualizar</span>
            </Button>
          </div>
        </DialogHeader>

        <div className="grid grid-cols-1 gap-2 border-b border-border bg-muted/40 px-5 py-3 sm:grid-cols-4">
          <div className="relative sm:col-span-2">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              data-list-search="true"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Buscar artículo, factura, usuario o cambio…"
              className="h-9 rounded-xl bg-card pl-9 text-xs"
            />
          </div>
          <Select value={moduleFilter} onValueChange={setModuleFilter}>
            <SelectTrigger aria-label="Filtrar por módulo" className="h-9 rounded-xl bg-card text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(MODULE_LABELS).map(([k, label]) => (
                <SelectItem key={k} value={k}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={severityFilter} onValueChange={setSeverityFilter}>
            <SelectTrigger aria-label="Filtrar por nivel" className="h-9 rounded-xl bg-card text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todos los niveles</SelectItem>
              <SelectItem value="alerta">Solo alertas (rojas)</SelectItem>
              <SelectItem value="aviso">Avisos (ediciones / ajustes)</SelectItem>
              <SelectItem value="info">Actividad normal</SelectItem>
            </SelectContent>
          </Select>
          {users.length > 1 && (
            <div className="sm:col-span-4">
              <Select value={userFilter} onValueChange={setUserFilter}>
                <SelectTrigger aria-label="Filtrar por usuario" className="h-9 max-w-xs rounded-xl bg-card text-xs">
                  <SelectValue placeholder="Todos los usuarios" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Todos los usuarios</SelectItem>
                  {users.map((u) => (
                    <SelectItem key={u} value={u}>
                      {u}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
        </div>

        <div className="overflow-y-auto px-5 py-4" style={{ maxHeight: "58dvh" }}>
          {error && (
            <p role="alert" className="mb-3 rounded-xl border border-primary/30 bg-primary/10 px-3 py-2 text-xs font-medium text-primary">
              {error}
            </p>
          )}
          {items.length === 0 ? (
            <p className="py-10 text-center text-sm text-muted-foreground">
              {loading ? "Cargando actividad…" : "No hay eventos que coincidan con este filtro."}
            </p>
          ) : (
            <div className="space-y-2" data-arrow-list>
              {items.map((item) => (
                <DetailedAuditRow key={item.id} item={item} today={today} />
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-border bg-muted/40 px-5 py-2.5 text-xs text-muted-foreground">
          <span className="tabular-nums">
            {`Mostrando ${items.length} de ${total} ${total === 1 ? "evento" : "eventos"}`}
          </span>
          <Button type="button" variant="outline" size="sm" className="h-8 rounded-xl px-3 text-xs" onClick={() => onOpenChange(false)}>
            Cerrar
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function ActivityLogCard({
  items = [],
  fetchAuditLog = null,
  isOwner = true,
  breakdown = [],
}) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const today = businessDay();
  const visible = useMemo(() => items.slice(0, 5), [items]);
  const alertCount = useMemo(
    () => items.filter((item) => item.severidad === "alerta" && businessDay(item.creadoEn) === today).length,
    [items, today],
  );

  // Para cuentas de cajero no se expone el historial completo del negocio: mostramos el desglose de cobros del día.
  if (!isOwner) {
    const total = breakdown.reduce((sum, b) => sum + (Number(b.value) || 0), 0);
    return (
      <section className="flex h-full flex-col rounded-2xl border border-border bg-card p-5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-[17px] font-medium">Cobros de hoy</h2>
        </div>
        <div className="mt-4 flex-1 space-y-3">
          {breakdown.length === 0 ? (
            <p className="py-8 text-center text-xs text-muted-foreground">Sin ventas registradas hoy.</p>
          ) : (
            breakdown.map((b) => {
              const pct = total > 0 ? Math.round(((Number(b.value) || 0) / total) * 100) : 0;
              return (
                <div key={b.label} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-muted-foreground">{b.label}</span>
                    <span className="font-semibold tabular-nums">
                      {`RD$ ${(Number(b.value) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div className={cn("h-full rounded-full", b.className || "bg-primary")} style={{ width: `${pct}%` }} />
                  </div>
                </div>
              );
            })
          )}
        </div>
      </section>
    );
  }

  return (
    <section
      data-activity-log-card="true"
      className="flex h-full min-w-0 flex-col rounded-2xl border border-border bg-card p-4 sm:p-5"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <h2 className="text-[17px] font-medium">Actividad</h2>
          {alertCount > 0 && (
            <span
              title={`${alertCount} ${alertCount === 1 ? "alerta hoy" : "alertas hoy"}`}
              className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-semibold text-primary tabular-nums"
            >
              <ShieldAlert className="h-3 w-3" />
              {alertCount}
            </span>
          )}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="min-h-8 shrink-0 px-2 text-muted-foreground"
          onClick={() => setDialogOpen(true)}
        >
          <span>Ver todo</span>
          <ArrowRight className="h-3.5 w-3.5" />
        </Button>
      </div>

      <div className="mt-2.5 flex-1">
        {visible.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center py-10 text-center">
            <Activity className="h-5 w-5 text-muted-foreground/60" />
            <p className="mt-2 text-xs text-muted-foreground">Sin actividad registrada aún.</p>
          </div>
        ) : (
          <div className="space-y-1" data-arrow-list>
            {visible.map((item) => (
              <CompactAuditRow
                key={item.id}
                item={item}
                today={today}
                onSelect={() => setDialogOpen(true)}
              />
            ))}
          </div>
        )}
      </div>

      <ActivityLogDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        initialItems={items}
        fetchAuditLog={fetchAuditLog}
        today={today}
      />
    </section>
  );
}
