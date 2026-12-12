// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { useCallback, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { usePosStore } from "../data/pos-context.jsx";
import { PageHeader } from "../components/pos/page-header.jsx";
import { AccountsView } from "../components/pos/accounts-view.jsx";
import { PurchaseInvoiceDialog } from "../components/pos/purchase-invoice-dialog.jsx";
import { PurchaseReturnDialog } from "../components/pos/purchase-return-dialog.jsx";
import { toast as ue } from "sonner";

function PayablesPage() {
  const {
    runtime,
    products,
    purchases,
    payables,
    suppliers,
    settings,
    cashSession,
    payPayable,
    recordPayablePayment,
    voidPurchase,
    returnPurchase,
  } = usePosStore();
  const [selectedPurchaseId, setSelectedPurchaseId] = useState(null);
  const [returningPurchaseId, setReturningPurchaseId] = useState(null);
  const [externalPayDocId, setExternalPayDocId] = useState(null);
  const [params] = useSearchParams();
  const initial = params.get("suplidor") ?? undefined;
  const initialBucket = params.get("filtro") === "vencidas" ? "overdue" : "all";
  const canReturn = Boolean(runtime?.isOwner && returnPurchase);

  const selectedPurchase = useMemo(
    () => (selectedPurchaseId != null ? (purchases.find((p) => p.id === selectedPurchaseId) ?? null) : null),
    [purchases, selectedPurchaseId],
  );
  const returningPurchase = useMemo(
    () => (returningPurchaseId != null ? (purchases.find((p) => p.id === returningPurchaseId) ?? null) : null),
    [purchases, returningPurchaseId],
  );
  const selectedSupplier = selectedPurchase
    ? suppliers.find((s) => s.id === selectedPurchase.supplierId)
    : undefined;

  const clearExternalPay = useCallback(() => setExternalPayDocId(null), []);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Cuentas x pagar"
        description="Facturas de compra a crédito con tus suplidores. Selecciona varias para pagarlas en una sola operación, haz clic en una factura para ver su desglose o registra devoluciones al suplidor."
      />
      <AccountsView
        docs={payables}
        parties={suppliers}
        partyLabel="Suplidor"
        verb="Pagar"
        showPendingDays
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
          const found = purchases.find((p) => p.id === doc.id);
          if (found) setSelectedPurchaseId(found.id);
        }}
        onReturnDocument={canReturn ? (doc) => {
          const found = purchases.find((p) => p.id === doc.id);
          if (found) setReturningPurchaseId(found.id);
        } : undefined}
        onPay={async (doc, amount, method, note, extras = {}) => {
          if (runtime) {
            await recordPayablePayment({
              databaseId: doc.databaseId,
              purchaseId: doc.id,
              version: doc.version,
              amount,
              method,
              cashSessionId: method === "efectivo" ? cashSession?.id : undefined,
              centsAdjustment: extras.centsAdjustment ?? 0,
              reference: extras.reference ?? "",
              note: note ?? "",
            });
          } else {
            await payPayable(doc.id, amount, method, note);
          }
        }}
        onPayBatch={runtime ? async ({ allocations, method, centsAdjustment, reference, note, batchId }) => {
          await recordPayablePayment({
            databaseId: allocations[0].doc.databaseId,
            documents: allocations.map((entry) => ({
              purchaseId: entry.doc.id,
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
      <PurchaseInvoiceDialog
        purchase={selectedPurchase}
        supplier={selectedSupplier}
        business={settings.business}
        open={Boolean(selectedPurchase)}
        onOpenChange={(open) => { if (!open) setSelectedPurchaseId(null); }}
        canVoid={Boolean(runtime?.isOwner)}
        canReturn={canReturn}
        onReturn={canReturn ? (purchase) => {
          setSelectedPurchaseId(null);
          setReturningPurchaseId(purchase.id);
        } : undefined}
        onPay={(purchase) => {
          setSelectedPurchaseId(null);
          setExternalPayDocId(purchase.id);
        }}
        onVoid={async (purchase, reason, retryAction) => {
          if (retryAction) await retryAction();
          else await voidPurchase({
            databaseId: purchase.databaseId,
            purchaseId: purchase.id,
            version: purchase.version,
            reason,
          });
          ue.success(`Compra ${purchase.supplierInvoice || purchase.number} anulada`);
          setSelectedPurchaseId(null);
        }}
      />
      <PurchaseReturnDialog
        purchase={returningPurchase}
        products={products}
        open={Boolean(returningPurchase)}
        onOpenChange={(open) => { if (!open) setReturningPurchaseId(null); }}
        cashSession={cashSession}
        onConfirm={async ({ purchase, reason, refundMethod, cashSessionId, items }) => {
          await returnPurchase({
            databaseId: purchase.databaseId,
            purchaseId: purchase.id,
            version: purchase.version,
            reason,
            refundMethod,
            cashSessionId,
            items,
          });
        }}
      />
    </div>
  );
}
export { PayablesPage };
