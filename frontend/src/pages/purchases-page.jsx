// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { usePosStore } from "../data/pos-context.jsx";
import { balanceOf } from "../lib/accounts.js";
import { businessMonthIso } from "../lib/dates.js";
import { PageHeader } from "../components/pos/page-header.jsx";
import { MiniStat } from "../components/pos/section-card.jsx";
import { Calendar } from "lucide-react";
import { formatMoney } from "../lib/format.js";
import { Receipt } from "lucide-react";
import { Truck } from "lucide-react";
import { Package } from "lucide-react";
import { PurchaseEntryForm } from "../components/pos/purchase-entry-form.jsx";
import { toast as ue } from "sonner";
import { PurchasesHistoryTable } from "../components/pos/purchases-history-table.jsx";
import { BarcodeLabelsDialog } from "../components/pos/barcode-labels-dialog.jsx";
import { cents, decimalUnits } from "../../../src/pos/operation-fields.js";
import { needsRestock } from "../components/pos/inventory-table.jsx";
import { buildRestockIntelligence } from "../data/restock-intelligence.js";

function PurchasesPage() {
  const [params] = useSearchParams();
  const initialSupplierId = params.get("suplidor") ?? "";
  const initialSearch = params.get("buscar") ?? "";
  const [restockOpen, setRestockOpen] = useState(false);
  const [barcodeItems, setBarcodeItems] = useState(null);
  const {
    suppliers,
    formulas,
    products,
    sales = [],
    purchases,
    payables,
    settings,
    registerPurchase,
    voidPurchase,
    saveProduct,
    runtime,
  } = usePosStore();
  const { monthCount, monthTotal } = useMemo(() => {
    const month = businessMonthIso();
    let count = 0;
    let sum = 0n;
    for (let i = 0; i < purchases.length; i++) {
      const p = purchases[i];
      if (p.status === "anulada") continue;
      const pMonth = p.date.length === 10 ? p.date.slice(0, 7) : businessMonthIso(new Date(p.date));
      if (pMonth === month) {
        count++;
        sum += cents(p.total);
      }
    }
    return { monthCount: count, monthTotal: decimalUnits(sum, 2) };
  }, [purchases]);
  const owed = useMemo(() => payables?.reduce((s, p) => s + balanceOf(p), 0) ?? 0, [payables]);
  const restockInsights = useMemo(
    () => (runtime ? buildRestockIntelligence({ products, sales }) : null),
    [runtime, products, sales],
  );
  const restockCount = useMemo(() => {
    if (restockInsights) return restockInsights.counts.total;
    let n = 0;
    for (let i = 0; i < products.length; i++) {
      const p = products[i];
      if (runtime ? needsRestock(p) : p.stock <= p.minStock) n++;
    }
    return n;
  }, [restockInsights, products, runtime]);
  const handleApplySuggestedMin = runtime && saveProduct ? async (product, suggestedMin) => {
    return saveProduct({
      databaseId: product.databaseId ?? runtime.databaseId,
      id: product.id,
      version: product.version,
      code: product.code,
      reference: product.reference ?? "",
      name: product.name,
      brand: product.brand ?? "",
      category: product.category ?? "",
      location: product.location ?? "",
      cost: product.costExact ?? String(product.cost),
      stock: product.stock,
      minStock: suggestedMin,
      notifyMinStock: true,
      taxable: product.taxable,
      prices: product.prices,
      pricesExact: product.pricesExact,
      altCodes: product.altCodes ?? [],
    });
  } : null;
  const productsByCode = useMemo(
    () => new Map(products.map((p) => [String(p.code || "").toLowerCase(), p])),
    [products],
  );
  const toBarcodeEntry = (line) => {
    const matched = productsByCode.get(String(line.code || "").toLowerCase());
    return {
      code: line.code,
      name: line.name,
      reference: line.reference || matched?.reference || "",
      price: line.pricesExact?.p1 ?? line.prices?.p1 ?? matched?.pricesExact?.p1 ?? matched?.prices?.p1 ?? null,
      copies: Math.max(1, Math.round(Number(line.quantity) || 1)),
    };
  };
  return (
    <div className="space-y-6">
      <PageHeader
        title="Subir factura de compra"
        description="Entrada de mercancía: suma existencias y actualiza costos y precios en un paso."
      />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MiniStat
          icon={Calendar}
          tone="primary"
          label="Compras del mes"
          value={formatMoney(monthTotal)}
          hint={`${monthCount} facturas`}
        />
        <MiniStat
          icon={Receipt}
          label="Pendiente a suplidores"
          value={formatMoney(owed)}
          hint="Ver Cuentas x pagar"
        />
        <MiniStat
          icon={Truck}
          label="Suplidores activos"
          value={suppliers.length}
        />
        {restockInsights ? (
          <button
            type="button"
            onClick={() => setRestockOpen(true)}
            className="text-left rounded-2xl transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <MiniStat
              icon={Package}
              tone="warning"
              label="Por reponer"
              value={restockCount}
              hint={
                restockInsights.counts.urgent > 0
                  ? `${restockInsights.counts.urgent} urgentes por rotación · ver sugeridos`
                  : "Bajo mínimo o sugeridos · clic para ver"
              }
            />
          </button>
        ) : (
          <MiniStat
            icon={Package}
            tone="warning"
            label="Por reponer"
            value={restockCount}
            hint="Artículos bajo el mínimo"
          />
        )}
      </div>
      <PurchaseEntryForm
        suppliers={suppliers}
        formulas={formulas}
        products={products}
        rounding={settings.rounding}
        runtime={runtime}
        initialSupplierId={initialSupplierId}
        initialSearch={initialSearch}
        restockInsights={restockInsights}
        restockOpen={restockOpen}
        onRestockOpenChange={setRestockOpen}
        onApplySuggestedMin={handleApplySuggestedMin}
        onPrintLineBarcode={(line) => setBarcodeItems([toBarcodeEntry(line)])}
        onSubmit={async (input) => {
          const result = await registerPurchase(input);
          const purchase = runtime ? result.state.compras.find(row => row.id === result.result.id) : result;
          const labelBatch = (input.lines || []).map(toBarcodeEntry);
          ue.success(`Compra ${runtime ? purchase.numero : purchase.number} subida al inventario`, {
            description: `${input.lines.length} artículos · ${formatMoney(purchase.total)}`,
            action: labelBatch.length > 0 ? {
              label: "Etiquetas",
              onClick: () => setBarcodeItems(labelBatch),
            } : undefined,
          });
        }}
      />
      <PurchasesHistoryTable
        purchases={purchases}
        suppliers={suppliers}
        business={settings.business}
        canVoid={Boolean(runtime?.isOwner && voidPurchase)}
        onPrintBarcodes={(purchase, singleLine) => {
          const sourceLines = singleLine ? [singleLine] : (purchase.lines || []);
          setBarcodeItems(sourceLines.map(toBarcodeEntry));
        }}
        onVoidPurchase={voidPurchase ? async (purchase, reason, retryAction) => {
          if (retryAction) await retryAction();
          else await voidPurchase({
            databaseId: purchase.databaseId,
            purchaseId: purchase.id,
            version: purchase.version,
            reason,
          });
          ue.success(`Compra ${purchase.supplierInvoice || purchase.number} anulada`, {
            description: "Se revirtió el inventario y se liberó el número de factura.",
          });
        } : undefined}
      />
      <BarcodeLabelsDialog
        open={barcodeItems !== null}
        onOpenChange={(open) => !open && setBarcodeItems(null)}
        initialItems={barcodeItems ?? []}
        products={products}
        businessName={settings.business?.name || "Repuestos Félix"}
        title="Etiquetas de compra (códigos de barras)"
      />
    </div>
  );
}
export { PurchasesPage };
