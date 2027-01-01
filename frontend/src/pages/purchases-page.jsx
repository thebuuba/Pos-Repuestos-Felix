// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { usePosStore } from "../data/pos-context.jsx";
import { APP_BRAND } from "../lib/brand.js";
import { balanceOf } from "../lib/accounts.js";
import { businessMonthIso } from "../lib/dates.js";
import { PageHeader } from "../components/pos/page-header.jsx";
import { MiniStat } from "../components/pos/section-card.jsx";
import { Calendar } from "lucide-react";
import { formatMoney, formatNumber } from "../lib/format.js";
import { Receipt } from "lucide-react";
import { Truck } from "lucide-react";
import { Package } from "lucide-react";
import { PurchaseEntryForm } from "../components/pos/purchase-entry-form.jsx";
import { toast as ue } from "sonner";
import { PurchasesHistoryTable } from "../components/pos/purchases-history-table.jsx";
import { PurchaseReturnDialog } from "../components/pos/purchase-return-dialog.jsx";
import { BarcodeLabelsDialog } from "../components/pos/barcode-labels-dialog.jsx";
import { ProductFormSheet } from "../components/pos/product-form-sheet.jsx";
import { PinUnlockBadge, isInlineStockPinCandidate, usePinAuthorization } from "../components/pos/pin-auth-dialog.jsx";
import { getCachedEditPin } from "../data/pin-session.js";
import { cents, costUnits, decimalUnits, quantityUnits, signedQuantityUnits } from "../../../src/pos/operation-fields.js";
import { needsRestock } from "../components/pos/inventory-table.jsx";
import { buildRestockIntelligence, summarizeRestockCounts } from "../data/restock-intelligence.js";
import { rememberProductListPrice } from "../data/purchase-list-price-cache.js";

