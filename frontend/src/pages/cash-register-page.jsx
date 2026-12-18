// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { ArrowDownLeft } from "lucide-react";
import { HandCoins } from "lucide-react";
import { ArrowUpRight } from "lucide-react";
import { Receipt } from "lucide-react";
import { usePosStore } from "../data/pos-context.jsx";
import { PageHeader } from "../components/pos/page-header.jsx";
import { formatTime } from "../lib/accounts.js";
import { Button } from "../components/ui/button.jsx";
import { Plus } from "lucide-react";
import { Lock } from "lucide-react";
import { LockOpen } from "lucide-react";
import { Input } from "../components/ui/input.jsx";
import { toast as ue } from "sonner";
import { formatCashMoney, formatMoney, formatWholeCashInput, parseWholeCashInput } from "../lib/format.js";
import { MoneyDisplay } from "../components/pos/money-display.jsx";
import { MiniStat } from "../components/pos/section-card.jsx";
import { Banknote } from "lucide-react";
import { CreditCard } from "lucide-react";
import { ArrowLeftRight } from "lucide-react";
import { SectionCard } from "../components/pos/section-card.jsx";
import { Wallet } from "lucide-react";
import { EmptyState } from "../components/pos/section-card.jsx";
import { cn } from "../lib/utils.js";
import { History, ChevronRight } from "lucide-react";
import { formatDateTime } from "../lib/accounts.js";
import { CashCountDialog } from "../components/pos/cash-count-dialog.jsx";
import { CashMovementDialog } from "../components/pos/cash-movement-dialog.jsx";
import { CashClosureDetailDialog } from "../components/pos/cash-closure-detail-dialog.jsx";
import { isEditableElement, isTouchMobile } from "../data/keyboard-shortcuts.js";
import { useNavigate } from "react-router-dom";
import { canUsePhysicalDrawer, openPhysicalCashDrawer } from "../data/cash-drawer.js";
import { Inbox } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
const CLOSURES_PAGE_SIZE = 25;
const ALL_OPENING_DENOMINATIONS = [
  { value: 5, label: "RD$ 5", defaultQty: 40, optional: false },
  { value: 10, label: "RD$ 10", defaultQty: 40, optional: false },
  { value: 25, label: "RD$ 25", defaultQty: 40, optional: false },
  { value: 50, label: "RD$ 50", defaultQty: 40, optional: false },
  { value: 100, label: "RD$ 100", defaultQty: 40, optional: false },
  { value: 200, label: "RD$ 200", defaultQty: 0, optional: true },
  { value: 500, label: "RD$ 500", defaultQty: 6, optional: false },
  { value: 1000, label: "RD$ 1,000", defaultQty: 0, optional: true },
  { value: 2000, label: "RD$ 2,000", defaultQty: 0, optional: true },
];
function defaultDenomCounts() {
  return Object.fromEntries(ALL_OPENING_DENOMINATIONS.map((d) => [d.value, String(d.defaultQty)]));
}
function zeroDenomCounts() {
  return Object.fromEntries(ALL_OPENING_DENOMINATIONS.map((d) => [d.value, "0"]));
}
function sumDenomCounts(counts, list = ALL_OPENING_DENOMINATIONS) {
  let total = 0;
  for (const d of list) {
    const qty = Number(counts?.[d.value]);
    if (Number.isFinite(qty) && qty > 0) total += d.value * Math.floor(qty);
  }
  return total;
}
const DEFAULT_OPENING_TOTAL = sumDenomCounts(defaultDenomCounts());
var MOVE_UI = {
  entrada: {
    label: "Entrada",
    icon: ArrowDownLeft,
    sign: "+",
    className: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  },
  cobro: {
    label: "Cobro",
    icon: HandCoins,
    sign: "+",
    className: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400",
  },
  salida: {
    label: "Salida",
    icon: ArrowUpRight,
    sign: "−",
    className: "bg-accent text-primary",
  },
  pago: {
    label: "Pago",
    icon: Receipt,
    sign: "−",
    className: "bg-accent text-primary",
  },
};
function CashRegisterPage() {
  const {
    runtime,
    settings,
    cashSession = {open:false,openedAt:"",cashier:""},
    cashSummary: s = {},
    cashMovements = [],
    closures = [],
    openCash,
    closeCash,
    addCashMovement,
    fetchCashClosureDetail,
  } = usePosStore();
  const navigate = useNavigate();
  const optionalBillsKey = Array.isArray(settings?.openingOptionalBills)
    ? settings.openingOptionalBills.join(",")
    : "";
  const visibleOpeningDenominations = useMemo(() => {
    const enabled = new Set(Array.isArray(settings?.openingOptionalBills) ? settings.openingOptionalBills : []);
    return ALL_OPENING_DENOMINATIONS.filter((d) => !d.optional || enabled.has(d.value));
  }, [optionalBillsKey]);
  const [denomCounts, setDenomCounts] = useState(() => defaultDenomCounts());
  const [opening, setOpening] = useState(runtime ? formatWholeCashInput(DEFAULT_OPENING_TOTAL) : formatWholeCashInput(5000));
  const openingInputRef = useRef(null);
  const updateDenomCount = (denomValue, rawValue) => {
    const clean = rawValue.replace(/[^\d]/g, "").slice(0, 5);
    const next = { ...denomCounts, [denomValue]: clean };
    setDenomCounts(next);
    setOpening(formatWholeCashInput(sumDenomCounts(next, visibleOpeningDenominations)));
  };
  const applyDefaultDenoms = () => {
    const next = defaultDenomCounts();
    setDenomCounts(next);
    setOpening(formatWholeCashInput(DEFAULT_OPENING_TOTAL));
  };
  const clearDenomsToZero = () => {
    setDenomCounts(zeroDenomCounts());
    setOpening("0");
  };
  const [closuresPage, setClosuresPage] = useState(1);
  const closuresTotalPages = Math.max(1, Math.ceil(closures.length / CLOSURES_PAGE_SIZE));
  const safeClosuresPage = Math.min(closuresPage, closuresTotalPages);
  const visibleClosures = useMemo(
    () => closures.slice((safeClosuresPage - 1) * CLOSURES_PAGE_SIZE, safeClosuresPage * CLOSURES_PAGE_SIZE),
    [closures, safeClosuresPage],
  );
  const [countOpen, setCountOpen] = useState(false);
  const [moveOpen, setMoveOpen] = useState(false);
  const [selectedClosure, setSelectedClosure] = useState(null);
  const [sending, setSending] = useState(null);
  const [failure, setFailure] = useState(null);
  const inFlight = useRef(false);
  const locked = !!sending || !!failure?.retry;
  const hasPending = Boolean(runtime?.pending && runtime.inFlightOperationId !== runtime.pending.id);
  const unavailable = !!runtime && (runtime.connection !== "connected" || hasPending || (runtime.busy && !sending));
  const disabled = locked || unavailable;
  const operational = Boolean(runtime);
  useEffect(() => {
    if (!operational || cashSession.open || disabled || isTouchMobile()) return undefined;
    const raf = window.requestAnimationFrame(() => {
      if (isEditableElement(document.activeElement)) return;
      openingInputRef.current?.focus();
      openingInputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [operational, cashSession.open, disabled]);
  const openingTrimmed = parseWholeCashInput(opening);
  const validOpening = /^\d{1,12}$/.test(openingTrimmed) && Number.isSafeInteger(Number(openingTrimmed));
  const openingHasDecimals = openingTrimmed !== "" && !validOpening;
  const sessionMoves = cashMovements.filter(
    (m) => runtime ? m.sessionId === cashSession.id : m.date >= cashSession.openedAt,
  );
  const totalSales =
    (s.cashSales ?? 0) + (s.cardSales ?? 0) + (s.transferSales ?? 0) + (s.chequeSales ?? 0) + (s.creditSales ?? 0);
  async function submit(kind, args, retry = false) {
    if (inFlight.current || (runtime && !retry && disabled)) return;
    inFlight.current = true;
    setSending(kind);
    setFailure(null);
    try {
      let result;
      if (retry) result = await failure.retry();
      else if (kind === "open") {
        let openingBreakdown;
        if (runtime && sumDenomCounts(denomCounts, visibleOpeningDenominations) === Number(args.amount)) {
          openingBreakdown = {};
          for (const d of visibleOpeningDenominations) {
            const qty = Math.floor(Number(denomCounts[d.value]) || 0);
            if (qty > 0) openingBreakdown[String(d.value)] = qty;
          }
        }
        result = await openCash(runtime
          ? { databaseId: runtime.databaseId, monto: args.amount, ...(openingBreakdown ? { desglose: openingBreakdown } : {}) }
          : Number(args.amount));
      } else if (kind === "close") result = await closeCash(runtime ? {
        databaseId: runtime.databaseId,
        cajaId: cashSession.id,
        version: cashSession.version,
        conteo: args.counted,
        ...(args.breakdown ? { desglose: args.breakdown } : {}),
      } : args.counted);
      else result = await (runtime ? addCashMovement({ databaseId: runtime.databaseId, cajaId: cashSession.id,
        version: cashSession.version, tipo: args.type, monto: args.amount, concepto: args.description })
        : addCashMovement(args.type, Number(args.amount), args.description));
      if (kind === "open") ue.success("Caja abierta", { description: `Fondo inicial ${formatCashMoney(Number(args.amount))}` });
      else if (kind === "close") {
        const closure = runtime ? result.result : result;
        const diff = (Math.round(closure.counted * 100) - Math.round(closure.expected * 100)) / 100;
        setCountOpen(false);
        if (runtime) applyDefaultDenoms();
        ue.success("Caja cerrada", { description: diff === 0 ? "La caja cuadró perfectamente."
          : `${diff > 0 ? "Sobrante" : "Faltante"} de ${formatCashMoney(Math.abs(diff))}` });
      } else {
        setMoveOpen(false);
        ue.success(`${args.type === "entrada" ? "Entrada" : "Salida"} registrada`, { description: formatCashMoney(Number(args.amount)) });
      }
    } catch (error) {
      setFailure({ kind, args, message: error.message,
        retry: error.retry ?? (retry && !error.definitive ? failure.retry : null) });
    } finally {
      inFlight.current = false;
      setSending(null);
    }
  }
  const retry = () => submit(failure.kind, failure.args, true);
  const changeDialog = (setOpen) => (open) => {
    if (locked) return;
    setFailure(null);
    setOpen(open);
  };
  return (
    <div className="space-y-6">
      <PageHeader
        title="Caja"
        description={
          cashSession.open
            ? (() => {
                const opened = formatTime(cashSession.openedAt);
                return `Caja 01 abierta por ${cashSession.cashier} a las ${opened}${opened.endsWith(".") ? "" : "."}`;
              })()
            : "La caja está cerrada. Ábrela con el fondo inicial para empezar a vender."
        }
        actions={
          cashSession.open && (
            <Fragment>
              {canUsePhysicalDrawer() && (
                <Button
                  type="button"
                  variant="outline"
                  className="h-10 rounded-full bg-card px-5"
                  onClick={async () => {
                    const res = await openPhysicalCashDrawer();
                    if (res.ok) {
                      ue.success("Gaveta abierta", { description: res.printer ? `Impresora: ${res.printer}` : undefined });
                    } else if (res.needsSetup) {
                      ue.info(res.error, {
                        action: {
                          label: "Conectar",
                          onClick: () => navigate(runtime?.isOwner ? "/configuracion?tab=facturacion" : "/configuracion"),
                        },
                      });
                    } else {
                      ue.error(res.error || "No se pudo abrir la gaveta registradora.");
                    }
                  }}
                >
                  <Inbox />
                  {"Abrir gaveta"}
                </Button>
              )}
              <Button
                variant="outline"
                data-shortcut-new="true"
                className="h-10 rounded-full bg-card px-5"
                disabled={disabled}
                onClick={() => changeDialog(setMoveOpen)(true)}
              >
                <Plus />
                {"Entrada / salida"}
              </Button>
              <Button
                className="h-10 rounded-full px-5 shadow-md shadow-primary/20"
                disabled={disabled}
                onClick={() => changeDialog(setCountOpen)(true)}
              >
                <Lock />
                {"Cerrar caja"}
              </Button>
            </Fragment>
          )
        }
      />
      {runtime && unavailable && !locked && <p role="status" className="rounded-xl border border-border bg-card p-4 text-sm">
        {hasPending ? "Hay una operación pendiente de confirmación. Resuélvela antes de continuar."
          : runtime.busy ? "Espera a que termine la operación en curso." : "Conecta con el servicio para registrar operaciones de caja."}
      </p>}
      {!countOpen && !moveOpen && (sending || failure) && <div role={failure ? "alert" : "status"} className="space-y-2 rounded-xl border border-border bg-card p-4 text-sm">
        <p>{sending ? "Confirmando la apertura…" : failure.message}</p>
        {failure?.retry && <Button variant="outline" disabled={!!sending || runtime?.busy} onClick={retry}>Reintentar apertura</Button>}
      </div>}
      {!cashSession.open ? (
        <div className={cn("cash-open-card mx-auto rounded-2xl border border-border bg-card p-6 text-center", runtime ? (visibleOpeningDenominations.length > 6 ? "max-w-xl" : "max-w-lg") : "max-w-md")}>
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-accent text-primary">
            <LockOpen className="h-6 w-6" />
          </div>
          <h2 className="mt-4 text-lg font-semibold">{"Abrir caja"}</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {"¿Con cuánto efectivo empiezas el turno?"}
          </p>
          <div className="relative mt-5">
            <span className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">
              {"RD$"}
            </span>
            <Input ref={openingInputRef} disabled={disabled}
              aria-label="Fondo inicial"
              data-shortcut-search="true"
              type="text"
              inputMode="numeric"
              placeholder="0"
              value={opening}
              onFocus={(e) => e.target.select()}
              onChange={(e) => setOpening(formatWholeCashInput(e.target.value))}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !disabled && validOpening) {
                  e.preventDefault();
                  if (!e.repeat) submit("open", { amount: openingTrimmed });
                }
              }}
              className="h-14 rounded-xl pl-14 text-center text-2xl font-semibold tabular-nums"
            />
          </div>
          {openingHasDecimals && (
            <p role="alert" className="mt-2 text-xs font-medium text-primary">
              {"Usa pesos enteros sin centavos."}
            </p>
          )}
          {runtime ? (
            <div className="mt-4 space-y-2.5 text-left">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-medium text-muted-foreground">
                  {"Monedas y billetes (edita si falta alguno)"}
                </p>
                <div className="mobile-touch-controls flex items-center gap-1.5">
                  <button
                    disabled={disabled}
                    type="button"
                    onClick={applyDefaultDenoms}
                    className="rounded-lg border border-border px-2.5 py-1 text-xs font-medium tabular-nums text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    {`Base (${DEFAULT_OPENING_TOTAL.toLocaleString("en-US")})`}
                  </button>
                  <button
                    disabled={disabled}
                    type="button"
                    onClick={clearDenomsToZero}
                    className="rounded-lg border border-border px-2.5 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    {"En 0"}
                  </button>
                </div>
              </div>
              <div className="cash-open-denom-grid" data-arrow-list="inputs">
                {visibleOpeningDenominations.map((denom) => {
                  const qtyStr = denomCounts[denom.value] ?? "0";
                  const qtyNum = Number(qtyStr) || 0;
                  const sub = denom.value * qtyNum;
                  return (
                    <label key={denom.value} className="cash-open-denom-card" data-arrow-row>
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="whitespace-nowrap text-xs font-semibold text-foreground tabular-nums">
                          {denom.label}
                        </span>
                        <span className="whitespace-nowrap text-[11px] text-muted-foreground tabular-nums">
                          {`RD$ ${sub.toLocaleString("en-US")}`}
                        </span>
                      </div>
                      <input
                        type="text"
                        inputMode="numeric"
                        data-arrow-col="denom"
                        disabled={disabled}
                        aria-label={`Cantidad de ${denom.label}`}
                        value={qtyStr}
                        onFocus={(e) => e.target.select()}
                        onChange={(e) => updateDenomCount(denom.value, e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !disabled && validOpening) {
                            e.preventDefault();
                            if (!e.repeat) submit("open", { amount: openingTrimmed });
                          }
                        }}
                        className="cash-open-denom-input"
                      />
                    </label>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="mobile-touch-controls mt-3 flex flex-wrap justify-center gap-2">
              {[2000, 3000, 5000, 1e4].map((a) => (
                <button disabled={disabled}
                  type="button"
                  onClick={() => setOpening(formatWholeCashInput(a))}
                  className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium tabular-nums text-muted-foreground hover:text-foreground"
                  key={a}
                >
                  {a.toLocaleString("en-US")}
                </button>
              ))}
            </div>
          )}
          <Button
            disabled={disabled || !validOpening}
            className="mt-6 h-12 w-full rounded-xl text-[15px] font-semibold"
            onClick={() => submit("open", { amount: openingTrimmed })}
          >
            {"Abrir caja"}
          </Button>
        </div>
      ) : (
        <Fragment>
          <div className="grid gap-4 lg:grid-cols-3">
            <div className="relative overflow-hidden rounded-2xl bg-primary p-6 text-primary-foreground lg:col-span-1">
              <div className="pointer-events-none absolute -right-10 -top-10 h-40 w-40 rounded-full bg-primary-foreground/10" />
              <p className="text-sm text-primary-foreground/80">
                {"Efectivo esperado en caja"}
              </p>
              <MoneyDisplay
                value={s.expected}
                showCents={false}
                className="mt-1 text-[40px] leading-tight"
                symbolClassName="text-primary-foreground/70"
                centsClassName="text-primary-foreground/55"
              />
              <div className="mt-6 space-y-2 border-t border-primary-foreground/20 pt-4 text-sm">
                {[
                  ["Fondo inicial", s.opening, "+"],
                  ["Ventas en efectivo", s.cashSales, "+"],
                  ["Entradas", s.entradas, "+"],
                  ["Cobros en efectivo", s.cobros, "+"],
                  ["Salidas", s.salidas, "−"],
                  ["Pagos en efectivo", s.pagos, "−"],
                ].map(([label, value, sign]) => (
                  <div className="flex justify-between" key={label}>
                    <span className="text-primary-foreground/75">{label}</span>
                    <span className="font-medium tabular-nums">
                      {sign} {formatCashMoney(value)}
                    </span>
                  </div>
                ))}
                {Boolean(s.roundingAdjustment) && (
                  <div className="flex justify-between text-xs text-primary-foreground/80">
                    <span>{"Ajuste centavos previos"}</span>
                    <span className="font-medium tabular-nums">
                      {s.roundingAdjustment > 0 ? "+" : "−"} {formatMoney(Math.abs(s.roundingAdjustment))}
                    </span>
                  </div>
                )}
              </div>
            </div>
            <div className="grid gap-4 sm:grid-cols-2 lg:col-span-2">
              <MiniStat
                icon={Banknote}
                tone="success"
                label="Ventas en efectivo"
                value={formatCashMoney(s.cashSales)}
              />
              <MiniStat
                icon={CreditCard}
                label="Ventas con tarjeta"
                value={formatCashMoney(s.cardSales)}
                hint="Va al banco, no a la caja"
              />
              <MiniStat
                icon={ArrowLeftRight}
                label="Transferencias"
                value={formatCashMoney(s.transferSales)}
                hint="Va al banco, no a la caja"
              />
              <MiniStat
                icon={HandCoins}
                tone="warning"
                label="Ventas a crédito"
                value={formatCashMoney(s.creditSales)}
                hint="Pasan a Cuentas x cobrar"
              />
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-card p-4 sm:col-span-2">
                <div>
                  <p className="text-xs text-muted-foreground">
                    {"Total vendido en el turno"}
                  </p>
                  <p className="text-2xl font-semibold tabular-nums">
                    {formatCashMoney(totalSales)}
                  </p>
                  {(s.chequeSales ?? 0) > 0 && (
                    <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                      {`Incluye cheques: ${formatMoney(s.chequeSales)} (no entra a efectivo de caja)`}
                    </p>
                  )}
                </div>
                <div className="text-right">
                  <p className="text-xs text-muted-foreground">{"Facturas"}</p>
                  <p className="text-2xl font-semibold tabular-nums">
                    {s.invoices}
                  </p>
                </div>
              </div>
            </div>
          </div>
          <SectionCard
            title="Movimientos del turno"
            icon={Wallet}
            actions={
              <Button
                variant="outline"
                size="sm"
                className="rounded-lg bg-card"
                disabled={disabled}
                onClick={() => changeDialog(setMoveOpen)(true)}
              >
                <Plus />
                {"Nuevo"}
              </Button>
            }
            bodyClassName="pt-3"
          >
            {sessionMoves.length === 0 ? (
              <EmptyState
                icon={Wallet}
                title="Sin movimientos"
                description="Entradas, salidas, cobros y pagos en efectivo aparecerán aquí."
              />
            ) : (
              <ul className="divide-y divide-border">
                {sessionMoves.map((m) => {
                  const ui = MOVE_UI[m.type];
                  const Icon = ui.icon;
                  return (
                    <li className="flex items-center gap-3 py-3" key={m.id}>
                      <div
                        className={cn(
                          "flex h-9 w-9 items-center justify-center rounded-xl",
                          ui.className,
                        )}
                      >
                        <Icon className="h-4 w-4" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium">
                          {m.description}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {ui.label}
                          {" · "}
                          {formatTime(m.date)}
                        </p>
                      </div>
                      <span className="font-semibold tabular-nums">
                        {ui.sign} {formatCashMoney(m.amount)}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </SectionCard>
        </Fragment>
      )}
      <SectionCard
        title="Cierres anteriores"
        description={closures.length > 0 ? "Haz clic en un cierre para ver billetes, entradas, salidas y ventas del turno." : undefined}
        icon={History}
        bodyClassName="p-0 pt-4"
      >
        {closures.length === 0 ? (
          <p className="px-5 pb-5 text-sm text-muted-foreground">
            {"Sin cierres registrados."}
          </p>
        ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[680px] text-sm">
            <thead>
              <tr className="border-y border-border bg-muted/50 text-left text-xs text-muted-foreground">
                <th className="px-5 py-2.5 font-medium">{"Cierre"}</th>
                <th className="px-3 py-2.5 font-medium">{"Cajero"}</th>
                <th className="px-3 py-2.5 text-right font-medium">
                  {"Ventas"}
                </th>
                <th className="px-3 py-2.5 text-right font-medium">
                  {"Esperado"}
                </th>
                <th className="px-3 py-2.5 text-right font-medium">
                  {"Contado"}
                </th>
                <th className="px-5 py-2.5 text-right font-medium">
                  {"Diferencia"}
                </th>
              </tr>
            </thead>
            <tbody>
              {visibleClosures.map((c) => {
                const diff = (Math.round(c.counted * 100) - Math.round(c.expected * 100)) / 100;
                return (
                  <tr
                    key={c.id}
                    tabIndex={0}
                    title={`Ver detalle del cierre ${formatDateTime(c.closedAt)}`}
                    onClick={() => setSelectedClosure(c)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelectedClosure(c);
                      }
                    }}
                    className="cursor-pointer border-b border-border transition-colors last:border-0 hover:bg-muted/40 focus-visible:bg-muted/40 focus-visible:outline-none"
                  >
                    <td className="px-5 py-3 font-medium">
                      {formatDateTime(c.closedAt)}
                    </td>
                    <td className="px-3 py-3 text-muted-foreground">
                      {c.cashier}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums">
                      {formatCashMoney(c.sales)}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums text-muted-foreground">
                      {formatCashMoney(c.expected)}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums">
                      {formatCashMoney(c.counted)}
                    </td>
                    <td className="px-5 py-3 text-right">
                      <span className="inline-flex items-center justify-end gap-1.5">
                        <span
                          className={cn(
                            "rounded-full px-2 py-0.5 text-xs font-semibold tabular-nums",
                            diff === 0
                              ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                              : diff > 0
                                ? "bg-amber-500/10 text-amber-700 dark:text-amber-400"
                                : "bg-accent text-primary",
                          )}
                        >
                          {diff === 0
                            ? "Cuadrada"
                            : `${diff > 0 ? "+" : "−"} ${formatCashMoney(Math.abs(diff))}`}
                        </span>
                        <ChevronRight className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {closuresTotalPages > 1 && (
            <div className="flex items-center justify-between border-t border-border px-5 py-3 text-xs text-muted-foreground">
              <span>{`${closures.length} cierres · Página ${safeClosuresPage} de ${closuresTotalPages}`}</span>
              <div className="flex items-center gap-1.5">
                <Button type="button" size="sm" variant="outline" className="h-7 rounded-lg px-2 text-xs" disabled={safeClosuresPage <= 1} onClick={() => setClosuresPage((p) => Math.max(1, p - 1))}>
                  {"Anterior"}
                </Button>
                <Button type="button" size="sm" variant="outline" className="h-7 rounded-lg px-2 text-xs" disabled={safeClosuresPage >= closuresTotalPages} onClick={() => setClosuresPage((p) => Math.min(closuresTotalPages, p + 1))}>
                  {"Siguiente"}
                </Button>
              </div>
            </div>
          )}
        </div>
        )}
      </SectionCard>
      <CashCountDialog
        open={countOpen}
        onOpenChange={changeDialog(setCountOpen)}
        expected={s.expected}
        disabled={disabled}
        sending={sending === "close"}
        failure={failure?.kind === "close" ? failure : null}
        onRetry={retry}
        retryDisabled={!!sending || runtime?.busy}
        onConfirm={(counted, breakdown) => submit("close", { counted, breakdown })}
      />
      <CashClosureDetailDialog
        closure={selectedClosure}
        open={Boolean(selectedClosure)}
        onOpenChange={(open) => !open && setSelectedClosure(null)}
        fetchDetail={fetchCashClosureDetail}
        fallbackMovements={cashMovements}
      />
      <CashMovementDialog
        open={moveOpen}
        onOpenChange={changeDialog(setMoveOpen)}
        disabled={disabled}
        sending={sending === "movement"}
        failure={failure?.kind === "movement" ? failure : null}
        onRetry={retry}
        retryDisabled={!!sending || runtime?.busy}
        onConfirm={(type, amount, description) => submit("movement", { type, amount, description })}
      />
    </div>
  );
}
export { CashRegisterPage };
