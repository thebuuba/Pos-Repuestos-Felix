import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { APP_BRAND } from "../../lib/brand.js";
import { Link, useNavigate } from "react-router-dom";
import { History, Printer, ReceiptText, Search, ShoppingCart } from "lucide-react";
import { toast as ue } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.jsx";
import { Button } from "../ui/button.jsx";
import { Input } from "../ui/input.jsx";
import { balanceOf, formatDate, formatDateTime } from "../../lib/accounts.js";
import { formatInvoiceMoney, formatMoney } from "../../lib/format.js";
import { businessDay } from "../../lib/sales-analytics.js";
import { isEditableElement } from "../../data/keyboard-shortcuts.js";
import { getActiveWebPrinterLabel, isWebDirectPrintActive, printPaymentReceipt } from "../../data/cash-drawer.js";
import { subscribeWebPrinter } from "../../data/web-printer.js";
import { cn } from "../../lib/utils.js";

const METHOD_LABELS = {
  efectivo: "Efectivo",
  tarjeta: "Tarjeta",
  transferencia: "Transferencia",
  cheque: "Cheque",
};

function methodLabel(method) {
  return METHOD_LABELS[method] ?? method ?? "—";
}

function sortedPaymentsWithBalances(doc) {
  const returnedCredit = Number(doc?.returnedCredit ?? 0) || 0;
  const total = Math.max(0, Math.round((Number(doc?.amount ?? 0) - returnedCredit) * 100) / 100);
  const chronological = [...(doc?.payments ?? [])].sort(
    (a, b) => (a.date > b.date ? 1 : a.date < b.date ? -1 : (a.id ?? 0) - (b.id ?? 0)),
  );
  let paidSoFar = 0;
  return chronological.map((payment, index) => {
    const previousBalance = Math.max(0, Math.round((total - paidSoFar) * 100) / 100);
    paidSoFar = Math.round((paidSoFar + Number(payment.amount ?? 0)) * 100) / 100;
    const remainingAfter = Math.max(0, Math.round((total - paidSoFar) * 100) / 100);
    return {
      ...payment,
      sequence: index + 1,
      previousBalance,
      remainingAfter,
    };
  });
}

export function AccountPaymentsDialog(props) {
  if (!props.open) return null;
  return <AccountPaymentsDialogBody {...props} />;
}

