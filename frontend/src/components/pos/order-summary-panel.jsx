// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { Banknote } from "lucide-react";
import { CreditCard } from "lucide-react";
import { ArrowLeftRight, ScrollText } from "lucide-react";
import { formatInvoiceCashMoney, formatInvoiceMoney } from "../../lib/format.js";
import { cn } from "../../lib/utils.js";
import { MoneyDisplay } from "./money-display.jsx";
import { Label } from "../ui/label.jsx";
import { Input } from "../ui/input.jsx";
import { Button } from "../ui/button.jsx";
import { Printer } from "lucide-react";
import { FileClock } from "lucide-react";
import { X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { focusFirstSelector, isTouchMobile } from "../../data/keyboard-shortcuts.js";
var METHODS = [
  {
    value: "efectivo",
    label: "Efectivo",
    keyHint: "E",
    icon: Banknote,
  },
  {
    value: "tarjeta",
    label: "Tarjeta",
    keyHint: "T",
    icon: CreditCard,
  },
  {
    value: "transferencia",
    label: "Transfer.",
    keyHint: "B",
    icon: ArrowLeftRight,
  },
  {
    value: "cheque",
    label: "Cheque",
    keyHint: "H",
    icon: ScrollText,
  },
];
var DISCOUNTS = [0, 5, 10, 15];
var OPERATIONAL_DISCOUNTS = [0, 5, 10, 13];
function OrderSummaryPanel({
  operational = false,
  invoiceSlot = null,
  invoiceNumber,
  customerName,
  comprobante,
  condition,
  totals,
  discountPct,
  onDiscountChange,
  discountMode = "percent",
  onDiscountModeChange,
  discountValue,
  onDiscountValueChange,
  discountError,
  paymentMethod,
  onPaymentMethodChange,
  paymentReference = "",
  onPaymentReferenceChange = null,
  received,
  onReceivedChange,
  onCheckout,
  onSaveQuote,
  onCancel,
  disabledReason,
  onRefreshStaleCart = null,
  itbisRate = 18,
  ncf,
  lastCashChange = null,
  onDismissLastCashChange = null,
}) {
  const empty = totals.items === 0;
  const [paymentOpen, setPaymentOpen] = useState(false);
  const paymentId = useId();
  const summaryRef = useRef(null);
  useEffect(() => { if (empty) setPaymentOpen(false); }, [empty]);
  const isCredit = condition === "credito";
  const isCash = condition === "contado" && paymentMethod === "efectivo";
  const showPaymentSection = condition === "contado" || operational;
  const showReceivedBox = isCash || (operational && isCredit);
  const receivedNum = Number(received) || 0;
  const change = receivedNum - totals.total;
  const hasChangeToReturn = !empty && Math.round(change * 100) > 0;
  const insufficient = isCash && !empty && receivedNum < totals.total;
  const showCashBalance = !operational || insufficient || hasChangeToReturn;
  const creditInitialValid = isCredit && !empty && receivedNum > 0 && Math.round(receivedNum * 100) < Math.round(totals.total * 100);
  const creditRemaining = Math.max(0, Math.round((totals.total - receivedNum) * 100) / 100);
  const quickAmounts = isCredit
    ? [50, 100, 200, 500, 1000, 2000].filter((a) => a < totals.total)
    : [totals.total, 50, 100, 200, 500, 1000, 2000];
  const blocked = empty || insufficient || Boolean(disabledReason);
  const isExactCash =
    isCash &&
    !empty &&
    !blocked &&
    String(received ?? "").trim() !== "" &&
    Math.round(totals.total * 100) > 0 &&
    Math.round(change * 100) === 0;
  return (
    <section ref={summaryRef} data-payment-open={paymentOpen} className="sale-summary flex flex-col overflow-visible rounded-2xl border border-border bg-card">
      {operational && invoiceSlot ? (
        <div className="sale-summary-invoice">{invoiceSlot}</div>
      ) : !operational ? (
        <div className="sale-summary-heading flex items-start justify-between gap-3 border-b border-dashed border-border px-5 py-4">
          <div className="min-w-0">
            <p className="text-xs text-muted-foreground">{"Factura"}</p>
            <p className="text-lg font-semibold tracking-tight">
              {invoiceNumber}
            </p>
          </div>
          <div className="min-w-0 text-right">
            <p className="truncate text-sm font-medium">{customerName}</p>
            <p className="text-xs text-muted-foreground">
              {comprobante}
              {" · "}
              {condition === "contado" ? "Contado" : "Crédito"}
            </p>
            {ncf && (
              <p className="font-mono text-[11px] text-muted-foreground">
                {"NCF "}
                {ncf}
              </p>
            )}
          </div>
        </div>
      ) : null}
      <div className="sale-summary-breakdown space-y-2.5 px-5 py-4 text-sm">
        <div className="flex justify-between">
          <span className="text-muted-foreground">
            {operational && totals.discount > 0 && totals.grossTotal > 0 ? "Subtotal bruto (" : "Subtotal ("}
            {totals.items}
            {" uds.)"}
          </span>
          <span className="font-medium tabular-nums">
            {formatInvoiceMoney(operational && totals.discount > 0 && totals.grossTotal > 0 ? totals.grossTotal : totals.subtotal)}
          </span>
        </div>
        <div className={cn("sale-summary-discounts", operational ? "sale-discount-compact" : "space-y-2")}>
          <div className="sale-discount-presets flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{"Descuento"}</span>
            <div className="flex items-center gap-1">
              {(operational ? OPERATIONAL_DISCOUNTS : DISCOUNTS).map((d) => {
                const active =
                  discountMode === "percent" &&
                  (d === 0
                    ? (discountValue === undefined ? discountPct === 0 : discountValue === "" || Number(discountValue) === 0)
                    : (discountValue === undefined ? discountPct === d : Number(discountValue) === d));
                return (
                  <button
                    type="button"
                    disabled={!onDiscountChange && !onDiscountValueChange}
                    onClick={() => {
                      if (onDiscountModeChange && onDiscountValueChange) {
                        onDiscountModeChange("percent");
                        onDiscountValueChange(d === 0 ? "" : String(d));
                      } else {
                        onDiscountChange?.(d);
                      }
                    }}
                    className={cn(
                      "h-6 rounded-md px-1.5 text-[11px] font-semibold transition-colors",
                      active
                        ? "bg-foreground text-background"
                        : "bg-muted text-muted-foreground hover:text-foreground",
                    )}
                    key={d}
                  >
                    {d}
                    {"%"}
                  </button>
                );
              })}
            </div>
          </div>
          {operational && (onDiscountValueChange || onDiscountChange) && (
            <div className="sale-summary-discount-custom flex items-center gap-1.5">
              {onDiscountModeChange && (
                <div
                  className="sale-discount-mode-toggle flex shrink-0 rounded-lg bg-muted p-0.5"
                >
                  <button
                    type="button"
                    aria-label="Descuento en porcentaje"
                    aria-pressed={discountMode === "percent"}
                    title="Descuento en porcentaje (%)"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (discountMode !== "percent") onDiscountModeChange("percent");
                      window.requestAnimationFrame(() => focusFirstSelector("[data-sale-discount]"));
                    }}
                    className={cn(
                      "h-7 rounded-md px-1.5 text-[11px] font-semibold transition-colors",
                      discountMode === "percent"
                        ? "bg-card text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {"%"}
                  </button>
                  <button
                    type="button"
                    aria-label="Descuento en pesos"
                    aria-pressed={discountMode === "amount"}
                    title="Rebaja fija en pesos ($)"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (discountMode !== "amount") onDiscountModeChange("amount");
                      window.requestAnimationFrame(() => focusFirstSelector("[data-sale-discount]"));
                    }}
                    className={cn(
                      "h-7 rounded-md px-1.5 text-[11px] font-semibold transition-colors",
                      discountMode === "amount"
                        ? "bg-card text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {"$"}
                  </button>
                  <button
                    type="button"
                    aria-label="Dejar total en"
                    aria-pressed={discountMode === "target"}
                    title="Escribe el total acordado (ej. 3000) y el descuento se calcula solo"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (discountMode !== "target") onDiscountModeChange("target");
                      window.requestAnimationFrame(() => focusFirstSelector("[data-sale-discount]", { select: true }));
                    }}
                    className={cn(
                      "h-7 rounded-md px-1.5 text-[11px] font-semibold whitespace-nowrap transition-colors",
                      discountMode === "target"
                        ? "bg-card text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {"Dejar en"}
                  </button>
                </div>
              )}
              <Input
                type="number"
                inputMode="decimal"
                data-sale-discount="true"
                min="0"
                max={discountMode === "percent" ? "100" : undefined}
                step="0.01"
                aria-label="Descuento personalizado"
                aria-invalid={Boolean(discountError)}
                value={
                  discountValue !== undefined
                    ? discountValue
                    : discountPct > 0
                      ? String(discountPct)
                      : ""
                }
                onChange={(e) => {
                  const val = e.target.value;
                  if (onDiscountValueChange) onDiscountValueChange(val);
                  else onDiscountChange?.(val === "" ? 0 : Math.min(100, Math.max(0, Number(val) || 0)));
                }}
                onKeyDown={(e) => {
                  if (!operational) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    e.stopPropagation();
                    if (!isTouchMobile()) {
                      window.requestAnimationFrame(() => {
                        if (!focusFirstSelector("[data-sale-received]", { select: true })) {
                          if (!focusFirstSelector("[data-sale-cheque-ref]", { select: true })) {
                            focusFirstSelector(".sale-checkout-btn");
                          }
                        }
                      });
                    }
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    e.currentTarget.blur();
                    if (!isTouchMobile()) {
                      if (!focusFirstSelector("[data-sale-received]", { select: true })) {
                        focusFirstSelector("[data-sale-search]");
                      }
                    }
                  }
                }}
                placeholder={discountMode === "target" ? "Total $" : discountMode === "amount" ? "$" : "%"}
                className="sale-discount-input h-8 flex-1 rounded-lg bg-card px-2.5 text-right text-xs font-medium tabular-nums"
              />
            </div>
          )}
          {discountError && (
            <p role="alert" className="sale-discount-error text-xs font-medium text-primary">
              {discountError}
            </p>
          )}
        </div>
        {totals.discount > 0 && (
          <div className="flex justify-between text-primary">
            <span>
              {"Descuento aplicado"}
              {totals.discountPercent > 0 ? ` (${totals.discountPercent}%)` : ""}
            </span>
            <span className="font-medium tabular-nums">
              {"− "}
              {formatInvoiceMoney(totals.discount)}
            </span>
          </div>
        )}
        {operational && totals.discount > 0 && totals.grossTotal > 0 && (
          <div className="flex justify-between">
            <span className="text-muted-foreground">{"Base imponible"}</span>
            <span className="font-medium tabular-nums">
              {formatInvoiceMoney(totals.subtotal)}
            </span>
          </div>
        )}
        <div className="flex justify-between">
          <span className="text-muted-foreground">
            {"ITBIS ("}
            {itbisRate}
            {"%)"}
          </span>
          <span className="font-medium tabular-nums">
            {formatInvoiceMoney(totals.itbis)}
          </span>
        </div>
        {operational && Boolean(totals.roundingAdjustment) && (
          <div className="flex justify-between text-xs text-muted-foreground">
            <span>{"Redondeo a peso"}</span>
            <span className="font-medium tabular-nums">
              {totals.roundingAdjustment > 0 ? "+" : "−"} {formatInvoiceMoney(Math.abs(totals.roundingAdjustment))}
            </span>
          </div>
        )}
      </div>
      <div className={cn("sale-summary-total rounded-xl bg-accent", operational ? "sale-summary-total-compact" : "mx-5 px-4 py-3.5")}>
        <p className="text-xs font-medium uppercase tracking-wider text-accent-foreground/80">
          {"Total a pagar"}
        </p>
        <MoneyDisplay
          value={totals.total}
          showSymbol
          showCents={!operational}
          className={operational ? "sale-summary-total-amount text-primary" : "text-[34px] leading-tight text-primary"}
          symbolClassName="text-primary/70"
          centsClassName="text-primary/50"
        />
      </div>
      {operational && empty && lastCashChange && (
        <div
          data-testid="sale-last-change-banner"
          className="sale-last-change-banner mx-5 mt-3 flex items-center justify-between gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-3.5 py-2.5 text-emerald-800 dark:text-emerald-300"
        >
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-wide opacity-80">
              {`Devuelta · ${lastCashChange.invoiceNumber}`}
            </p>
            <p className="truncate text-xs opacity-85 tabular-nums">
              {`Recibido ${formatInvoiceMoney(lastCashChange.received)} · Total ${formatInvoiceMoney(lastCashChange.total)}`}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <span className="text-base font-bold tabular-nums">
              {formatInvoiceCashMoney(lastCashChange.change)}
            </span>
            {onDismissLastCashChange && (
              <button
                type="button"
                aria-label="Ocultar última devuelta"
                onClick={onDismissLastCashChange}
                className="flex h-6 w-6 items-center justify-center rounded-md opacity-70 hover:bg-emerald-500/15 hover:opacity-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      )}
      {operational && <Button className="sale-mobile-only sale-open-payment" disabled={empty}
        aria-expanded={paymentOpen} aria-controls={paymentId}
        onClick={() => {
          setPaymentOpen(value => !value);
          requestAnimationFrame(() => summaryRef.current?.scrollIntoView({ block: 'start' }));
        }}>
        {paymentOpen ? 'Volver a productos' : 'Cobrar'}
      </Button>}
      <div id={paymentId} className="sale-payment-content">
      {showPaymentSection ? (
        <div className="sale-payment-methods space-y-3 px-5 pt-4">
          <div className={cn(
            "sale-payment-tabs grid gap-1.5 rounded-xl bg-muted p-1",
            operational ? "grid-cols-2 sm:grid-cols-4" : "grid-cols-3",
          )}>
            {(operational ? METHODS : METHODS.slice(0, 3)).map((m) => {
              const Icon = m.icon;
              const active = paymentMethod === m.value;
              return (
                <button
                  type="button"
                  onClick={() => onPaymentMethodChange(m.value)}
                  title={operational ? `${m.label} (tecla ${m.keyHint})` : m.label}
                  className={cn(
                    "flex h-9 items-center justify-center gap-1 rounded-lg text-xs font-medium transition-all",
                    active
                      ? "bg-card text-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  key={m.value}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0" />
                  <span>{m.label}</span>
                  {operational && (
                    <kbd aria-hidden="true" className="sale-keyboard-hint rounded bg-muted px-1 font-mono text-[10px] text-muted-foreground">
                      {m.keyHint}
                    </kbd>
                  )}
                </button>
              );
            })}
          </div>
          {showReceivedBox && (
            <div className="sale-cash-box space-y-2">
              <div className={operational ? "sale-received-field" : "space-y-2"}>
                <Label className="sale-received-label text-xs text-muted-foreground">
                  {isCredit ? "Abono inicial (opcional)" : "Monto recibido"}
                </Label>
                <div className="relative">
                  <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">
                    {"$"}
                  </span>
                  <Input
                    aria-label="Monto recibido"
                    data-sale-received={operational ? "true" : undefined}
                    type="number"
                    min="0"
                    step={paymentMethod === "efectivo" ? "1" : "0.01"}
                    inputMode={paymentMethod === "efectivo" ? "numeric" : "decimal"}
                    value={received}
                    onChange={(e) => onReceivedChange(e.target.value)}
                    onKeyDown={(e) => {
                      if (!operational) return;
                      const noMods = !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
                      const lower = e.key.toLowerCase();
                      if (noMods && lower === "c") {
                        e.preventDefault();
                        e.stopPropagation();
                        const dispatchOpen = () => {
                          window.dispatchEvent(new CustomEvent("felix:open-customer-picker"));
                        };
                        const trigger = document.querySelector("[data-sale-customer]");
                        if (trigger instanceof HTMLElement && trigger.offsetParent === null) {
                          const toggle = document.querySelector(".sale-details-toggle");
                          if (toggle instanceof HTMLElement && toggle.getAttribute("aria-expanded") !== "true") {
                            toggle.click();
                            window.requestAnimationFrame(dispatchOpen);
                            return;
                          }
                        }
                        dispatchOpen();
                        return;
                      }
                      if (noMods && lower === "d" && onDiscountModeChange) {
                        e.preventDefault();
                        e.stopPropagation();
                        if (discountMode !== "target") {
                          onDiscountModeChange("target");
                          onDiscountValueChange?.("");
                        }
                        window.requestAnimationFrame(() => focusFirstSelector("[data-sale-discount]", { select: true }));
                        return;
                      }
                      if (noMods && (lower === "e" || lower === "t" || lower === "b" || lower === "h")) {
                        e.preventDefault();
                        if (lower === "e") {
                          onPaymentMethodChange("efectivo");
                        } else if (lower === "t") {
                          onPaymentMethodChange("tarjeta");
                          if (!isCredit) e.currentTarget.blur();
                        } else if (lower === "b") {
                          onPaymentMethodChange("transferencia");
                          if (!isCredit) e.currentTarget.blur();
                        } else if (lower === "h") {
                          onPaymentMethodChange("cheque");
                          if (!isCredit) window.requestAnimationFrame(() => focusFirstSelector("[data-sale-cheque-ref]"));
                        }
                        return;
                      }
                      if (e.key === "Enter" && !blocked) {
                        e.preventDefault();
                        e.stopPropagation();
                        if (!e.repeat) onCheckout?.();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        e.currentTarget.blur();
                        if (!isTouchMobile()) focusFirstSelector("[data-sale-search]");
                      }
                    }}
                    placeholder="0"
                    className="sale-received-input h-11 rounded-xl pl-8 text-base font-semibold tabular-nums"
                  />
                </div>
              </div>
              {!empty && (quickAmounts.length > 0 || (isCredit && receivedNum > 0)) && (
                <div className="sale-quick-amounts flex flex-wrap gap-1.5">
                  {isCredit && receivedNum > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        onReceivedChange("");
                        if (operational && !isTouchMobile()) {
                          window.requestAnimationFrame(() => focusFirstSelector("[data-sale-received]"));
                        }
                      }}
                      className="h-7 rounded-lg border border-border px-2.5 text-xs font-medium text-muted-foreground hover:border-foreground/30 hover:text-foreground"
                    >
                      {"Sin abono"}
                    </button>
                  )}
                  {quickAmounts.map((a, index) => (
                    <button
                      type="button"
                      onClick={() => {
                        onReceivedChange(String(a));
                        if (operational && !isTouchMobile()) {
                          window.requestAnimationFrame(() => focusFirstSelector("[data-sale-received]"));
                        }
                      }}
                      className="h-7 rounded-lg border border-border px-2.5 text-xs font-medium tabular-nums text-muted-foreground hover:border-foreground/30 hover:text-foreground"
                      key={!isCredit && index === 0 ? "exacto" : a}
                    >
                      {!isCredit && index === 0
                        ? "Exacto"
                        : formatInvoiceCashMoney(a)}
                    </button>
                  ))}
                </div>
              )}
              {isCash && showCashBalance && (
                <div
                  className={cn(
                    "sale-cash-change flex items-center justify-between rounded-xl px-3.5 py-2.5 text-sm",
                    insufficient
                      ? "bg-amber-500/10 text-amber-700 dark:text-amber-400"
                      : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
                  )}
                >
                  <span className="font-medium">
                    {insufficient ? "Falta" : "Cambio a devolver"}
                  </span>
                  <span className="sale-cash-change-amount text-base font-semibold tabular-nums">
                    {formatInvoiceCashMoney(Math.abs(empty ? 0 : change))}
                  </span>
                </div>
              )}
              {isCredit && (
                creditInitialValid ? (
                  <div className="sale-cash-change flex items-center justify-between gap-2 rounded-xl bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-700 dark:text-emerald-400">
                    <span className="font-medium">
                      {"Pendiente en CxC (15 días)"}
                    </span>
                    <span className="sale-cash-change-amount text-sm font-semibold tabular-nums">
                      {formatInvoiceMoney(creditRemaining)}
                    </span>
                  </div>
                ) : (
                  <div className="sale-credit-note rounded-xl border border-dashed border-border px-3.5 py-2.5 text-xs text-muted-foreground">
                    {"La factura se registrará en "}
                    <span className="font-medium text-foreground">
                      {"Cuentas x cobrar"}
                    </span>
                    {" con vencimiento a 15 días."}
                  </div>
                )
              )}
            </div>
          )}
          {operational && !isCredit && paymentMethod === "cheque" && (
            <div className="sale-received-field">
              <Label className="sale-received-label text-xs text-muted-foreground">
                {"No. cheque"}
              </Label>
              <Input
                aria-label="Número de cheque (opcional)"
                data-sale-cheque-ref="true"
                value={paymentReference}
                onChange={(e) => onPaymentReferenceChange?.(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !blocked) {
                    e.preventDefault();
                    if (!e.repeat) onCheckout?.();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.currentTarget.blur();
                    if (!isTouchMobile()) focusFirstSelector("[data-sale-search]");
                  }
                }}
                placeholder="Opcional (ej. CH-004521)"
                className="h-9 rounded-xl px-3 text-sm"
              />
            </div>
          )}
        </div>
      ) : (
        <div className="sale-credit-note mx-5 mt-4 rounded-xl border border-dashed border-border px-4 py-3 text-xs text-muted-foreground">
          {"La factura se registrará en "}
          <span className="font-medium text-foreground">
            {"Cuentas x cobrar"}
          </span>
          {" con vencimiento a 15 días."}
        </div>
      )}
      <div className="sale-payment-actions mt-auto space-y-2 p-5">
        {disabledReason && !empty && (
          <div className="space-y-1.5 text-center">
            <p className="text-xs font-medium text-amber-600 dark:text-amber-400">
              {disabledReason}
            </p>
            {onRefreshStaleCart && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onRefreshStaleCart}
                className="h-8 w-full rounded-xl border-amber-500/40 bg-amber-500/10 text-xs font-semibold text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
              >
                {"Actualizar carrito con el catálogo"}
              </Button>
            )}
          </div>
        )}
        <Button
          onClick={onCheckout}
          disabled={blocked}
          data-exact-cash={isExactCash ? "true" : undefined}
          className="sale-checkout-btn h-12 w-full rounded-xl text-[15px] font-semibold shadow-md shadow-primary/20"
        >
          <Printer />
          {operational ? "Registrar venta" : "Guardar e imprimir factura"}
          <kbd aria-hidden="true" className="sale-keyboard-hint ml-1 rounded bg-primary-foreground/20 px-1.5 py-0.5 font-mono text-[10px]">
            {operational ? "Enter" : "F9"}
          </kbd>
        </Button>
        <div className="sale-secondary-actions grid grid-cols-2 gap-2">
          <Button
            variant="outline"
            onClick={onSaveQuote}
            disabled={empty || !onSaveQuote}
            className="h-10 rounded-xl bg-card"
          >
            <FileClock />
            {"Cotización"}
          </Button>
          <Button
            variant="outline"
            onClick={onCancel}
            disabled={empty}
            className="h-10 rounded-xl bg-card hover:border-primary/40 hover:text-primary"
          >
            <X />
            {"Cancelar"}
          </Button>
        </div>
      </div>
      </div>
    </section>
  );
}
export { OrderSummaryPanel };
