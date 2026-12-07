// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { usePosStore } from "../data/pos-context.jsx";
import { PageHeader } from "../components/pos/page-header.jsx";
import { Button } from "../components/ui/button.jsx";
import { Link, useSearchParams } from "react-router-dom";
import { Barcode, PackagePlus, Plus } from "lucide-react";
import { StatCard } from "../components/pos/stat-card.jsx";
import { InventoryTable, needsRestock, stockState } from "../components/pos/inventory-table.jsx";
import { LowStockList } from "../components/pos/low-stock-list.jsx";
import { ProductFormSheet } from "../components/pos/product-form-sheet.jsx";
import { ProductKardexDialog } from "../components/pos/product-kardex-dialog.jsx";
import { QuickStockAdjustDialog } from "../components/pos/quick-stock-adjust-dialog.jsx";
import { BarcodeLabelsDialog } from "../components/pos/barcode-labels-dialog.jsx";
import { PinUnlockBadge, isInlineStockPinCandidate, usePinAuthorization } from "../components/pos/pin-auth-dialog.jsx";
import { toast as ue } from "sonner";
import { ConfirmDialog } from "../components/pos/confirm-dialog.jsx";
import { Fragment, useCallback, useMemo, useRef, useState } from "react";
import { formatMoney, formatNumber } from "../lib/format.js";
import { costUnits, decimalUnits, quantityUnits } from "../../../src/pos/operation-fields.js";
import { buildRestockIntelligence } from "../data/restock-intelligence.js";
import { computeRecentOutOfStock } from "../data/smart-notifications.js";
const wholeMoney = new Intl.NumberFormat("es-DO", { maximumFractionDigits: 0 });
const roundedValue = millionths => decimalUnits((millionths + 5000n) / 10000n, 2);
function InventoryPage() {
  const { products, sales = [], categories, suppliers = [], formulas, settings, saveProduct, deleteProduct, restoreDeleted, fetchProductMovements, runtime } =
    usePosStore();
  const [params] = useSearchParams();
  const isOperational = Boolean(runtime);
  const isOwner = !runtime || runtime.isOwner;
  const pinProtected = Boolean(isOperational && isOwner && settings.pinEditActive);
  const { runWithPin, pinDialog } = usePinAuthorization(pinProtected);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [draft, setDraft] = useState(null);
  const [toDelete, setToDelete] = useState(null);
  const [kardexProduct, setKardexProduct] = useState(null);
  const [adjustProductId, setAdjustProductId] = useState(null);
  const [barcodeItems, setBarcodeItems] = useState(null);
  const restockInsights = useMemo(
    () => (isOperational && sheetOpen && draft?.product ? buildRestockIntelligence({ products, sales }) : null),
    [isOperational, sheetOpen, draft?.product, products, sales],
  );
  const recentOutActive = params.get("existencia") === "out-recientes";
  const recentOut = useMemo(
    () => (recentOutActive ? computeRecentOutOfStock({ products, sales }) : null),
    [recentOutActive, products, sales],
  );
  const adjustProduct = useMemo(
    () => (adjustProductId != null ? products.find((p) => p.id === adjustProductId) ?? null : null),
    [products, adjustProductId],
  );
  const newProductButtonRef = useRef(null);
  const productsRef = useRef(products);
  productsRef.current = products;
  const { totalUnits, stockValue, retailValue, lowStock, lowCount, outCount } = useMemo(() => {
    let stockHundredths = 0n;
    let costMillionths = 0n, retailMillionths = 0n;
    let lowCount = 0, outCount = 0;
    const lowStock = [];
    for (const product of products) {
      const quantity = quantityUnits(product.stock, "las existencias");
      stockHundredths += quantity;
      if (isOwner) {
        costMillionths += quantity * costUnits(product.costExact ?? product.cost, "el costo");
        retailMillionths += quantity * costUnits(product.pricesExact?.p1 ?? product.prices.p1, "el precio");
      }
      const state = stockState(product);
      if (state === "out") outCount++;
      if (state === "low") lowCount++;
      if (needsRestock(product)) lowStock.push(product);
    }
    lowStock.sort((a, b) => a.stock / (a.minStock || 1) - b.stock / (b.minStock || 1));
    return { totalUnits: decimalUnits(stockHundredths, 2), stockValue: roundedValue(costMillionths),
      retailValue: roundedValue(retailMillionths), lowStock, lowCount, outCount };
  }, [products, isOwner]);
  const openProduct = useCallback((product = null) => {
    const existingCodes = new Set(productsRef.current.map((p) => p.code));
    setDraft({
      product,
      id: product?.id ?? crypto.randomUUID(),
      databaseId: product?.databaseId ?? runtime?.databaseId,
      version: product?.version,
      existingCodes,
      categories,
    });
    setSheetOpen(true);
  }, [categories, runtime?.databaseId]);
  const handlePrintBarcode = useCallback((p) => setBarcodeItems([p]), []);
  const handleAdjustStock = useCallback((p) => setAdjustProductId(p.id), []);
  return (
    <div className={runtime ? "space-y-4" : "space-y-6"}>
      <PageHeader
        title="Catálogo de artículos e inventario"
        description={isOwner ? "Existencias, costos, precios y alertas de reposición." : "Existencias, ubicaciones y precios de venta."}
        actions={
          <Fragment>
            <PinUnlockBadge active={pinProtected} />
            <Button
              type="button"
              variant="outline"
              className="h-10 rounded-full bg-card px-4"
              onClick={() => setBarcodeItems([])}
            >
              <Barcode />
              {"Etiquetas"}
            </Button>
            {isOwner && (
              <Fragment>
                <Button
                  asChild={true}
                  variant="outline"
                  className="h-10 rounded-full bg-card px-5"
                >
                  <Link to="/compras">
                    <PackagePlus />
                    {"Entrada de mercancía"}
                  </Link>
                </Button>
                <Button
                  ref={newProductButtonRef}
                  data-shortcut-new="true"
                  className="h-10 rounded-full px-5 shadow-md shadow-primary/20"
                  onClick={() => openProduct()}
                >
                  <Plus />
                  {"Nuevo artículo"}
                </Button>
              </Fragment>
            )}
          </Fragment>
        }
      />
      <div className={isOwner ? "grid gap-3 sm:grid-cols-2 xl:grid-cols-4" : "grid gap-3 sm:grid-cols-3"}>
        {isOwner && (
          <StatCard
            title="Valor del inventario"
            value={stockValue}
            scrollableValue
            compact={Boolean(runtime)}
            footer={`A precio de venta: ${runtime
              ? formatMoney(retailValue)
              : `RD$ ${wholeMoney.format(retailValue)}`}`}
            to="/reportes"
            highlight={true}
          />
        )}
        <StatCard
          title="Artículos activos"
          value={products.length}
          format="number"
          compact={Boolean(runtime)}
          footer={`${formatNumber(totalUnits)} unidades en almacén`}
          to="/inventario"
        />
        <StatCard
          title="Bajo mínimo"
          value={lowCount}
          format="number"
          compact={Boolean(runtime)}
          footer="Requieren reposición pronto"
          to="/inventario?existencia=low"
        />
        <StatCard
          title="Agotados"
          value={outCount}
          format="number"
          compact={Boolean(runtime)}
          footer="Sin existencia disponible para venta"
          to="/inventario?existencia=out"
        />
      </div>
      <div className="inv-workspace-grid">
        <InventoryTable
          products={products}
          categories={categories}
          connected={isOperational}
          showCosts={isOwner}
          recentOut={recentOut}
          onHistory={isOperational ? setKardexProduct : undefined}
          onPrintBarcode={handlePrintBarcode}
          onAdjustStock={isOwner && isOperational ? handleAdjustStock : undefined}
          onEdit={isOwner ? openProduct : undefined}
          onDelete={isOwner ? setToDelete : undefined}
        />
        <LowStockList products={lowStock} />
      </div>
      {sheetOpen && (
        <ProductFormSheet
          open={true}
          onOpenChange={setSheetOpen}
          draft={draft}
          suppliers={suppliers}
          formulas={formulas}
          operational={isOperational}
          rounding={settings.rounding}
          restockInsight={draft?.product && restockInsights ? restockInsights.byProductId.get(draft.product.id) ?? null : null}
          pinEditActive={pinProtected}
          onSave={async (p) => {
            try {
              let saved;
              if (draft?.product) {
                const inlineCandidate = isInlineStockPinCandidate(p.stock, pinProtected);
                saved = await runWithPin({
                  title: "Autorizar cambios en artículo",
                  description: `${p.code} · ${p.name}`,
                  retryKey: p,
                  tryDirectFirst: inlineCandidate,
                  fallbackDescription: inlineCandidate
                    ? `Vas a guardar existencia: ${formatNumber(Number(p.stock))} uds. en ${p.code}. Si pusiste tu PIN al final del número, cancela y corrígelo.`
                    : undefined,
                  execute: (authPin) => saveProduct(authPin ? { ...p, authPin } : p),
                });
              } else {
                saved = await saveProduct(p);
              }
              const resolvedStock = saved?.result?.resolvedStock;
              ue.success(
                draft?.product ? "Artículo actualizado" : "Artículo creado",
                {
                  description: resolvedStock !== undefined
                    ? `${p.code} · Existencia guardada: ${formatNumber(resolvedStock)} uds.`
                    : `${p.code} · ${p.name}`,
                },
              );
              setSheetOpen(false);
            } catch (err) {
              if (err?.cancelled) return;
              throw err;
            }
          }}
        />
      )}
      {Boolean(kardexProduct) && (
        <ProductKardexDialog
          product={kardexProduct}
          onOpenChange={(open) => !open && setKardexProduct(null)}
          fetchMovements={fetchProductMovements}
        />
      )}
      {isOwner && isOperational && Boolean(adjustProduct) && (
        <QuickStockAdjustDialog
          product={adjustProduct}
          open={true}
          onOpenChange={(open) => !open && setAdjustProductId(null)}
          pinEditActive={pinProtected}
          onSave={(payload) => {
            const inlineCandidate = isInlineStockPinCandidate(payload.stock, pinProtected);
            return runWithPin({
              title: "Autorizar ajuste de existencia",
              description: `${payload.code} · ${payload.name}`,
              retryKey: payload,
              tryDirectFirst: inlineCandidate,
              fallbackDescription: inlineCandidate
                ? `Vas a guardar existencia: ${formatNumber(Number(payload.stock))} uds. en ${payload.code}. Si pusiste tu PIN al final del número, cancela y corrígelo.`
                : undefined,
              execute: (authPin) => saveProduct(authPin ? { ...payload, authPin } : payload),
            });
          }}
        />
      )}
      {barcodeItems !== null && (
        <BarcodeLabelsDialog
          open={true}
          onOpenChange={(open) => !open && setBarcodeItems(null)}
          initialItems={barcodeItems}
          products={products}
          businessName={settings.business?.name || "Repuestos Félix"}
        />
      )}
      <ConfirmDialog
        open={Boolean(toDelete)}
        fallbackFocusRef={newProductButtonRef}
        onOpenChange={(o) => !o && setToDelete(null)}
        title="¿Eliminar artículo?"
        description={`Se quitará ${toDelete?.name ?? ""} del catálogo. Las facturas anteriores no se modifican.`}
        onConfirm={async () => {
          if (toDelete) {
            const deletedItem = toDelete;
            let res;
            try {
              res = await runWithPin({
                title: "Autorizar eliminación de artículo",
                description: `${deletedItem.code} · ${deletedItem.name}`,
                retryKey: deletedItem,
                execute: (authPin) => deleteProduct(authPin ? { ...deletedItem, authPin } : deletedItem),
              });
            } catch (err) {
              if (err?.cancelled) return;
              throw err;
            }
            ue("Artículo eliminado", {
              description: `${deletedItem.code} · ${deletedItem.name}`,
              duration: 8000,
              action: runtime && restoreDeleted && res?.result?.version ? {
                label: "Deshacer",
                onClick: () => {
                  restoreDeleted({
                    resource: "productos",
                    id: deletedItem.id,
                    version: res.result.version,
                    databaseId: res.databaseId ?? deletedItem.databaseId,
                  })
                    .then(() => ue.success("Artículo restaurado", { description: `${deletedItem.code} · ${deletedItem.name}` }))
                    .catch((err) => ue.error(err?.message || "No se pudo restaurar el artículo."));
                },
              } : undefined,
            });
          }
        }}
      />
      {pinDialog}
    </div>
  );
}
export { InventoryPage };