function AccountPaymentsDialogBody({
  doc,
  partyName,
  partyLabel,
  verb,
  open,
  onOpenChange,
  onPrintPayment,
}) {
  const entries = doc ? sortedPaymentsWithBalances(doc).reverse() : [];
  const balance = doc ? balanceOf(doc) : 0;
  const isReceivable = verb === "Cobrar";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sales-history-dialog max-w-xl gap-0 overflow-hidden rounded-2xl p-0">
        <DialogHeader className="px-6 pt-6 pb-4">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent text-primary">
              <History className="h-5 w-5" />
            </span>
            <div className="min-w-0 text-left">
              <DialogTitle className="text-lg">
                {isReceivable ? "Historial de cobros" : "Historial de pagos"}
                {doc ? ` · ${doc.document}` : ""}
              </DialogTitle>
              <DialogDescription className="text-xs">
                {partyLabel}: {partyName}
                {doc?.date ? ` · Emitida ${formatDate(doc.date)}` : ""}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        {doc && (
          <div className="border-y border-border bg-muted/50 px-6 py-3">
            <div className="grid grid-cols-3 gap-2 text-center text-xs">
              <div>
                <p className="text-muted-foreground">{"Monto factura"}</p>
                <p className="mt-0.5 text-sm font-semibold tabular-nums">
                  {formatMoney(doc.amount)}
                </p>
              </div>
              <div>
                <p className="text-muted-foreground">{"Total abonado"}</p>
                <p className="mt-0.5 text-sm font-semibold text-emerald-700 tabular-nums dark:text-emerald-400">
                  {formatMoney(doc.paid)}
                </p>
              </div>
              <div>
                <p className="text-muted-foreground">{"Balance"}</p>
                <p className="mt-0.5 text-sm font-semibold text-primary tabular-nums">
                  {formatMoney(balance)}
                </p>
              </div>
            </div>
          </div>
        )}

        <div className="sales-history-list overflow-y-auto px-6 py-4">
          {entries.length === 0 ? (
            <div className="py-10 text-center">
              <p className="text-sm font-medium text-foreground">
                {"Sin abonos registrados"}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {"Cuando registres un abono parcial o total aparecerá aquí con su recibo imprimible."}
              </p>
            </div>
          ) : (
            <div className="space-y-2.5" data-arrow-list>
              {entries.map((payment) => (
                <div
                  key={payment.id ?? payment.sequence}
                  data-arrow-row
                  className="flex items-center justify-between gap-3 rounded-xl border border-border bg-card p-4"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold text-foreground">
                        {isReceivable ? `Cobro #${payment.sequence}` : `Pago #${payment.sequence}`}
                      </span>
                      <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                        {methodLabel(payment.method)}
                      </span>
                      {payment.batchId && (
                        <span className="rounded-full border border-border px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                          {"Pago múltiple"}
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
                      {formatDateTime(payment.date)}
                      {" · Saldo luego: "}
                      <span className="font-medium text-foreground">
                        {formatMoney(payment.remainingAfter)}
                      </span>
                    </p>
                    {payment.method === "efectivo" && Number(payment.centsAdjustment ?? 0) !== 0 && (
                      <p className="mt-0.5 text-[11px] text-amber-700 tabular-nums dark:text-amber-400">
                        {`Efectivo en caja: ${formatMoney(Math.round((Number(payment.amount ?? 0) + Number(payment.centsAdjustment ?? 0)) * 100) / 100)} · Ajuste centavos ${Number(payment.centsAdjustment) > 0 ? "+" : "−"}${formatMoney(Math.abs(Number(payment.centsAdjustment)))}`}
                      </p>
                    )}
                    {(payment.note || payment.reference) && (
                      <p className="mt-1 truncate text-xs text-muted-foreground">
                        {[
                          payment.reference ? (payment.method === "cheque" ? `Cheque ${payment.reference}` : payment.reference) : "",
                          payment.note,
                        ].filter(Boolean).join(" · ")}
                      </p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-3">
                    <span className="text-sm font-semibold text-emerald-700 tabular-nums dark:text-emerald-400">
                      {formatMoney(payment.amount)}
                    </span>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-row-primary-action
                      className="h-9 rounded-xl px-3 text-xs"
                      aria-label={`Imprimir abono #${payment.sequence}`}
                      onClick={() => onPrintPayment?.(payment)}
                    >
                      <Printer className="h-3.5 w-3.5" />
                      <span>{"Recibo"}</span>
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function normalizeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

export function buildRecentPaymentReceipts(docs, partyName, partyLabel, verb) {
  if (!Array.isArray(docs) || docs.length === 0) return [];
  const batchGroups = new Map();
  const singles = [];

  for (const doc of docs) {
    const payments = doc?.payments;
    if (!Array.isArray(payments) || payments.length === 0) continue;
    const withBalances = sortedPaymentsWithBalances(doc);
    const resolvedParty = typeof partyName === "function" ? partyName(doc.partyId) : (doc.partyName || "—");
    for (const payment of withBalances) {
      if (payment.batchId) {
        let group = batchGroups.get(payment.batchId);
        if (!group) {
          group = {
            batchId: payment.batchId,
            date: payment.date,
            method: payment.method,
            reference: payment.reference || "",
            note: payment.note || "",
            paymentId: payment.id ?? null,
            partyNames: new Set(),
            centsAdjustment: 0,
            items: [],
          };
          batchGroups.set(payment.batchId, group);
        }
        if (payment.date > group.date) group.date = payment.date;
        if (payment.id != null && (group.paymentId == null || payment.id < group.paymentId)) {
          group.paymentId = payment.id;
        }
        if (!group.reference && payment.reference) group.reference = payment.reference;
        if (!group.note && payment.note) group.note = payment.note;
        group.centsAdjustment = Math.round((group.centsAdjustment + (Number(payment.centsAdjustment) || 0)) * 100) / 100;
        group.partyNames.add(resolvedParty);
        group.items.push({
          id: doc.id,
          document: doc.document,
          docAmount: doc.amount,
          amount: Number(payment.amount) || 0,
          previousBalance: payment.previousBalance,
          remainingAfter: payment.remainingAfter,
        });
      } else {
        singles.push({
          key: `single-${doc.id}-${payment.id ?? payment.sequence}`,
          verb,
          partyLabel,
          partyName: resolvedParty,
          document: doc.document,
          paymentId: payment.id ?? null,
          date: payment.date,
          method: payment.method,
          reference: payment.reference || "",
          note: payment.note || "",
          amount: Number(payment.amount) || 0,
          centsAdjustment: Number(payment.centsAdjustment) || 0,
          docAmount: doc.amount,
          previousBalance: payment.previousBalance,
          remainingAfter: payment.remainingAfter,
        });
      }
    }
  }

  const out = [...singles];
  const pluralLabel = partyLabel.toLowerCase() === "suplidor" ? "suplidores" : `${partyLabel.toLowerCase()}s`;
  for (const group of batchGroups.values()) {
    const distinctParties = [...group.partyNames];
    const resolvedParty = distinctParties.length === 1
      ? distinctParties[0]
      : `${distinctParties.length} ${pluralLabel}`;
    const totalAmount = Math.round(group.items.reduce((s, item) => s + item.amount, 0) * 100) / 100;
    const totalPrev = Math.round(group.items.reduce((s, item) => s + item.previousBalance, 0) * 100) / 100;
    const totalRem = Math.round(group.items.reduce((s, item) => s + item.remainingAfter, 0) * 100) / 100;
    const isMulti = group.items.length > 1;
    out.push({
      key: `batch-${group.batchId}`,
      batchId: group.batchId,
      verb,
      partyLabel,
      partyName: resolvedParty,
      document: isMulti ? `${group.items.length} facturas` : group.items[0].document,
      paymentId: group.paymentId,
      date: group.date,
      method: group.method,
      reference: group.reference,
      note: group.note,
      amount: totalAmount,
      centsAdjustment: group.centsAdjustment,
      docAmount: isMulti ? undefined : group.items[0].docAmount,
      previousBalance: totalPrev,
      remainingAfter: totalRem,
      ...(isMulti ? { items: group.items } : {}),
    });
  }

  out.sort((a, b) => {
    if (a.date !== b.date) return a.date > b.date ? -1 : 1;
    return (b.paymentId ?? 0) - (a.paymentId ?? 0);
  });
  return out;
}

export function RecentPaymentReceiptsDialog(props) {
  if (!props.open) return null;
  return <RecentPaymentReceiptsDialogBody {...props} />;
}

function RecentPaymentReceiptsDialogBody({
  open,
  onOpenChange,
  docs,
  partyName,
  partyLabel,
  verb,
  onSelectReceipt,
}) {
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [scope, setScope] = useState("hoy");
  const [highlight, setHighlight] = useState(0);
  const searchRef = useRef(null);
  const isReceivable = verb === "Cobrar";
  const today = businessDay();

  const allReceipts = useMemo(
    () => buildRecentPaymentReceipts(docs, partyName, partyLabel, verb),
    [docs, partyName, partyLabel, verb],
  );

  const filtered = useMemo(() => {
    const tokens = normalizeText(deferredQuery).trim().split(/\s+/).filter(Boolean);
    const out = [];
    for (const r of allReceipts) {
      if (scope !== "todos") {
        const day = businessDay(r.date);
        if (day !== today) continue;
      }
      if (tokens.length > 0) {
        const receiptCode = r.paymentId != null ? `AB-${String(r.paymentId).padStart(6, "0")}` : "";
        const itemDocs = Array.isArray(r.items) ? r.items.map((it) => it.document).join(" ") : "";
        const haystack = normalizeText(
          `${receiptCode} ${r.document} ${itemDocs} ${r.partyName} ${methodLabel(r.method)} ${r.reference} ${r.note}`,
        );
        if (!tokens.every((t) => haystack.includes(t))) continue;
      }
      out.push(r);
      if (out.length >= 60) break;
    }
    return out;
  }, [allReceipts, scope, today, deferredQuery]);

  useEffect(() => {
    if (!open) return;
    setHighlight(0);
    window.requestAnimationFrame(() => searchRef.current?.focus());
  }, [open]);

  useEffect(() => {
    setHighlight((h) => Math.max(0, Math.min(h, Math.max(0, filtered.length - 1))));
  }, [filtered.length]);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setQuery("");
        onOpenChange(next);
      }}
    >
      <DialogContent className="sales-history-dialog max-w-2xl gap-0 overflow-hidden rounded-2xl p-0">
        <DialogHeader className="px-6 pt-6 pb-4">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent text-primary">
              <ReceiptText className="h-5 w-5" />
            </span>
            <div className="min-w-0 text-left">
              <DialogTitle className="text-lg">
                {isReceivable ? "Recibos recientes" : "Comprobantes recientes"}
              </DialogTitle>
              <DialogDescription className="text-xs">
                {"Busca un recibo registrado (↑ ↓ y Enter para reimprimir)."}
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
                    const picked = filtered[highlight] ?? filtered[0];
                    if (picked) onSelectReceipt?.(picked);
                  }
                }}
                aria-label="Buscar recibo para reimprimir"
                placeholder={`Recibo, factura, ${partyLabel.toLowerCase()}, referencia o concepto…`}
                className="h-10 rounded-xl bg-card pl-9"
              />
            </div>
            <div className="flex rounded-full bg-card p-1 shadow-sm ring-1 ring-border">
              {[
                { value: "hoy", label: "Hoy" },
                { value: "todos", label: "Todos" },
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
                  ? (isReceivable ? "No hay recibos de cobro registrados hoy" : "No hay comprobantes de pago registrados hoy")
                  : "No se encontraron recibos"}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {scope === "hoy" && !query.trim()
                  ? "Cambia a «Todos» para buscar recibos de días anteriores."
                  : `Prueba con otro número de factura, ${partyLabel.toLowerCase()}, referencia o concepto.`}
              </p>
              {scope === "hoy" && !query.trim() && allReceipts.length > 0 && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="mt-3 rounded-xl"
                  onClick={() => setScope("todos")}
                >
                  {"Ver todos los recibos"}
                </Button>
              )}
            </div>
          ) : (
            <div className="space-y-2.5">
              {filtered.map((receipt, index) => {
                const isBatch = Array.isArray(receipt.items) && receipt.items.length > 1;
                const receiptCode = receipt.paymentId != null
                  ? `AB-${String(receipt.paymentId).padStart(6, "0")}`
                  : null;
                return (
                  <div
                    key={receipt.key}
                    onMouseEnter={() => setHighlight(index)}
                    className={cn(
                      "flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card p-4 transition-colors hover:bg-muted/50",
                      highlight === index ? "border-primary/50 bg-accent/60" : "border-border",
                    )}
                  >
                    <button
                      type="button"
                      className="min-w-0 flex-1 text-left"
                      onClick={() => onSelectReceipt?.(receipt)}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-foreground">
                          {receiptCode ? `${receiptCode} · ${receipt.document}` : receipt.document}
                        </span>
                        <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                          {methodLabel(receipt.method)}
                        </span>
                        {isBatch && (
                          <span className="rounded-full border border-border px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                            {"Pago múltiple"}
                          </span>
                        )}
                      </div>
                      <p className="mt-1 truncate text-sm text-foreground">
                        {receipt.partyName}
                      </p>
                      <p className="text-xs text-muted-foreground tabular-nums">
                        {formatDateTime(receipt.date)}
                        {" · Saldo luego: "}
                        <span className="font-medium text-foreground">
                          {formatMoney(receipt.remainingAfter)}
                        </span>
                        {receipt.reference
                          ? ` · ${receipt.method === "cheque" ? `Cheque ${receipt.reference}` : receipt.reference}`
                          : ""}
                        {receipt.note ? ` · ${receipt.note}` : ""}
                      </p>
                    </button>
                    <div className="flex shrink-0 items-center gap-2.5">
                      <span className="text-sm font-semibold text-emerald-700 tabular-nums dark:text-emerald-400">
                        {formatMoney(receipt.amount)}
                      </span>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-9 rounded-xl px-3 text-xs"
                        aria-label={`Reimprimir ${receiptCode || receipt.document}`}
                        onClick={() => onSelectReceipt?.(receipt)}
                      >
                        <Printer className="h-3.5 w-3.5" />
                        <span>{"Reimprimir"}</span>
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function PaymentReceiptDialog(props) {
  if (!props.open) return null;
  return <PaymentReceiptDialogBody {...props} />;
}

function PaymentReceiptDialogBody({
  receipt,
  business,
  printFormat = "Térmica 80 mm",
  footer = "¡Gracias por su pago!",
  open,
  onOpenChange,
  onPrinted = null,
}) {
  const navigate = useNavigate();
  const isReceivable = receipt?.verb === "Cobrar";
  const isReprintReceipt = Boolean(receipt?.isReprint);
  const isBatch = Array.isArray(receipt?.items) && receipt.items.length > 1;
  const receiptTitle = isReceivable
    ? (isBatch ? "Recibo de cobro múltiple" : "Recibo de cobro")
    : (isBatch ? "Comprobante de pago múltiple" : "Comprobante de pago");
  const receiptBanner = isReceivable
    ? (isBatch ? "RECIBO DE COBRO MÚLTIPLE" : "RECIBO DE ABONO")
    : (isBatch ? "COMPROBANTE DE PAGO MÚLTIPLE" : "COMPROBANTE DE PAGO");
  const centsAdj = Number(receipt?.centsAdjustment ?? 0) || 0;
  const cashPaidAmount = receipt?.method === "efectivo" && centsAdj !== 0
    ? Math.round(((Number(receipt?.amount) || 0) + centsAdj) * 100) / 100
    : null;
  const [printing, setPrinting] = useState(false);
  const mountedRef = useRef(true);
  const printingRef = useRef(false);
  const printErrorToastIdRef = useRef(null);
  const printBtnRef = useRef(null);
  const salesLinkRef = useRef(null);
  const closeBtnRef = useRef(null);
  const [directPrint, setDirectPrint] = useState(() => isWebDirectPrintActive(printFormat));
  const [webPrinterLabel, setWebPrinterLabel] = useState(() => getActiveWebPrinterLabel());
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (printErrorToastIdRef.current) {
        ue.dismiss(printErrorToastIdRef.current);
        printErrorToastIdRef.current = null;
      }
    };
  }, []);
  useEffect(() => {
    const sync = () => {
      setDirectPrint(isWebDirectPrintActive(printFormat));
      setWebPrinterLabel(getActiveWebPrinterLabel());
    };
    sync();
    return subscribeWebPrinter(sync);
  }, [printFormat, open]);
  const finishAfterPaymentPrint = () => {
    if (!mountedRef.current) return;
    onPrinted?.(receipt);
    onOpenChange?.(false);
    if (isReceivable && !isReprintReceipt) {
      navigate("/ventas");
    }
  };
  const handlePrint = async (forceBrowser = false) => {
    if (printingRef.current || !receipt) return;
    printingRef.current = true;
    setPrinting(true);
    try {
      const res = await printPaymentReceipt({
        receipt,
        business,
        footer,
        printFormat,
        forceBrowser,
      });
      if (!mountedRef.current) return;
      if (res.mode === "direct") {
        if (res.ok) {
          ue.success("Recibo enviado a la impresora térmica", {
            description: res.printer || undefined,
          });
          finishAfterPaymentPrint();
        } else {
          const toastId = `payment-print-err-${Date.now()}`;
          printErrorToastIdRef.current = toastId;
          ue.error(res.error || "No se pudo imprimir en la impresora térmica.", {
            id: toastId,
            action: {
              label: "Imprimir navegador",
              onClick: async () => {
                if (!mountedRef.current || printingRef.current) return;
                printingRef.current = true;
                setPrinting(true);
                try {
                  await printPaymentReceipt({ receipt, business, footer, printFormat, forceBrowser: true });
                  finishAfterPaymentPrint();
                } finally {
                  printingRef.current = false;
                  if (mountedRef.current) setPrinting(false);
                }
              },
            },
          });
        }
      } else {
        finishAfterPaymentPrint();
      }
    } finally {
      printingRef.current = false;
      if (mountedRef.current) setPrinting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-print-format={printFormat}
        className="pos-receipt-dialog max-w-md gap-0 rounded-2xl p-0"
        onOpenAutoFocus={(event) => {
          if (printBtnRef.current) {
            event.preventDefault();
            printBtnRef.current.focus();
          }
        }}
        onKeyDown={(event) => {
          if (event.ctrlKey || event.altKey || event.metaKey) return;
          if (isEditableElement(event.target)) return;
          if (
            event.key === "ArrowLeft" ||
            event.key === "ArrowRight" ||
            event.key === "ArrowUp" ||
            event.key === "ArrowDown"
          ) {
            const isVertical = event.key === "ArrowUp" || event.key === "ArrowDown";
            const inScrollableDoc = isVertical && event.target instanceof Element && Boolean(event.target.closest(".pos-receipt-document"));
            if (inScrollableDoc) return;
            const buttons = [printBtnRef.current, salesLinkRef.current, closeBtnRef.current].filter(
              (el) => el instanceof HTMLElement && !el.disabled,
            );
            if (buttons.length > 0) {
              event.preventDefault();
              event.stopPropagation();
              const currentIdx = buttons.indexOf(document.activeElement);
              if (currentIdx === -1) {
                const target = event.key === "ArrowLeft" || event.key === "ArrowUp"
                  ? buttons[0]
                  : buttons[buttons.length - 1];
                target.focus();
              } else {
                const delta = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
                buttons[(currentIdx + delta + buttons.length) % buttons.length].focus();
              }
            }
            return;
          }
          if (event.repeat) return;
          if (event.key.toLowerCase() === "p") {
            event.preventDefault();
            handlePrint(false);
          }
        }}
      >
        <DialogHeader className="pos-receipt-no-print items-center space-y-2 px-6 pb-4 pt-6 text-center">
          <div className="flex h-12 w-12 items-center justify-center rounded-full bg-accent text-primary">
            <ReceiptText className="h-6 w-6" />
          </div>
          <DialogTitle className="text-lg">{receiptTitle}</DialogTitle>
          <DialogDescription>
            {receipt ? `${receipt.document} · ${receipt.partyName}` : ""}
          </DialogDescription>
        </DialogHeader>

        {receipt && (
          <div className="pos-receipt-document mx-6 max-h-[46vh] overflow-y-auto rounded-xl border border-dashed border-border bg-muted/40 p-4 font-mono text-xs">
            <div className="text-center">
              <p className="text-sm font-bold uppercase">{business?.name || APP_BRAND.name}</p>
              {business?.rnc && <p className="text-muted-foreground">{"RNC "}{business.rnc}</p>}
              {business?.address && <p className="text-muted-foreground">{business.address}</p>}
              {business?.phone && <p className="text-muted-foreground">{"Tel. "}{business.phone}</p>}
              <p className="mt-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                {`— ${receiptBanner} —`}
              </p>
            </div>
            <div className="my-3 border-t border-dashed border-border" />
            <div className="space-y-0.5">
              {receipt.paymentId != null && (
                <div className="flex justify-between">
                  <span>{"Recibo"}</span>
                  <span className="font-semibold">{`AB-${String(receipt.paymentId).padStart(6, "0")}`}</span>
                </div>
              )}
              <div className="flex justify-between">
                <span>{isBatch ? "Facturas" : "Documento"}</span>
                <span className="font-semibold">
                  {isBatch ? `${receipt.items.length} documentos` : receipt.document}
                </span>
              </div>
              <div className="flex justify-between">
                <span>{"Fecha"}</span>
                <span>{formatDateTime(receipt.date)}</span>
              </div>
              <div className="flex justify-between gap-3">
                <span>{receipt.partyLabel}</span>
                <span className="truncate text-right">{receipt.partyName}</span>
              </div>
              <div className="flex justify-between">
                <span>{"Forma de pago"}</span>
                <span>{methodLabel(receipt.method)}</span>
              </div>
              {receipt.reference && (
                <div className="flex justify-between gap-3">
                  <span>{receipt.method === "cheque" ? "No. cheque" : "Referencia"}</span>
                  <span className="truncate text-right font-medium">{receipt.reference}</span>
                </div>
              )}
              {receipt.note && (
                <div className="flex justify-between gap-3">
                  <span>{"Concepto"}</span>
                  <span className="truncate text-right">{receipt.note}</span>
                </div>
              )}
            </div>
            {isBatch && (
              <>
                <div className="my-3 border-t border-dashed border-border" />
                <div className="space-y-1">
                  {receipt.items.map((item, idx) => (
                    <div key={item.id ?? idx} className="flex justify-between gap-2 tabular-nums">
                      <span className="truncate">{item.document}</span>
                      <span className="shrink-0 font-medium">{formatInvoiceMoney(item.amount)}</span>
                    </div>
                  ))}
                </div>
              </>
            )}
            <div className="my-3 border-t border-dashed border-border" />
            <div className="space-y-0.5 tabular-nums">
              {!isBatch && (
                <div className="flex justify-between">
                  <span>{"Total factura"}</span>
                  <span>{formatInvoiceMoney(receipt.docAmount)}</span>
                </div>
              )}
              <div className="flex justify-between">
                <span>{"Balance anterior"}</span>
                <span>{formatInvoiceMoney(receipt.previousBalance)}</span>
              </div>
              <div className="flex justify-between pt-1 text-sm font-bold">
                <span>{isBatch ? "TOTAL APLICADO" : "MONTO ABONADO"}</span>
                <span>{formatInvoiceMoney(receipt.amount)}</span>
              </div>
              {cashPaidAmount !== null && (
                <>
                  <div className="flex justify-between text-[11px] text-muted-foreground">
                    <span>{"Ajuste de centavos"}</span>
                    <span>{`${centsAdj > 0 ? "+" : "−"}${formatInvoiceMoney(Math.abs(centsAdj))}`}</span>
                  </div>
                  <div className="flex justify-between font-semibold">
                    <span>{isReceivable ? "Efectivo recibido" : "Efectivo pagado"}</span>
                    <span>{formatInvoiceMoney(cashPaidAmount)}</span>
                  </div>
                </>
              )}
              <div className="flex justify-between pt-1 font-semibold">
                <span>{"Balance pendiente"}</span>
                <span>{formatInvoiceMoney(receipt.remainingAfter)}</span>
              </div>
            </div>
            <p className="mt-4 text-center text-muted-foreground">{footer}</p>
          </div>
        )}

        <div className="pos-receipt-no-print space-y-2 p-6">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              ref={printBtnRef}
              type="button"
              variant="outline"
              className="pos-receipt-action-btn h-11 flex-1 rounded-xl bg-card"
              disabled={printing}
              title={directPrint && webPrinterLabel ? `Imprimir directo en ${webPrinterLabel}` : undefined}
              onClick={() => handlePrint(false)}
            >
              <Printer />
              {printing ? "Imprimiendo…" : "Imprimir"}
            </Button>
            {isReceivable && (
              <Button
                asChild
                type="button"
                variant="outline"
                className="pos-receipt-action-btn h-11 flex-1 rounded-xl bg-card"
                onClick={() => onOpenChange?.(false)}
              >
                <Link ref={salesLinkRef} to="/ventas">
                  <ShoppingCart />
                  {"Ir a Ventas"}
                </Link>
              </Button>
            )}
            <Button ref={closeBtnRef} type="button" className="pos-receipt-action-btn h-11 flex-1 rounded-xl" onClick={() => onOpenChange?.(false)}>
              {"Cerrar"}
            </Button>
          </div>
          {directPrint && (
            <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
              <span className="truncate">{`Térmica web: ${webPrinterLabel}`}</span>
              <button
                type="button"
                className="shrink-0 font-medium text-foreground underline hover:text-primary"
                onClick={() => handlePrint(true)}
              >
                {"Imprimir navegador / PDF"}
              </button>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
