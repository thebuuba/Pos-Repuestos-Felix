// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { Dialog } from "../ui/dialog.jsx";
import { DialogContent } from "../ui/dialog.jsx";
import { DialogHeader } from "../ui/dialog.jsx";
import { Ban, CircleCheck, ReceiptText } from "lucide-react";
import { DialogTitle } from "../ui/dialog.jsx";
import { DialogDescription } from "../ui/dialog.jsx";
import { formatInvoiceMoney, formatInvoiceUnitMoney, formatMoney } from "../../lib/format.js";
import { Button } from "../ui/button.jsx";
import { Printer } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { toast as ue } from "sonner";
import { isEditableElement, isTouchMobile } from "../../data/keyboard-shortcuts.js";
import { getActiveWebPrinterLabel, isWebDirectPrintActive, printSaleReceipt } from "../../data/cash-drawer.js";
import { subscribeWebPrinter } from "../../data/web-printer.js";
var dateFmt2 = new Intl.DateTimeFormat("es-DO", {
  timeZone: "America/Santo_Domingo",
  dateStyle: "short",
  timeStyle: "short",
});
function ReceiptDialog(props) {
  if (!props.open) return null;
  return <ReceiptDialogBody {...props} />;
}

function ReceiptDialogBody({
  sale,
  open,
  onOpenChange,
  onNewSale,
  business,
  printFormat = "Térmica 80 mm",
  footer = "¡Gracias por su compra!",
  title = "Venta registrada",
  description = null,
  isQuote = false,
  isReprint = false,
}) {
  const isVoided = Boolean(sale?.voided);
  const isOperational = Boolean(isReprint || isQuote || sale?.dateOnly || sale?.useExactUnitMoney || sale?.localReference);
  const closeAction = onNewSale ?? (() => onOpenChange?.(false));
  const printBtnRef = useRef(null);
  const newSaleBtnRef = useRef(null);
  const mountedRef = useRef(true);
  const printingRef = useRef(false);
  const printErrorToastIdRef = useRef(null);
  const [printing, setPrinting] = useState(false);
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
  const finishAfterSalePrint = () => {
    if (!mountedRef.current) return;
    if (!isQuote && !isReprint) {
      closeAction();
    }
  };
  const handlePrint = async (forceBrowser = false) => {
    if (printingRef.current || !sale) return;
    printingRef.current = true;
    setPrinting(true);
    try {
      const res = await printSaleReceipt({
        sale,
        business,
        footer,
        printFormat,
        isQuote,
        isReprint,
        forceBrowser,
      });
      if (!mountedRef.current) return;
      if (res.mode === "direct") {
        if (res.ok) {
          ue.success("Ticket enviado a la impresora térmica", {
            description: res.printer || undefined,
          });
          finishAfterSalePrint();
        } else {
          const toastId = `sale-print-err-${Date.now()}`;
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
                  await printSaleReceipt({
                    sale,
                    business,
                    footer,
                    printFormat,
                    isQuote,
                    isReprint,
                    forceBrowser: true,
                  });
                  finishAfterSalePrint();
                } finally {
                  printingRef.current = false;
                  if (mountedRef.current) setPrinting(false);
                }
              },
            },
          });
        }
      } else {
        finishAfterSalePrint();
      }
    } finally {
      printingRef.current = false;
      if (mountedRef.current) setPrinting(false);
    }
  };
  const resolvedTitle = title !== "Venta registrada"
    ? title
    : isQuote
      ? "Cotización"
      : isReprint
        ? isVoided
          ? "Factura anulada"
          : "Factura de venta"
        : sale?.localReference
          ? "Venta guardada en este equipo"
          : title;
  const resolvedDescription = description
    ? description
    : isQuote
      ? "Cotización informativa. No descuenta inventario ni registra movimiento en caja."
      : isReprint
        ? isVoided
          ? `Anulada${sale?.voidReason ? ` · ${sale.voidReason}` : ""}. Copia informativa del registro ${sale?.invoiceNumber ?? ""}.`
          : `Factura ${sale?.invoiceNumber ?? "de venta"}.`
        : sale?.localReference
          ? "Pendiente de sincronizar al reconectar."
          : <>La factura {sale?.invoiceNumber} se guardó correctamente.</>;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-print-format={printFormat}
        className="pos-receipt-dialog max-w-md gap-0 rounded-2xl p-0"
        onOpenAutoFocus={(event) => {
          if (!isOperational || isTouchMobile()) return;
          const targetBtn = !isQuote && !isReprint ? newSaleBtnRef.current : printBtnRef.current;
          if (targetBtn) {
            event.preventDefault();
            targetBtn.focus();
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
            const buttons = [printBtnRef.current, newSaleBtnRef.current].filter(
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
          if (!isOperational || event.repeat) return;
          const key = event.key.toLowerCase();
          if (key === "p") {
            event.preventDefault();
            handlePrint(false);
          } else if (key === "n" && !isQuote && !isReprint) {
            event.preventDefault();
            closeAction();
          }
        }}
      >
        <DialogHeader className="pos-receipt-no-print items-center space-y-2 px-6 pb-4 pt-6 text-center">
          <div className={isVoided ? "flex h-12 w-12 items-center justify-center rounded-full bg-accent text-primary" : isReprint ? "flex h-12 w-12 items-center justify-center rounded-full bg-accent text-primary" : "flex h-12 w-12 items-center justify-center rounded-full bg-emerald-500/10"}>
            {isVoided ? <Ban className="h-6 w-6" /> : isReprint ? <ReceiptText className="h-6 w-6" /> : <CircleCheck className="h-6 w-6 text-emerald-600" />}
          </div>
          <DialogTitle className="text-lg">
            {resolvedTitle}
          </DialogTitle>
          <DialogDescription>
            {resolvedDescription}
          </DialogDescription>
        </DialogHeader>
        {sale && !isQuote && !isReprint && isOperational && sale.received !== undefined && (
          <div
            data-testid="receipt-cash-change"
            className="pos-receipt-no-print mx-6 mb-3 flex items-center justify-between gap-3 rounded-xl border border-emerald-500/25 bg-emerald-500/10 px-4 py-2.5 text-emerald-800 dark:text-emerald-300"
          >
            <div className="min-w-0">
              <p className="text-[11px] font-semibold uppercase tracking-wide opacity-80">
                {"Devuelta al cliente"}
              </p>
              <p className="truncate text-xs opacity-85 tabular-nums">
                {`Recibido ${formatInvoiceMoney(sale.received)} · Total ${formatInvoiceMoney(sale.totals.total)}`}
              </p>
            </div>
            <p className="shrink-0 text-xl font-bold tracking-tight tabular-nums">
              {formatInvoiceMoney(Math.max(0, Math.round((sale.received - sale.totals.total) * 100) / 100))}
            </p>
          </div>
        )}
        {sale && (
          <div className="pos-receipt-document mx-6 max-h-[46vh] overflow-y-auto rounded-xl border border-dashed border-border p-4 font-mono text-xs">
            <div className="text-center">
              <p className="text-sm font-bold uppercase">{business.name}</p>
              {business.rnc && <p className="text-muted-foreground">
                {"RNC "}
                {business.rnc}
              </p>}
              <p className="text-muted-foreground">{business.address}</p>
              {business.phone && <p className="text-muted-foreground">
                {"Tel. "}
                {business.phone}
              </p>}
              {isVoided && (
                <p className="mt-2 rounded border border-primary/50 bg-accent px-2 py-0.5 text-[11px] font-bold uppercase text-primary">
                  {"*** FACTURA ANULADA ***"}
                </p>
              )}
            </div>
            <div className="my-3 border-t border-dashed border-border" />
            <div className="space-y-0.5">
              <div className="flex justify-between">
                <span>{"Factura"}</span>
                <span className="font-semibold">{sale.invoiceNumber}</span>
              </div>
              <div className="flex justify-between">
                <span>{"Fecha"}</span>
                <span>{sale.dateOnly ? sale.dateOnly.split("-").reverse().join("/") : sale.date ? dateFmt2.format(sale.date) : "—"}</span>
              </div>
              <div className="flex justify-between gap-3">
                <span>{"Cliente"}</span>
                <span className="truncate text-right">{sale.customerName}</span>
              </div>
              {sale.customerRnc && (
                <div className="flex justify-between">
                  <span>{"RNC"}</span>
                  <span>{sale.customerRnc}</span>
                </div>
              )}
              {sale.mechanic && (
                <div className="flex justify-between gap-3">
                  <span>{"Mecánico"}</span>
                  <span className="truncate text-right">{sale.mechanic}</span>
                </div>
              )}
              {sale.vehicle && (
                <div className="flex justify-between gap-3">
                  <span>{"Vehículo"}</span>
                  <span className="truncate text-right">{sale.vehicle}</span>
                </div>
              )}
              <div className="flex justify-between">
                <span>{"Comprobante"}</span>
                <span>
                  {sale.comprobante}
                  {" · "}
                  {sale.conditionLabel}
                </span>
              </div>
              {sale.ncf && (
                <div className="flex justify-between">
                  <span>{"NCF"}</span>
                  <span className="font-semibold">{sale.ncf}</span>
                </div>
              )}
              {isOperational && !sale.ncf && !isQuote && <p className="text-muted-foreground">Sin emisión de NCF</p>}
            </div>
            <div className="my-3 border-t border-dashed border-border" />
            <div className="space-y-2">
              {sale.lines.map((l) => (
                <div key={l.key}>
                  <p className="truncate">{l.product.name}</p>
                  <div className="flex justify-between text-muted-foreground">
                    <span>
                      {l.quantity}
                      {" x "}
                      {(sale.dateOnly || sale.useExactUnitMoney) ? formatInvoiceUnitMoney(l.unitPrice) : formatMoney(l.unitPrice, false)}
                    </span>
                    <span className="text-foreground">
                      {formatMoney(l.subtotal, false)}
                    </span>
                  </div>
                </div>
              ))}
            </div>
            <div className="my-3 border-t border-dashed border-border" />
            <div className="space-y-0.5">
              {sale.totals.discount > 0 && sale.totals.grossTotal > 0 ? (
                <Fragment>
                  <div className="flex justify-between">
                    <span>{"Subtotal bruto"}</span>
                    <span>{formatInvoiceMoney(sale.totals.grossTotal)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>{"Descuento"}</span>
                    <span>
                      {"− "}
                      {formatInvoiceMoney(sale.totals.discount)}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>{"Base imponible"}</span>
                    <span>{formatInvoiceMoney(sale.totals.subtotal)}</span>
                  </div>
                </Fragment>
              ) : (
                <Fragment>
                  <div className="flex justify-between">
                    <span>{"Subtotal"}</span>
                    <span>{formatInvoiceMoney(sale.totals.subtotal)}</span>
                  </div>
                  {sale.totals.discount > 0 && (
                    <div className="flex justify-between">
                      <span>{"Descuento"}</span>
                      <span>
                        {"− "}
                        {formatInvoiceMoney(sale.totals.discount)}
                      </span>
                    </div>
                  )}
                </Fragment>
              )}
              <div className="flex justify-between">
                <span>
                  {"ITBIS"}{sale.itbisRate !== null && " " + (sale.itbisRate ?? 18) + "%"}
                </span>
                <span>{formatInvoiceMoney(sale.totals.itbis)}</span>
              </div>
              <div className="flex justify-between pt-1 text-sm font-bold">
                <span>{"TOTAL"}</span>
                <span>{formatInvoiceMoney(sale.totals.total)}</span>
              </div>
              {isQuote && sale.paymentLabel && (
                <p className="pt-1 text-center text-muted-foreground">{sale.paymentLabel}</p>
              )}
              {!isQuote && sale.paymentLabel && (
                <div className="flex justify-between pt-1">
                  <span>{"Pago"}</span>
                  <span>{sale.paymentLabel}</span>
                </div>
              )}
              {!isQuote && sale.paymentReference && (
                <div className="flex justify-between gap-3">
                  <span>{sale.paymentLabel === "Cheque" ? "No. cheque" : "Referencia"}</span>
                  <span className="truncate text-right font-semibold">{sale.paymentReference}</span>
                </div>
              )}
              {!isQuote && !isReprint && sale.received !== undefined && (
                <Fragment>
                  <div className="flex justify-between pt-1">
                    <span>{"Recibido"}</span>
                    <span>{formatInvoiceMoney(sale.received)}</span>
                  </div>
                  <div className="flex justify-between font-bold">
                    <span>{isOperational ? "Devuelta" : "Cambio"}</span>
                    <span>
                      {formatInvoiceMoney(Math.max(0, Math.round((sale.received - sale.totals.total) * 100) / 100))}
                    </span>
                  </div>
                </Fragment>
              )}
              {!isQuote && sale.initialPayment && (
                <Fragment>
                  <div className="flex justify-between pt-1">
                    <span>
                      {"Abono inicial"}
                      {sale.initialPayment.methodLabel ? ` (${sale.initialPayment.methodLabel})` : ""}
                    </span>
                    <span>{formatInvoiceMoney(sale.initialPayment.amount)}</span>
                  </div>
                  <div className="flex justify-between font-bold">
                    <span>{"Saldo pendiente"}</span>
                    <span>{formatInvoiceMoney(sale.initialPayment.remaining)}</span>
                  </div>
                </Fragment>
              )}
            </div>
            <p className="mt-4 text-center text-muted-foreground">{footer}</p>
          </div>
        )}
        <div className="pos-receipt-no-print space-y-2 p-6">
          <div className="grid grid-cols-2 gap-2">
            <Button
              ref={printBtnRef}
              variant="outline"
              className="pos-receipt-action-btn h-11 rounded-xl bg-card"
              disabled={printing}
              title={directPrint && webPrinterLabel ? `Imprimir directo en ${webPrinterLabel}` : undefined}
              onClick={() => handlePrint(false)}
            >
              <Printer />
              {printing ? "Imprimiendo…" : isOperational ? "Imprimir" : "Reimprimir"}
              {isOperational && !printing && (
                <kbd aria-hidden="true" className="sale-keyboard-hint ml-1 rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                  {"P"}
                </kbd>
              )}
            </Button>
            <Button ref={newSaleBtnRef} className="pos-receipt-action-btn h-11 rounded-xl" onClick={closeAction}>
              {isQuote || isReprint ? "Cerrar" : "Nueva venta"}
              {isOperational && !isQuote && !isReprint && (
                <kbd aria-hidden="true" className="sale-keyboard-hint ml-1 rounded bg-primary-foreground/20 px-1.5 py-0.5 font-mono text-[10px]">
                  {"N"}
                </kbd>
              )}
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
export { ReceiptDialog };