function PurchasesPage() {
  const [params] = useSearchParams();
  const initialSupplierId = params.get("suplidor") ?? "";
  const initialSearch = params.get("buscar") ?? "";
  const [restockOpen, setRestockOpen] = useState(false);
  const [barcodeItems, setBarcodeItems] = useState(null);
  const [returningPurchaseId, setReturningPurchaseId] = useState(null);
  const [editSheetOpen, setEditSheetOpen] = useState(false);
  const [editDraft, setEditDraft] = useState(null);
  const [editCallback, setEditCallback] = useState(null);
  const {
    suppliers,
    formulas,
    products,
    categories,
    sales = [],
    purchases,
    payables,
    heldPurchases = [],
    settings,
    cashSession,
    registerPurchase,
    voidPurchase,
    returnPurchase,
    saveHeldPurchase,
    deleteHeldPurchase,
    saveProduct,
    runtime,
  } = usePosStore();
  const isOperational = Boolean(runtime);
  const pinProtected = Boolean(runtime && runtime.isOwner && settings.pinEditActive);
  const { runWithPin, pinDialog } = usePinAuthorization(pinProtected);
  const productsRef = useRef(products);
  productsRef.current = products;
  const openEditProduct = saveProduct && (!runtime || runtime.isOwner) ? (product, onUpdated, initialOverrides = null) => {
    const latestProduct = product?.id != null
      ? (productsRef.current.find((p) => p.id === product.id) ?? product)
      : product;
    const existingCodes = new Set(productsRef.current.map((p) => p.code));
    setEditDraft({
      product: latestProduct ?? null,
      id: latestProduct?.id ?? crypto.randomUUID(),
      ...(latestProduct ? { version: latestProduct.version } : {}),
      databaseId: latestProduct?.databaseId ?? runtime?.databaseId,
      existingCodes,
      categories,
      ...(initialOverrides ? { initialOverrides } : {}),
    });
    setEditCallback(() => onUpdated ?? null);
    setEditSheetOpen(true);
  } : null;
  const quickSaveProduct = saveProduct && (!runtime || runtime.isOwner) ? async (product, changes, options = {}) => {
    const isCreate = !product;
    if (!isCreate && options?.silentPin && pinProtected && !getCachedEditPin()) {
      return null;
    }
    const latest = !isCreate && product?.id != null
      ? (productsRef.current.find((p) => p.id === product.id) ?? product)
      : product;
    const normalizeUnit = (value, fallback, label) => {
      const candidate = value !== undefined && value !== null && String(value).trim() !== ""
        ? String(value).trim()
        : String(fallback ?? "").trim();
      if (!candidate) return "";
      try { return decimalUnits(costUnits(candidate, label), 4); }
      catch { return candidate; }
    };
    const normalizeQty = (value, fallback, label) => {
      const candidate = value !== undefined && value !== null && String(value).trim() !== ""
        ? String(value).trim()
        : String(fallback ?? "0").trim();
      try { return Number(decimalUnits(quantityUnits(candidate, label), 2)); }
      catch { return Number(fallback ?? 0) || 0; }
    };
    const p1 = normalizeUnit(changes.p1, latest?.pricesExact?.p1 ?? latest?.prices?.p1, "el precio 1");
    const p2 = normalizeUnit(changes.p2, latest?.pricesExact?.p2 ?? latest?.prices?.p2 ?? p1, "el precio 2");
    const cost = normalizeUnit(changes.cost, latest?.costExact ?? latest?.cost, "el costo");
    const minStock = normalizeQty(changes.minStock, latest?.minStock ?? 0, "la existencia mínima");
    const reference = changes.reference !== undefined ? String(changes.reference).trim() : (latest?.reference ?? "");
    const code = isCreate ? String(changes.code ?? "").trim() : latest.code;
    const name = changes.name !== undefined && String(changes.name).trim() !== ""
      ? String(changes.name).trim()
      : (isCreate ? "" : latest.name);
    const category = changes.category !== undefined
      ? String(changes.category).trim()
      : (isCreate ? "" : (latest.category ?? ""));
    const fromPurchase = Boolean(changes.fromPurchase);
    const rawDelta = !isCreate && changes.deltaStock !== undefined && changes.deltaStock !== null && String(changes.deltaStock).trim() !== ""
      ? String(changes.deltaStock).trim()
      : null;
    const deltaStockUnits = rawDelta !== null ? (() => {
      try { return signedQuantityUnits(rawDelta, "el cambio de existencia"); }
      catch { return null; }
    })() : null;
    const hasNonZeroDelta = deltaStockUnits !== null ? deltaStockUnits !== 0n : (rawDelta !== null && Number(rawDelta) !== 0);
    const usePurchaseAdvance = !isCreate && (fromPurchase || hasNonZeroDelta);
    const deltaStockStr = usePurchaseAdvance
      ? (deltaStockUnits !== null ? decimalUnits(deltaStockUnits, 2) : (rawDelta ?? "0.00"))
      : null;
    const initialStock = isCreate
      ? normalizeQty(changes.initialStock, 0, "la existencia inicial")
      : 0;
    const payload = {
      databaseId: latest?.databaseId ?? runtime?.databaseId,
      id: isCreate ? crypto.randomUUID() : latest.id,
      ...(isCreate || latest.version === undefined ? {} : { version: latest.version }),
      code,
      reference,
      name,
      brand: isCreate ? String(changes.brand ?? "").trim() : (latest.brand ?? ""),
      category,
      location: isCreate ? String(changes.location ?? "").trim() : (latest.location ?? ""),
      cost,
      ...(usePurchaseAdvance
        ? {
            deltaStock: deltaStockStr,
            purchaseAdvance: true,
            ...(hasNonZeroDelta ? {
              adjustmentReason: changes.adjustmentReason || (Number(deltaStockStr) > 0 ? "Adelanto compra en curso" : "Reversión adelanto compra en curso"),
            } : {}),
          }
        : {
            stock: isCreate ? initialStock : latest.stock,
            ...(isCreate && fromPurchase ? { purchaseAdvance: true } : {}),
          }),
      minStock,
      notifyMinStock: isCreate ? true : latest.notifyMinStock !== false,
      taxable: isCreate ? true : latest.taxable,
      prices: { p1: Number(p1), p2: Number(p2), p3: Number(p2) },
      pricesExact: { p1, p2, p3: p2 },
      altCodes: isCreate ? [] : (latest.altCodes ?? []),
    };
    const silentPin = Boolean(options?.silentPin);
    const cachedSilentPin = !isCreate && silentPin && pinProtected ? getCachedEditPin() : null;
    if (!isCreate && silentPin && pinProtected && !cachedSilentPin) {
      return null;
    }
    const result = isCreate
      ? await saveProduct(payload)
      : silentPin
        ? await saveProduct(cachedSilentPin ? { ...payload, authPin: cachedSilentPin } : payload)
        : await runWithPin({
            title: "Autorizar cambios en artículo",
            description: `${latest.code} · ${latest.name}`,
            retryKey: payload,
            execute: (authPin) => saveProduct(authPin ? { ...payload, authPin } : payload),
          });
    const targetId = isCreate ? (result?.result?.id ?? result?.id) : latest.id;
    const fresh = result?.state?.productos?.find((row) => row.id === targetId);
    const updatedProduct = fresh
      ? {
          id: fresh.id,
          version: fresh.version,
          code: fresh.codigo,
          reference: fresh.referencia ?? "",
          altCodes: fresh.codigosAlternativos ?? [],
          name: fresh.nombre,
          category: fresh.categoria ?? "",
          stock: fresh.stock,
          minStock: fresh.stockMinimo ?? minStock,
          cost: fresh.costo,
          costExact: fresh.costoExacto ?? String(fresh.costo),
          pricesExact: fresh.preciosExactos,
          prices: { p1: fresh.precio1, p2: fresh.precio2, p3: fresh.precio3 },
        }
      : {
          id: targetId,
          version: isCreate ? 1 : (latest.version ?? 0) + 1,
          code,
          reference,
          altCodes: isCreate ? [] : (latest.altCodes ?? []),
          name,
          category,
          stock: isCreate ? initialStock : (usePurchaseAdvance ? Number(((Number(latest.stock) || 0) + Number(deltaStockStr)).toFixed(2)) : latest.stock),
          minStock,
          cost: Number(cost),
          costExact: cost,
          pricesExact: { p1, p2, p3: p2 },
          prices: { p1: Number(p1), p2: Number(p2), p3: Number(p2) },
        };
    if (changes.listPrice !== undefined && changes.listPrice !== "") {
      rememberProductListPrice(runtime?.databaseId, { productId: updatedProduct.id, code: updatedProduct.code }, changes.listPrice, updatedProduct.costExact);
    }
    return updatedProduct;
  } : null;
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
  const restockCounts = useMemo(
    () => (isOperational ? summarizeRestockCounts({ products, sales }) : null),
    [isOperational, products, sales],
  );
  const restockInsights = useMemo(
    () => (isOperational && (restockOpen || editSheetOpen) ? buildRestockIntelligence({ products, sales }) : null),
    [isOperational, restockOpen, editSheetOpen, products, sales],
  );
  const restockCount = useMemo(() => {
    if (restockCounts) return restockCounts.total;
    let n = 0;
    for (let i = 0; i < products.length; i++) {
      const p = products[i];
      if (isOperational ? needsRestock(p) : p.stock <= p.minStock) n++;
    }
    return n;
  }, [restockCounts, products, isOperational]);
  const handleApplySuggestedMin = runtime && saveProduct ? async (product, suggestedMin) => {
    const payload = {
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
    };
    return runWithPin({
      title: "Autorizar cambio de mínimo",
      description: `${product.code} · ${product.name}`,
      retryKey: payload,
      execute: (authPin) => saveProduct(authPin ? { ...payload, authPin } : payload),
    });
  } : null;
  const toBarcodeEntry = (line) => {
    const key = String(line.code || "").toLowerCase();
    let matched = null;
    if (key) {
      for (let i = 0; i < products.length; i++) {
        if (String(products[i].code || "").toLowerCase() === key) {
          matched = products[i];
          break;
        }
      }
    }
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
        actions={<PinUnlockBadge active={pinProtected} />}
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
        {restockCounts ? (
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
                restockCounts.urgent > 0
                  ? `${restockCounts.urgent} urgentes por rotación · ver sugeridos`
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
        heldPurchases={heldPurchases}
        saveHeldPurchase={saveHeldPurchase}
        deleteHeldPurchase={deleteHeldPurchase}
        initialSupplierId={initialSupplierId}
        initialSearch={initialSearch}
        restockCounts={restockCounts}
        restockInsights={restockInsights}
        restockOpen={restockOpen}
        onRestockOpenChange={setRestockOpen}
        onApplySuggestedMin={handleApplySuggestedMin}
        onPrintLineBarcode={(line) => setBarcodeItems([toBarcodeEntry(line)])}
        onEditProduct={openEditProduct}
        onQuickSaveProduct={quickSaveProduct}
        pinProtected={pinProtected}
        onSubmit={async (input) => {
          const result = await registerPurchase(input);
          const purchase = runtime ? result.state.compras.find(row => row.id === result.result.id) : result;
          const labelBatch = (input.lines || []).map(toBarcodeEntry);
          ue.success(`Compra ${runtime ? purchase.numero : purchase.number} subida al inventario`, {
            description: `${input.lines.length} ${input.lines.length === 1 ? "línea" : "líneas"} · ${formatMoney(purchase.total)}`,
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
        canReturn={Boolean(runtime?.isOwner && returnPurchase)}
        onReturnPurchase={returnPurchase ? (purchase) => setReturningPurchaseId(purchase.id) : undefined}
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
      {barcodeItems !== null && (
        <BarcodeLabelsDialog
          open={true}
          onOpenChange={(open) => !open && setBarcodeItems(null)}
          initialItems={barcodeItems}
          products={products}
          businessName={settings.business?.name || APP_BRAND.name}
          title="Etiquetas de compra (códigos de barras)"
        />
      )}
      {returnPurchase && (
        <PurchaseReturnDialog
          purchase={returningPurchaseId != null ? (purchases.find((p) => p.id === returningPurchaseId) ?? null) : null}
          products={products}
          open={returningPurchaseId != null}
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
      )}
      {saveProduct && editSheetOpen && (
        <ProductFormSheet
          open={true}
          onOpenChange={(open) => {
            setEditSheetOpen(open);
            if (!open) setEditCallback(null);
          }}
          draft={editDraft}
          suppliers={suppliers}
          formulas={formulas}
          operational={Boolean(runtime)}
          rounding={settings.rounding}
          restockInsight={editDraft?.product && restockInsights ? restockInsights.byProductId.get(editDraft.product.id) ?? null : null}
          pinEditActive={pinProtected}
          onSave={async (p, meta = {}) => {
            const isCreate = !(Number.isSafeInteger(p.id) && p.id > 0);
            let result;
            try {
              if (isCreate) {
                result = await saveProduct(p);
              } else {
                const inlineCandidate = isInlineStockPinCandidate(p.stock, pinProtected);
                result = await runWithPin({
                  title: "Autorizar cambios en artículo",
                  description: `${p.code} · ${p.name}`,
                  retryKey: p,
                  tryDirectFirst: inlineCandidate,
                  fallbackDescription: inlineCandidate
                    ? `Vas a guardar existencia: ${formatNumber(Number(p.stock))} uds. en ${p.code}. Si pusiste tu PIN al final del número, cancela y corrígelo.`
                    : undefined,
                  execute: (authPin) => saveProduct(authPin ? { ...p, authPin } : p),
                });
              }
            } catch (err) {
              if (err?.cancelled) return;
              throw err;
            }
            const targetId = isCreate ? (result?.result?.id ?? result?.id) : p.id;
            const fresh = result?.state?.productos?.find((row) => row.id === targetId);
            const updatedProduct = fresh
              ? {
                  id: fresh.id,
                  version: fresh.version,
                  code: fresh.codigo,
                  reference: fresh.referencia ?? "",
                  altCodes: fresh.codigosAlternativos ?? [],
                  name: fresh.nombre,
                  category: fresh.categoria ?? "",
                  minStock: fresh.stockMinimo ?? Number(p.minStock ?? 0),
                  cost: fresh.costo,
                  costExact: fresh.costoExacto ?? String(fresh.costo),
                  pricesExact: fresh.preciosExactos,
                  prices: { p1: fresh.precio1, p2: fresh.precio2, p3: fresh.precio3 },
                  listPrice: meta?.listPrice ?? "",
                }
              : {
                  id: targetId,
                  version: isCreate ? 1 : (p.version ?? 0) + 1,
                  code: p.code,
                  reference: p.reference ?? "",
                  altCodes: p.altCodes ?? [],
                  name: p.name,
                  category: p.category ?? "",
                  minStock: Number(p.minStock ?? 0),
                  cost: Number(p.cost),
                  costExact: String(p.cost),
                  pricesExact: p.pricesExact ?? p.prices,
                  prices: { p1: Number(p.prices.p1), p2: Number(p.prices.p2), p3: Number(p.prices.p3) },
                  listPrice: meta?.listPrice ?? "",
                };
            if (meta?.listPrice) {
              rememberProductListPrice(runtime?.databaseId, { productId: updatedProduct.id, code: updatedProduct.code }, meta.listPrice, updatedProduct.costExact);
            }
            editCallback?.(updatedProduct);
            ue.success(isCreate ? "Artículo guardado en el catálogo" : "Artículo actualizado", {
              description: isCreate
                ? `${updatedProduct.code} · ${updatedProduct.name} (la compra sumará su cantidad al subir la factura).`
                : `${updatedProduct.code} · ${updatedProduct.name}`,
            });
            setEditSheetOpen(false);
            setEditCallback(null);
          }}
        />
      )}
      {pinDialog}
    </div>
  );
}
export { PurchasesPage };
