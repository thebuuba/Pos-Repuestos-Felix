import { useEffect, useState } from "react";
import { APP_BRAND } from "../../lib/brand.js";
import { Link } from "react-router-dom";
import { History, Printer, ReceiptText, ShoppingCart } from "lucide-react";
import { toast as ue } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.jsx";
import { Button } from "../ui/button.jsx";
import { balanceOf, formatDate, formatDateTime } from "../../lib/accounts.js";
import { formatMoney } from "../../lib/format.js";
import { getActiveWebPrinterLabel, isWebDirectPrintActive, printPaymentReceipt } from "../../data/cash-drawer.js";
import { subscribeWebPrinter } from "../../data/web-printer.js";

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
}) {
  const isReceivable = receipt?.verb === "Cobrar";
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
  const [directPrint, setDirectPrint] = useState(() => isWebDirectPrintActive(printFormat));
  const [webPrinterLabel, setWebPrinterLabel] = useState(() => getActiveWebPrinterLabel());
  useEffect(() => {
    const sync = () => {
      setDirectPrint(isWebDirectPrintActive(printFormat));
      setWebPrinterLabel(getActiveWebPrinterLabel());
    };
    sync();
    return subscribeWebPrinter(sync);
  }, [printFormat, open]);
  const handlePrint = async (forceBrowser = false) => {
    if (printing || !receipt) return;
    setPrinting(true);
    try {
      const res = await printPaymentReceipt({
        receipt,
        business,
        footer,
        printFormat,
        forceBrowser,
      });
      if (res.mode === "direct") {
        if (res.ok) {
          ue.success("Recibo enviado a la impresora térmica", {
            description: res.printer || undefined,
          });
        } else {
          ue.error(res.error || "No se pudo imprimir en la impresora térmica.", {
            action: {
              label: "Imprimir navegador",
              onClick: () => {
                printPaymentReceipt({ receipt, business, footer, printFormat, forceBrowser: true });
              },
            },
          });
        }
      }
    } finally {
      setPrinting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-print-format={printFormat}
        className="pos-receipt-dialog max-w-md gap-0 rounded-2xl p-0"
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
                      <span className="shrink-0 font-medium">{formatMoney(item.amount)}</span>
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
                  <span>{formatMoney(receipt.docAmount)}</span>
                </div>
              )}
              <div className="flex justify-between">
                <span>{"Balance anterior"}</span>
                <span>{formatMoney(receipt.previousBalance)}</span>
              </div>
              <div className="flex justify-between pt-1 text-sm font-bold">
                <span>{isBatch ? "TOTAL APLICADO" : "MONTO ABONADO"}</span>
                <span>{formatMoney(receipt.amount)}</span>
              </div>
              {cashPaidAmount !== null && (
                <>
                  <div className="flex justify-between text-[11px] text-muted-foreground">
                    <span>{"Ajuste de centavos"}</span>
                    <span>{`${centsAdj > 0 ? "+" : "−"}${formatMoney(Math.abs(centsAdj))}`}</span>
                  </div>
                  <div className="flex justify-between font-semibold">
                    <span>{isReceivable ? "Efectivo recibido" : "Efectivo pagado"}</span>
                    <span>{formatMoney(cashPaidAmount)}</span>
                  </div>
                </>
              )}
              <div className="flex justify-between pt-1 font-semibold">
                <span>{"Balance pendiente"}</span>
                <span>{formatMoney(receipt.remainingAfter)}</span>
              </div>
            </div>
            <p className="mt-4 text-center text-muted-foreground">{footer}</p>
          </div>
        )}

        <div className="pos-receipt-no-print space-y-2 p-6">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              className="h-11 flex-1 rounded-xl bg-card"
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
                className="h-11 flex-1 rounded-xl bg-card"
                onClick={() => onOpenChange?.(false)}
              >
                <Link to="/ventas">
                  <ShoppingCart />
                  {"Ir a Ventas"}
                </Link>
              </Button>
            )}
            <Button type="button" className="h-11 flex-1 rounded-xl" onClick={() => onOpenChange?.(false)}>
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
