import { useEffect, useState } from "react";
import {
  ArrowDownLeft,
  ArrowLeftRight,
  ArrowUpRight,
  Banknote,
  Calendar,
  HandCoins,
  Receipt,
  RotateCcw,
  Wallet,
} from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog.jsx";
import { Button } from "../ui/button.jsx";
import { formatDateTime, formatTime } from "../../lib/accounts.js";
import { formatCashMoney, formatMoney } from "../../lib/format.js";
import { cn } from "../../lib/utils.js";

const MOVE_META = {
  entrada: {
    label: "Entrada",
    icon: ArrowDownLeft,
    sign: "+",
    badgeClass: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
    amountClass: "text-emerald-700 dark:text-emerald-400",
  },
  cobro: {
    label: "Cobro",
    icon: HandCoins,
    sign: "+",
    badgeClass: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
    amountClass: "text-emerald-700 dark:text-emerald-400",
  },
  salida: {
    label: "Salida",
    icon: ArrowUpRight,
    sign: "−",
    badgeClass: "bg-accent text-primary",
    amountClass: "text-primary",
  },
  pago: {
    label: "Pago",
    icon: Receipt,
    sign: "−",
    badgeClass: "bg-accent text-primary",
    amountClass: "text-primary",
  },
};

function buildFallbackDetail(closure, fallbackMovements = []) {
  if (!closure) return null;
  const moves = (fallbackMovements || [])
    .filter((m) => (closure.id && m.sessionId === closure.id) || (closure.openedAt && closure.closedAt && m.date >= closure.openedAt && m.date <= closure.closedAt))
    .map((m) => ({
      id: m.id,
      type: m.type,
      amount: m.amount,
      description: m.description,
      date: m.date,
    }));
  const sumMove = (type) => moves.filter((m) => m.type === type).reduce((acc, m) => acc + (Number(m.amount) || 0), 0);
  const diff = (Math.round(closure.counted * 100) - Math.round(closure.expected * 100)) / 100;
  return {
    closure: {
      ...closure,
      closedBy: closure.cashier,
      difference: diff,
    },
    summary: {
      opening: closure.opening ?? 0,
      cashSales: closure.sales ?? 0,
      cardSales: 0,
      transferSales: 0,
      chequeSales: 0,
      creditSales: 0,
      entradas: sumMove("entrada"),
      salidas: sumMove("salida"),
      cobros: sumMove("cobro"),
      pagos: sumMove("pago"),
      expected: closure.expected ?? 0,
      invoices: 0,
      voidedCount: 0,
      voidedTotal: 0,
    },
    openingBreakdown: null,
    closingBreakdown: null,
    movements: moves,
    refunds: [],
  };
}

