import { CreditCard, Printer, ReceiptText, RotateCcw, XCircle } from "lucide-react";
import { formatDate, formatDateTime } from "../../lib/accounts.js";
import { formatBusinessDateTime } from "../../lib/dates.js";
import { formatMoney, formatNumber, formatUnitMoney } from "../../lib/format.js";
import { APP_BRAND } from "../../lib/brand.js";
import { cn } from "../../lib/utils.js";
import { Button } from "../ui/button.jsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog.jsx";

const METHOD_LABELS = {
  efectivo: "Efectivo",
  tarjeta: "Tarjeta",
  transferencia: "Transferencia",
  cheque: "Cheque",
  credito: "Crédito",
};

const REFUND_LABELS = {
  credito: "Nota de crédito (CxC)",
  efectivo: "Efectivo",
  transferencia: "Transferencia",
  tarjeta: "Tarjeta",
  cheque: "Cheque",
};

export function SaleDetailDialog({
  sale,
  business,
  open,
  onOpenChange,
  onPrint,
  onPay,
  onReturn,
  onPrintPayment,
  canReturn = false,
}) {
  if (!sale) return null;

  const isVoided = sale.status === "anulada";
  const isCredit = sale.condition === "credito";
  const returnedCredit = Number(sale.returnedCredit ?? 0) || 0;
  const paid = Number(sale.paid ?? 0) || 0;
  const total = Number(sale.total ?? 0) || 0;
  const pendingBalance = isCredit && !isVoided
    ? Math.max(0, Math.round((total - paid - returnedCredit) * 100) / 100)
    : 0;
  const totalUnits = (sale.lines ?? []).reduce((sum, line) => sum + Number(line.quantity || 0), 0);
  const hasReturnableItems = !isVoided && (sale.lines ?? []).some(
    (line) => (Number(line.quantity || 0) - Number(line.returned || 0)) > 0,
  );
  const paymentMethodLabel = METHOD_LABELS[sale.paymentMethod ?? sale.method] ?? (isCredit ? "Crédito" : "—");
  const sortedPayments = [...(sale.payments ?? [])].sort(
    (a, b) => (a.date > b.date ? -1 : a.date < b.date ? 1 : (b.id ?? 0) - (a.id ?? 0)),
  );
  const returnsList = [...(sale.returns ?? [])].reverse();

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-w-2xl flex-col gap-0 overflow-hidden rounded-2xl p-0"
        style={{ width: "calc(100vw - 1.5rem)", maxHeight: "calc(100dvh - 1.5rem)" }}
      >
        <DialogHeader className="border-b border-border px-5 py-4 text-left sm:px-6">
          <div className="flex flex-wrap items-center justify-between gap-2 pr-8">
            <div className="flex items-center gap-2.5">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent text-primary">
                <ReceiptText className="h-4 w-4" />
              </div>
              <div>
                <DialogTitle className="text-base font-semibold">
                  {`Factura ${sale.ncf || sale.number}`}
                </DialogTitle>
                <DialogDescription className="text-xs">
                  {sale.ncf ? `${sale.number} · ` : ""}
                  {sale.createdAt ? formatBusinessDateTime(sale.createdAt) : formatDate(sale.date)}
                </DialogDescription>
              </div>
            </div>
            <span
              className={cn(
                "rounded-full border px-2.5 py-0.5 text-xs font-medium",
                isVoided
                  ? "border-destructive/40 bg-destructive/10 text-destructive"
                  : isCredit && pendingBalance > 0
                    ? "border-primary/40 bg-accent text-primary"
                    : "border-emerald-600/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
              )}
            >
              {isVoided ? "Anulada" : isCredit ? (pendingBalance > 0 ? "Pendiente" : "Saldada") : "Pagada"}
            </span>
          </div>
        </DialogHeader>

        <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4 sm:px-6">
          <div className="space-y-4 rounded-xl border border-border bg-muted/30 p-4 sm:p-5">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-dashed border-border pb-3.5">
              <div className="space-y-0.5 text-xs">
                <p className="text-sm font-bold uppercase tracking-tight text-foreground">
                  {business?.name || APP_BRAND.name}
                </p>
                {business?.rnc && <p className="text-muted-foreground">{`RNC ${business.rnc}`}</p>}
                {business?.address && <p className="text-muted-foreground">{business.address}</p>}
                {business?.phone && <p className="text-muted-foreground">{`Tel. ${business.phone}`}</p>}
              </div>
              <div className="space-y-0.5 text-xs sm:text-right">
                <p className="font-semibold uppercase tracking-wider text-muted-foreground">
                  {`${sale.comprobante || "B02"} · ${isCredit ? "Crédito" : "Contado"}`}
                </p>
                <p className="font-mono text-sm font-semibold text-foreground">
                  {sale.ncf || sale.number}
                </p>
                <p className="text-muted-foreground">{`Emitida: ${formatDate(sale.date)}`}</p>
                {isCredit && sale.dueDate && (
                  <p className="text-muted-foreground">{`Vence: ${formatDate(sale.dueDate)}`}</p>
                )}
              </div>
            </div>

            <div className="grid gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5 text-xs sm:grid-cols-3">
              <div>
                <p className="text-muted-foreground">{"Cliente"}</p>
                <p className="font-semibold text-foreground">{sale.customerName || "Cliente Contado"}</p>
              </div>
              <div>
                <p className="text-muted-foreground">{"RNC / Cédula"}</p>
                <p className="font-medium text-foreground">{sale.customerRnc || "—"}</p>
              </div>
              <div>
                <p className="text-muted-foreground">{"Forma de pago"}</p>
                <p className="font-medium text-foreground">
                  {paymentMethodLabel}
                  {sale.paymentReference ? ` · ${sale.paymentReference}` : ""}
                </p>
              </div>
            </div>

            {isVoided && (
              <div className="flex items-start gap-2.5 rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive">
                <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="space-y-0.5">
                  <p className="font-semibold">{"Factura anulada"}</p>
                  <p>
                    {`Motivo: ${sale.voidReason || "—"}`}
                    {sale.voidedBy ? ` · por ${sale.voidedBy}` : ""}
                    {sale.voidedAt ? ` · ${formatBusinessDateTime(sale.voidedAt)}` : ""}
                  </p>
                </div>
              </div>
            )}

            <div className="overflow-x-auto rounded-xl border border-border bg-card">
              <table className="w-full min-w-[460px] text-xs">
                <thead>
                  <tr className="border-b border-border bg-muted/50 text-left text-muted-foreground">
                    <th className="px-3 py-2 font-medium">{"Artículo"}</th>
                    <th className="px-2.5 py-2 text-center font-medium">{"Cant."}</th>
                    <th className="px-2.5 py-2 text-right font-medium">{"Precio unit."}</th>
                    <th className="px-2.5 py-2 text-right font-medium">{"ITBIS"}</th>
                    <th className="px-3 py-2 text-right font-medium">{"Subtotal"}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {(sale.lines ?? []).map((line, index) => (
                    <tr key={line.id ?? index}>
                      <td className="px-3 py-2.5">
                        <p className="font-medium text-foreground">{line.name}</p>
                        <p className="font-mono text-[11px] text-muted-foreground">{line.code}</p>
                      </td>
                      <td className="px-2.5 py-2.5 text-center font-medium tabular-nums">
                        <span>{formatNumber(line.quantity)}</span>
                        {(line.returned ?? 0) > 0 && (
                          <p className="text-[11px] text-amber-700 dark:text-amber-400">
                            {`−${formatNumber(line.returned)} dev.`}
                          </p>
                        )}
                      </td>
                      <td className="px-2.5 py-2.5 text-right tabular-nums">
                        {formatUnitMoney(line.priceExact ?? line.price)}
                      </td>
                      <td className="px-2.5 py-2.5 text-right text-muted-foreground tabular-nums">
                        {formatMoney(line.itbis ?? 0)}
                      </td>
                      <td className="px-3 py-2.5 text-right font-semibold tabular-nums text-foreground">
                        {formatMoney(line.subtotal)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex flex-col gap-1.5 rounded-xl border border-border bg-card px-4 py-3 text-xs tabular-nums">
              <div className="flex justify-between text-muted-foreground">
                <span>{"Líneas / unidades"}</span>
                <span>
                  {`${(sale.lines ?? []).length} ${(sale.lines ?? []).length === 1 ? "línea" : "líneas"} · ${formatNumber(totalUnits)} uds.`}
                </span>
              </div>
              {(sale.discount ?? 0) > 0 && (
                <div className="flex justify-between text-primary">
                  <span>
                    {sale.discountPercent > 0 ? `Descuento (${sale.discountPercent}%)` : "Descuento"}
                  </span>
                  <span>{`− ${formatMoney(sale.discount)}`}</span>
                </div>
              )}
              <div className="flex justify-between text-muted-foreground">
                <span>{"Subtotal / Base"}</span>
                <span>{formatMoney(sale.subtotal ?? sale.netBase ?? 0)}</span>
              </div>
              <div className="flex justify-between text-muted-foreground">
                <span>{"ITBIS"}</span>
                <span>{formatMoney(sale.itbis ?? 0)}</span>
              </div>
              <div className="flex justify-between pt-1 text-sm font-bold text-foreground">
                <span>{"TOTAL FACTURA"}</span>
                <span className={cn(isVoided && "line-through text-muted-foreground")}>
                  {formatMoney(total)}
                </span>
              </div>
              {isCredit && !isVoided && (
                <>
                  <div className="flex justify-between text-muted-foreground">
                    <span>{"Abonado"}</span>
                    <span className="text-emerald-700 dark:text-emerald-400">{formatMoney(paid)}</span>
                  </div>
                  {returnedCredit > 0 && (
                    <div className="flex justify-between text-amber-700 dark:text-amber-400">
                      <span>{"Devoluciones a crédito"}</span>
                      <span>{`− ${formatMoney(returnedCredit)}`}</span>
                    </div>
                  )}
                  <div className="flex justify-between font-semibold text-foreground">
                    <span>{"Balance pendiente"}</span>
                    <span className={pendingBalance > 0 ? "text-primary" : "text-emerald-700 dark:text-emerald-400"}>
                      {formatMoney(pendingBalance)}
                    </span>
                  </div>
                </>
              )}
            </div>
          </div>

          {sortedPayments.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-foreground">
                {`Cobros registrados (${sortedPayments.length})`}
              </p>
              <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                {sortedPayments.map((payment, idx) => {
                  const adj = Number(payment.centsAdjustment ?? 0) || 0;
                  const cashAmt = payment.method === "efectivo" && adj !== 0
                    ? Math.round((Number(payment.amount ?? 0) + adj) * 100) / 100
                    : null;
                  return (
                    <div key={payment.id ?? idx} className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-foreground">
                            {METHOD_LABELS[payment.method] ?? payment.method}
                          </span>
                          {payment.note && (
                            <span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground">
                              {payment.note}
                            </span>
                          )}
                          {payment.reference && (
                            <span className="font-mono text-[11px] text-muted-foreground">
                              {payment.method === "cheque" ? `Ch. ${payment.reference}` : payment.reference}
                            </span>
                          )}
                        </div>
                        <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
                          {formatDateTime(payment.date)}
                          {cashAmt !== null ? ` · Efectivo en caja: ${formatMoney(cashAmt)} (aj. ${adj > 0 ? "+" : "−"}${formatMoney(Math.abs(adj))})` : ""}
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-emerald-700 tabular-nums dark:text-emerald-400">
                          {formatMoney(payment.amount)}
                        </span>
                        {onPrintPayment && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 rounded-lg px-2 text-[11px]"
                            onClick={() => onPrintPayment(sale, payment)}
                          >
                            <Printer className="h-3 w-3" />
                            <span>{"Recibo"}</span>
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {returnsList.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-semibold text-foreground">
                {`Devoluciones registradas (${returnsList.length})`}
              </p>
              <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                {returnsList.map((ret) => (
                  <div key={ret.id} className="space-y-1 px-3.5 py-2.5 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-foreground">
                          {REFUND_LABELS[ret.metodoReembolso] ?? ret.metodoReembolso}
                        </span>
                        <span className="text-muted-foreground">{`· ${formatDateTime(ret.creadoEn)}`}</span>
                      </div>
                      <span className="font-semibold text-amber-700 tabular-nums dark:text-amber-400">
                        {`− ${formatMoney(ret.total)}`}
                      </span>
                    </div>
                    {ret.motivo && <p className="text-[11px] text-muted-foreground">{`Motivo: ${ret.motivo}`}</p>}
                    {Array.isArray(ret.items) && ret.items.length > 0 && (
                      <p className="text-[11px] text-muted-foreground">
                        {ret.items.map((it) => `${formatNumber(it.cant)}× ${it.nombre}`).join(" · ")}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-4 sm:px-6">
          <div className="flex flex-wrap gap-2">
            {onPrint && (
              <Button
                type="button"
                variant="outline"
                className="h-10 rounded-xl bg-card"
                onClick={() => onPrint(sale)}
              >
                <Printer className="h-4 w-4" />
                <span>{"Imprimir"}</span>
              </Button>
            )}
            {canReturn && hasReturnableItems && onReturn && (
              <Button
                type="button"
                variant="outline"
                className="h-10 rounded-xl bg-card"
                onClick={() => onReturn(sale)}
              >
                <RotateCcw className="h-4 w-4" />
                <span>{"Devolver artículos"}</span>
              </Button>
            )}
            {isCredit && !isVoided && pendingBalance > 0 && onPay && (
              <Button
                type="button"
                className="h-10 rounded-xl"
                onClick={() => onPay(sale)}
              >
                <CreditCard className="h-4 w-4" />
                <span>{"Cobrar"}</span>
              </Button>
            )}
          </div>
          <Button type="button" variant="outline" className="h-10 rounded-xl" onClick={() => onOpenChange(false)}>
            {"Cerrar"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
