// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { useCallback, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { usePosStore } from "../data/pos-context.jsx";
import { PageHeader } from "../components/pos/page-header.jsx";
import { AccountsView } from "../components/pos/accounts-view.jsx";
import { ReceiptDialog } from "../components/pos/receipt-dialog.jsx";
import { SaleDetailDialog } from "../components/pos/sale-detail-dialog.jsx";
import { SaleReturnDialog } from "../components/pos/sale-return-dialog.jsx";
import { PaymentReceiptDialog } from "../components/pos/account-payments-dialog.jsx";
import { receiptFromStoredSale } from "../data/operational-sales.js";
import { balanceOf } from "../lib/accounts.js";
import { formatMoney } from "../lib/format.js";
import { Button } from "../components/ui/button.jsx";

function ReceivablesPage() {
  const {
    runtime,
    sales,
    receivables,
    customers,
    settings,
    cashSession,
    payReceivable,
    recordReceivablePayment,
    returnSale,
  } = usePosStore();
  const [detailSaleId, setDetailSaleId] = useState(null);
  const [reprintSale, setReprintSale] = useState(null);
  const [returningSaleId, setReturningSaleId] = useState(null);
  const [externalPayDocId, setExternalPayDocId] = useState(null);
  const [paymentReceipt, setPaymentReceipt] = useState(null);
  const [params] = useSearchParams();
  const initial = params.get("cliente") ?? undefined;
  const initialBucket = params.get("filtro") === "vencidas" ? "overdue" : "all";
  const isOperational = Boolean(runtime);
  const canReturn = Boolean(runtime?.isOwner && returnSale);

  const detailSale = useMemo(
    () => (detailSaleId != null ? (sales.find((s) => s.id === detailSaleId) ?? null) : null),
    [sales, detailSaleId],
  );
  const returningSale = useMemo(
    () => (returningSaleId != null ? (sales.find((s) => s.id === returningSaleId) ?? null) : null),
    [sales, returningSaleId],
  );

  const openingSummary = useMemo(() => {
    if (!isOperational) return { count: 0, total: 0 };
    const invoiceDebtByCustomer = new Map();
    for (const r of receivables) {
      invoiceDebtByCustomer.set(
        r.partyId,
        Math.round(((invoiceDebtByCustomer.get(r.partyId) ?? 0) + balanceOf(r)) * 100) / 100,
      );
    }
    let count = 0;
    let total = 0;
    for (const c of customers) {
      if (c.isCashCustomer) continue;
      const diff = Math.round(((c.balance ?? 0) - (invoiceDebtByCustomer.get(c.id) ?? 0)) * 100) / 100;
      if (diff > 0.005) {
        count += 1;
        total = Math.round((total + diff) * 100) / 100;
      }
    }
    return { count, total };
  }, [isOperational, receivables, customers]);

  const parties = useMemo(
    () => customers.filter((c) => (isOperational ? !c.isCashCustomer : c.id !== "c-000")),
    [customers, isOperational],
  );

  const clearExternalPay = useCallback(() => setExternalPayDocId(null), []);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Cuentas x cobrar"
        description={
          runtime
            ? "Facturas a crédito de tus clientes. Marca varias para cobrarlas juntas, haz clic en cualquier factura para ver su desglose completo o registra una devolución."
            : "Facturas a crédito de tus clientes. Los cobros en efectivo entran solos a la caja."
        }
      />
      {openingSummary.total > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border bg-card px-5 py-3.5 text-sm">
          <div>
            <p className="font-medium text-foreground">
              {"Saldos históricos de apertura: "}
              <span className="font-semibold tabular-nums">{formatMoney(openingSummary.total)}</span>
              {` (${openingSummary.count} ${openingSummary.count === 1 ? "cliente" : "clientes"})`}
            </p>
            <p className="text-xs text-muted-foreground">
              {"Deudas previas importadas sin factura en este POS; suman en el límite de crédito y se consultan en Clientes."}
            </p>
          </div>
          <Button asChild variant="outline" size="sm" className="rounded-xl">
            <Link to="/clientes">{"Ver en Clientes"}</Link>
          </Button>
        </div>
      )}
      <AccountsView
        docs={receivables}
        parties={parties}
        partyLabel="Cliente"
        verb="Cobrar"
        initialPartyId={initial}
        initialBucket={initialBucket}
        operational={Boolean(runtime)}
        cashOpen={Boolean(cashSession?.open)}
        canReturn={canReturn}
        business={settings.business}
        printFormat={settings.printer ?? "Térmica 80 mm"}
        ticketFooter={settings.ticketFooter}
        externalPayDocId={externalPayDocId}
        onExternalPayHandled={clearExternalPay}
        onViewDocument={(doc) => {
          const found = sales.find((s) => s.id === doc.id);
          if (found) setDetailSaleId(found.id);
        }}
        onReturnDocument={canReturn ? (doc) => {
          const found = sales.find((s) => s.id === doc.id);
          if (found) setReturningSaleId(found.id);
        } : undefined}
        onPay={async (doc, amount, method, note, extras = {}) => {
          if (runtime) {
            await recordReceivablePayment({
              databaseId: doc.databaseId,
              saleId: doc.id,
              version: doc.version,
              amount,
              method,
              cashSessionId: method === "efectivo" ? cashSession?.id : undefined,
              centsAdjustment: extras.centsAdjustment ?? 0,
              reference: extras.reference ?? "",
              note: note ?? "",
            });
          } else {
            await payReceivable(doc.id, amount, method, note);
          }
        }}
        onPayBatch={runtime ? async ({ allocations, method, centsAdjustment, reference, note, batchId }) => {
          await recordReceivablePayment({
            databaseId: allocations[0].doc.databaseId,
            documents: allocations.map((entry) => ({
              saleId: entry.doc.id,
              version: entry.doc.version,
              amount: entry.amount,
            })),
            method,
            cashSessionId: method === "efectivo" ? cashSession?.id : undefined,
            centsAdjustment: centsAdjustment ?? 0,
            batchId: batchId ?? "",
            reference: reference ?? "",
            note: note ?? "",
          });
        } : undefined}
        key={`${initial ?? "all"}:${initialBucket}`}
      />
      <SaleDetailDialog
        sale={detailSale}
        business={settings.business}
        open={Boolean(detailSale)}
        onOpenChange={(open) => { if (!open) setDetailSaleId(null); }}
        canReturn={canReturn}
        onPrint={(sale) => {
          setDetailSaleId(null);
          setReprintSale(sale);
        }}
        onReturn={canReturn ? (sale) => {
          setDetailSaleId(null);
          setReturningSaleId(sale.id);
        } : undefined}
        onPay={(sale) => {
          setDetailSaleId(null);
          setExternalPayDocId(sale.id);
        }}
        onPrintPayment={(sale, payment) => {
          const totalNet = Math.max(0, Math.round((sale.total - (sale.returnedCredit ?? 0)) * 100) / 100);
          const chronological = [...(sale.payments ?? [])].sort(
            (a, b) => (a.date > b.date ? 1 : a.date < b.date ? -1 : (a.id ?? 0) - (b.id ?? 0)),
          );
          let paidBefore = 0;
          for (const p of chronological) {
            if (p.id === payment.id) break;
            paidBefore = Math.round((paidBefore + Number(p.amount ?? 0)) * 100) / 100;
          }
          const previousBalance = Math.max(0, Math.round((totalNet - paidBefore) * 100) / 100);
          const remainingAfter = Math.max(0, Math.round((previousBalance - Number(payment.amount ?? 0)) * 100) / 100);
          setDetailSaleId(null);
          setPaymentReceipt({
            verb: "Cobrar",
            partyLabel: "Cliente",
            partyName: sale.customerName,
            document: sale.ncf || sale.number,
            paymentId: payment.id ?? null,
            date: payment.date,
            method: payment.method,
            reference: payment.reference || "",
            note: payment.note || "",
            amount: payment.amount,
            centsAdjustment: payment.centsAdjustment ?? 0,
            docAmount: sale.total,
            previousBalance,
            remainingAfter,
            isReprint: true,
          });
        }}
      />
      <SaleReturnDialog
        sale={returningSale}
        open={Boolean(returningSale)}
        onOpenChange={(open) => { if (!open) setReturningSaleId(null); }}
        cashSession={cashSession}
        onConfirm={async ({ sale, reason, refundMethod, cashSessionId, items }) => {
          await returnSale({
            databaseId: sale.databaseId,
            saleId: sale.id,
            version: sale.version,
            reason,
            refundMethod,
            cashSessionId,
            items,
          });
        }}
      />
      <ReceiptDialog
        sale={receiptFromStoredSale(reprintSale)}
        open={Boolean(reprintSale)}
        onOpenChange={(open) => { if (!open) setReprintSale(null); }}
        onNewSale={() => setReprintSale(null)}
        business={settings.business}
        printFormat={settings.printer ?? "Térmica 80 mm"}
        footer={settings.ticketFooter}
        isReprint
      />
      <PaymentReceiptDialog
        receipt={paymentReceipt}
        business={settings.business}
        printFormat={settings.printer ?? "Térmica 80 mm"}
        footer={settings.ticketFooter}
        open={Boolean(paymentReceipt)}
        onOpenChange={(open) => { if (!open) setPaymentReceipt(null); }}
      />
    </div>
  );
}
export { ReceivablesPage };