export function CashClosureDetailDialog({
  closure,
  open,
  onOpenChange,
  fetchDetail = null,
  fallbackMovements = [],
}) {
  const [detail, setDetail] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [breakdownTab, setBreakdownTab] = useState("closing");

  useEffect(() => {
    if (!open || !closure) return undefined;
    setBreakdownTab("closing");
    if (!fetchDetail) {
      setDetail(buildFallbackDetail(closure, fallbackMovements));
      setLoading(false);
      setError(null);
      return undefined;
    }
    let active = true;
    setLoading(true);
    setError(null);
    setDetail(null);
    fetchDetail(closure.id)
      .then((data) => {
        if (!active) return;
        setDetail(data);
        setLoading(false);
      })
      .catch((cause) => {
        if (!active) return;
        setError(cause?.message || "No se pudo cargar el detalle del cierre.");
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [open, closure?.id, fetchDetail, reloadTick]);

  const info = detail?.closure ?? closure;
  const summary = detail?.summary;
  const diff = info
    ? (Math.round((info.counted ?? 0) * 100) - Math.round((info.expected ?? 0) * 100)) / 100
    : 0;
  const closingRows = detail?.closingBreakdown ?? null;
  const openingRows = detail?.openingBreakdown ?? null;
  const activeRows = breakdownTab === "opening" ? openingRows : closingRows;
  const billsRows = activeRows ? activeRows.filter((r) => r.denom >= 50) : [];
  const coinsRows = activeRows ? activeRows.filter((r) => r.denom < 50) : [];
  const totalPieces = activeRows ? activeRows.reduce((sum, r) => sum + r.qty, 0) : 0;
  const activeTotal = breakdownTab === "opening" ? (info?.opening ?? 0) : (info?.counted ?? 0);
  const totalSales = summary
    ? (summary.cashSales ?? 0) + (summary.cardSales ?? 0) + (summary.transferSales ?? 0) + (summary.chequeSales ?? 0) + (summary.creditSales ?? 0)
    : (info?.sales ?? 0);
  const movements = detail?.movements ?? [];
  const refunds = detail?.refunds ?? [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="cash-closure-detail-dialog overflow-y-auto rounded-2xl p-5 sm:p-6"
        style={{ width: "calc(100vw - 2rem)", maxHeight: "calc(100dvh - 2rem)" }}
      >
        <DialogHeader className="pr-8 text-left">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent text-primary">
                <Calendar className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <DialogTitle className="text-lg font-semibold leading-tight">
                  {"Detalle del cierre de caja"}
                </DialogTitle>
                <DialogDescription className="mt-0.5 text-xs">
                  {info ? (
                    <>
                      {`Cajero: ${info.cashier}`}
                      {info.closedBy && info.closedBy !== info.cashier ? ` · Cerró: ${info.closedBy}` : ""}
                      {" · "}
                      {`Abierta ${formatDateTime(info.openedAt)}`}
                      {info.closedAt ? ` → Cerrada ${formatDateTime(info.closedAt)}` : ""}
                    </>
                  ) : (
                    "Resumen de efectivo, billetes y movimientos del turno."
                  )}
                </DialogDescription>
              </div>
            </div>
            {info && (
              <span
                className={cn(
                  "shrink-0 rounded-full px-3 py-1 text-xs font-semibold tabular-nums",
                  diff === 0
                    ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                    : diff > 0
                      ? "bg-amber-500/10 text-amber-700 dark:text-amber-400"
                      : "bg-accent text-primary",
                )}
              >
                {diff === 0
                  ? "Caja cuadrada"
                  : diff > 0
                    ? `Sobrante + ${formatCashMoney(diff)}`
                    : `Faltante − ${formatCashMoney(Math.abs(diff))}`}
              </span>
            )}
          </div>
        </DialogHeader>

        {loading ? (
          <div className="rounded-2xl border border-border bg-card p-6 text-center text-sm text-muted-foreground">
            {"Cargando detalle del cierre…"}
          </div>
        ) : error ? (
          <div role="alert" className="space-y-3 rounded-2xl border border-border bg-card p-4 text-sm">
            <p className="font-medium text-primary">{error}</p>
            <Button type="button" variant="outline" size="sm" className="rounded-full bg-card px-4" onClick={() => setReloadTick((n) => n + 1)}>
              {"Reintentar"}
            </Button>
          </div>
        ) : info && summary ? (
          <div className="cash-closure-body space-y-4">
            <div className="cash-closure-kpi-grid">
              <div className="rounded-2xl border border-border bg-card px-4 py-3">
                <p className="text-xs text-muted-foreground">{"Fondo inicial"}</p>
                <p className="mt-0.5 text-lg font-semibold tracking-tight tabular-nums text-foreground">
                  {formatCashMoney(info.opening)}
                </p>
              </div>
              <div className="rounded-2xl border border-border bg-card px-4 py-3">
                <p className="text-xs text-muted-foreground">{"Esperado"}</p>
                <p className="mt-0.5 text-lg font-semibold tracking-tight tabular-nums text-foreground">
                  {formatCashMoney(info.expected)}
                </p>
              </div>
              <div className="rounded-2xl border border-border bg-card px-4 py-3">
                <p className="text-xs text-muted-foreground">{"Contado"}</p>
                <p className="mt-0.5 text-lg font-semibold tracking-tight tabular-nums text-foreground">
                  {formatCashMoney(info.counted ?? 0)}
                </p>
              </div>
              <div className="rounded-2xl border border-border bg-card px-4 py-3">
                <p className="text-xs text-muted-foreground">{"Diferencia"}</p>
                <p
                  className={cn(
                    "mt-0.5 text-lg font-semibold tracking-tight tabular-nums",
                    diff === 0
                      ? "text-emerald-700 dark:text-emerald-400"
                      : diff > 0
                        ? "text-amber-700 dark:text-amber-400"
                        : "text-primary",
                  )}
                >
                  {diff === 0
                    ? "RD$ 0"
                    : `${diff > 0 ? "+" : "−"} ${formatCashMoney(Math.abs(diff))}`}
                </p>
              </div>
            </div>

            <div className="cash-closure-detail-grid">
              <div className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent text-primary">
                      <Banknote className="h-3.5 w-3.5" />
                    </div>
                    <p className="whitespace-nowrap text-sm font-semibold text-foreground">{"Billetes y monedas"}</p>
                  </div>
                  <div
                    role="group"
                    aria-label="Momento del conteo de efectivo"
                    className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-border bg-muted/60 p-0.5 text-[11px]"
                  >
                    <button
                      type="button"
                      aria-pressed={breakdownTab === "closing"}
                      onClick={() => setBreakdownTab("closing")}
                      className={cn(
                        "whitespace-nowrap rounded-full px-2.5 py-1 font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        breakdownTab === "closing"
                          ? "bg-foreground text-background shadow-sm"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {"Al cierre"}
                    </button>
                    <button
                      type="button"
                      aria-pressed={breakdownTab === "opening"}
                      onClick={() => setBreakdownTab("opening")}
                      className={cn(
                        "whitespace-nowrap rounded-full px-2.5 py-1 font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        breakdownTab === "opening"
                          ? "bg-foreground text-background shadow-sm"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {"Al inicio"}
                    </button>
                  </div>
                </div>

                {activeRows === null ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed border-border bg-muted/30 px-4 py-6 text-center">
                    <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
                      <Banknote className="h-4 w-4" />
                    </div>
                    <p className="max-w-xs text-xs text-muted-foreground">
                      {breakdownTab === "opening"
                        ? "No se registró desglose por billete al abrir este turno."
                        : "Este cierre es anterior al registro de billetes y monedas. Los cierres nuevos guardan el conteo exacto."}
                    </p>
                  </div>
                ) : activeRows.length === 0 ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed border-border bg-muted/30 px-4 py-6 text-center">
                    <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
                      <Banknote className="h-4 w-4" />
                    </div>
                    <p className="max-w-xs text-xs text-muted-foreground">
                      {breakdownTab === "opening"
                        ? "Apertura registrada en RD$ 0 (sin billetes ni monedas)."
                        : "Conteo cerrado en RD$ 0 (sin billetes ni monedas)."}
                    </p>
                  </div>
                ) : (
                  <div className="flex flex-1 flex-col gap-3 text-xs">
                    {billsRows.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                          {"Billetes"}
                        </p>
                        <div className="divide-y divide-border overflow-hidden rounded-xl border border-border">
                          {billsRows.map((row) => (
                            <div key={row.denom} className="grid grid-cols-3 items-center gap-2 px-3 py-1.5 tabular-nums">
                              <span className="font-medium text-foreground">
                                {`RD$ ${row.denom.toLocaleString("en-US")}`}
                              </span>
                              <span className="text-center text-muted-foreground">
                                {`× ${row.qty}`}
                              </span>
                              <span className="text-right font-semibold text-foreground">
                                {formatCashMoney(row.subtotal)}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    {coinsRows.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                          {"Monedas"}
                        </p>
                        <div className="divide-y divide-border overflow-hidden rounded-xl border border-border">
                          {coinsRows.map((row) => (
                            <div key={row.denom} className="grid grid-cols-3 items-center gap-2 px-3 py-1.5 tabular-nums">
                              <span className="font-medium text-foreground">
                                {`RD$ ${row.denom.toLocaleString("en-US")}`}
                              </span>
                              <span className="text-center text-muted-foreground">
                                {`× ${row.qty}`}
                              </span>
                              <span className="text-right font-semibold text-foreground">
                                {formatCashMoney(row.subtotal)}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    <div className="mt-auto flex items-center justify-between rounded-xl bg-muted/60 px-3.5 py-2.5 text-xs font-semibold tabular-nums text-foreground">
                      <span>
                        {`${breakdownTab === "opening" ? "Total al inicio" : "Total al cierre"} · ${totalPieces} ${totalPieces === 1 ? "pieza" : "piezas"}`}
                      </span>
                      <span>{formatCashMoney(activeTotal)}</span>
                    </div>
                  </div>
                )}
              </div>

              <div className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4">
                <div className="flex items-center gap-2">
                  <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent text-primary">
                    <Wallet className="h-3.5 w-3.5" />
                  </div>
                  <p className="text-sm font-semibold text-foreground">{"Resumen del turno"}</p>
                </div>
                <div className="space-y-1 text-xs">
                  {[
                    ["Fondo inicial", summary.opening, "+"],
                    ["Ventas en efectivo", summary.cashSales, "+"],
                    ["Entradas manuales", summary.entradas, "+"],
                    ["Cobros en efectivo", summary.cobros, "+"],
                    ["Salidas manuales", summary.salidas, "−"],
                    ["Pagos en efectivo", summary.pagos, "−"],
                  ].map(([label, value, sign]) => (
                    <div key={label} className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">{label}</span>
                      <span
                        className={cn(
                          "tabular-nums",
                          value > 0 ? "font-medium text-foreground" : "text-muted-foreground",
                        )}
                      >
                        {`${sign} ${formatCashMoney(value)}`}
                      </span>
                    </div>
                  ))}
                  {Boolean(summary.roundingAdjustment) && (
                    <div className="flex items-center justify-between gap-2 text-muted-foreground">
                      <span>{"Ajuste centavos previos"}</span>
                      <span className="tabular-nums">
                        {`${summary.roundingAdjustment > 0 ? "+" : "−"} ${formatMoney(Math.abs(summary.roundingAdjustment))}`}
                      </span>
                    </div>
                  )}
                  <div className="!mt-2.5 flex items-center justify-between gap-2 rounded-xl bg-muted/60 px-3 py-2 font-semibold text-foreground">
                    <span>{"Efectivo esperado"}</span>
                    <span className="tabular-nums">{formatCashMoney(info.expected)}</span>
                  </div>
                </div>

                <div className="flex flex-1 flex-col gap-1 border-t border-border pt-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">{"Ventas por forma de pago"}</span>
                    <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums">
                      {`${summary.invoices} ${summary.invoices === 1 ? "factura" : "facturas"}`}
                    </span>
                  </div>
                  {[
                    ["Efectivo", summary.cashSales],
                    ["Tarjeta", summary.cardSales],
                    ["Transferencia", summary.transferSales],
                    ...((summary.chequeSales ?? 0) > 0 ? [["Cheque", summary.chequeSales]] : []),
                    ["Crédito", summary.creditSales],
                  ].map(([label, value]) => (
                    <div key={label} className="flex items-center justify-between gap-2">
                      <span className="text-muted-foreground">{label}</span>
                      <span
                        className={cn(
                          "tabular-nums",
                          value > 0 ? "font-medium text-foreground" : "text-muted-foreground",
                        )}
                      >
                        {formatCashMoney(value)}
                      </span>
                    </div>
                  ))}
                  <div className="mt-auto space-y-1 pt-1.5">
                    <div className="flex items-center justify-between gap-2 border-t border-border pt-2 font-semibold text-foreground">
                      <span>{"Total vendido"}</span>
                      <span className="tabular-nums">{formatCashMoney(totalSales)}</span>
                    </div>
                    {summary.voidedCount > 0 && (
                      <p className="text-[11px] text-muted-foreground tabular-nums">
                        {`Anuladas en el turno: ${summary.voidedCount} (${formatCashMoney(summary.voidedTotal)})`}
                      </p>
                    )}
                  </div>
                </div>
              </div>

              <div className="cash-closure-movements-card flex flex-col gap-3 rounded-2xl border border-border bg-card p-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent text-primary">
                      <ArrowLeftRight className="h-3.5 w-3.5" />
                    </div>
                    <p className="truncate text-sm font-semibold text-foreground">
                      {"Entradas y salidas"}
                    </p>
                  </div>
                  <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground tabular-nums">
                    {`${movements.length} mov.`}
                  </span>
                </div>
                {movements.length === 0 ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed border-border bg-muted/30 px-4 py-6 text-center">
                    <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
                      <ArrowLeftRight className="h-4 w-4" />
                    </div>
                    <p className="max-w-xs text-xs text-muted-foreground">
                      {"No hubo entradas, salidas, cobros ni pagos en efectivo en este turno."}
                    </p>
                  </div>
                ) : (
                  <ul className="cash-closure-movements-list divide-y divide-border">
                    {movements.map((m) => {
                      const ui = MOVE_META[m.type] || MOVE_META.entrada;
                      const Icon = ui.icon;
                      return (
                        <li key={m.id} className="flex items-center gap-2.5 py-2 text-xs">
                          <div className={cn("flex h-7 w-7 shrink-0 items-center justify-center rounded-lg", ui.badgeClass)}>
                            <Icon className="h-3.5 w-3.5" />
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="truncate font-medium text-foreground" title={m.description}>
                              {m.description}
                            </p>
                            <p className="text-[11px] text-muted-foreground">
                              {`${ui.label} · ${formatTime(m.date)}`}
                            </p>
                          </div>
                          <span className={cn("shrink-0 font-semibold tabular-nums", ui.amountClass)}>
                            {`${ui.sign} ${formatCashMoney(m.amount)}`}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}

                {refunds.length > 0 && (
                  <div className="mt-auto space-y-1.5 border-t border-border pt-2.5">
                    <p className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                      <RotateCcw className="h-3.5 w-3.5 text-primary" />
                      <span>{`Devoluciones en caja (${refunds.length})`}</span>
                    </p>
                    <ul className="divide-y divide-border text-xs">
                      {refunds.map((r) => (
                        <li key={r.id} className="flex items-center justify-between gap-2 py-1">
                          <span className="truncate text-muted-foreground">
                            {`FAC-${String(r.saleId).padStart(4, "0")}${r.reason ? ` · ${r.reason}` : ""} · ${formatTime(r.date)}`}
                          </span>
                          <span className="shrink-0 font-semibold tabular-nums text-primary">
                            {`− ${formatCashMoney(r.amount)}`}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : null}

        <DialogFooter>
          <Button type="button" variant="outline" className="h-9 rounded-full bg-card px-5" onClick={() => onOpenChange(false)}>
            {"Cerrar"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
