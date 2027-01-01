import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { toast as ue } from 'sonner';
import { usePosStore } from './pos-context.jsx';
import { quoteSale, updateSaleLine, removeSaleLineBatch, normalizeLineBatches, repriceSaleLines, setSaleLinePrice, receiptFromConfirmation, saleRequest } from './operational-sales.js';
import { formatNumber } from '../lib/format.js';
import { maybeAutoOpenDrawerOnCashSale } from './cash-drawer.js';
import { detectPostSaleStockCrossings } from './smart-notifications.js';
import { suppressStockLiveToast } from './notification-state.js';
import { ReceiptDialog } from '../components/pos/receipt-dialog.jsx';
import { usePinAuthorization } from '../components/pos/pin-auth-dialog.jsx';
import { businessTodayIso } from '../lib/dates.js';

const SaleDraftContext = createContext(null);
export const useSaleDraft = () => useContext(SaleDraftContext);

function cleanDiscountForHold(value) {
  const raw = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  return /^\d{1,12}(?:\.\d{1,2})?$/.test(raw) ? raw : '';
}

function sameHoldItems(a, b) {
  if ((a?.length ?? 0) !== (b?.length ?? 0)) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.productId !== y.productId) return false;
    if ((x.priceLevel || 'p1') !== (y.priceLevel || 'p1')) return false;
    if (Math.round(Number(x.quantity) * 100) !== Math.round(Number(y.quantity) * 100)) return false;
  }
  return true;
}

const DRAFT_PREFIX = 'felix-venta-borrador:';
function readSavedDraft(databaseId) {
  if (!databaseId) return null;
  try {
    const raw = JSON.parse(sessionStorage.getItem(DRAFT_PREFIX + databaseId) || 'null');
    return raw && typeof raw === 'object' && Array.isArray(raw.items) && raw.items.length > 0 ? raw : null;
  } catch { return null; }
}
function writeSavedDraft(databaseId, draft) {
  if (!databaseId) return;
  try {
    if (!draft || !draft.items?.length) sessionStorage.removeItem(DRAFT_PREFIX + databaseId);
    else sessionStorage.setItem(DRAFT_PREFIX + databaseId, JSON.stringify(draft));
  } catch { /* Optional session storage. */ }
}
function expandItemsForHold(items) {
  const expanded = [];
  let totalRows = 0;
  for (const item of items) {
    const batches = normalizeLineBatches(item.batches, item.quantity);
    totalRows += batches ? batches.length : 1;
  }
  const canExpand = totalRows <= 1000;
  for (const item of items) {
    const batches = canExpand ? normalizeLineBatches(item.batches, item.quantity) : undefined;
    if (batches) {
      for (const qty of batches) {
        expanded.push({ productId: item.product.id, priceLevel: item.priceLevel, quantity: qty });
      }
    } else {
      expanded.push({ productId: item.product.id, priceLevel: item.priceLevel, quantity: item.quantity });
    }
  }
  return expanded;
}

function restoreDraftState(saved, products, customers, cashCustomer, defaultPriceLevel) {
  if (!saved) return null;
  const byId = new Map(products.map(p => [p.id, p]));
  let items = [];
  for (let i = 0; i < saved.items.length; i++) {
    const entry = saved.items[i];
    const live = byId.get(entry?.productId);
    if (!live) continue;
    try {
      const level = entry.priceLevel || 'p1';
      const batches = normalizeLineBatches(entry.batches, entry.quantity);
      items = updateSaleLine(items, live, level, entry.quantity, false, {
        keepOrder: true,
        append: true,
        ...(batches ? { batches } : {}),
      });
      if (entry.customPrice != null) {
        const key = `${live.id}-${level}`;
        items = setSaleLinePrice(items, key, entry.customPrice, Boolean(entry.updateCatalogPrice));
      }
    } catch { /* Skip lines that no longer fit current stock or rules. */ }
  }
  if (!items.length) return null;
  const customerId = customers.some(c => c.id === saved.customerId) ? saved.customerId : (cashCustomer?.id ?? null);
  return {
    items,
    customerId,
    comprobante: ['B01', 'B02', 'B14'].includes(saved.comprobante) ? saved.comprobante : 'B02',
    condition: saved.condition === 'credito' ? 'credito' : 'contado',
    paymentMethod: ['efectivo', 'tarjeta', 'transferencia', 'cheque'].includes(saved.paymentMethod) ? saved.paymentMethod : 'efectivo',
    paymentReference: typeof saved.paymentReference === 'string' ? saved.paymentReference : '',
    discountMode: ['percent', 'amount', 'target'].includes(saved.discountMode) ? saved.discountMode : 'percent',
    discountValue: typeof saved.discountValue === 'string' ? saved.discountValue : '',
    received: typeof saved.received === 'string' ? saved.received : '',
    priceLevel: ['p1', 'p2'].includes(saved.priceLevel) ? saved.priceLevel : (defaultPriceLevel === 'p2' ? 'p2' : 'p1'),
    activeHoldId: Number.isSafeInteger(saved.activeHoldId) && saved.activeHoldId > 0 ? saved.activeHoldId : null,
    activeHoldVersion: Number.isSafeInteger(saved.activeHoldVersion) && saved.activeHoldVersion > 0 ? saved.activeHoldVersion : null,
    activeHoldLabel: typeof saved.activeHoldLabel === 'string' ? saved.activeHoldLabel : '',
  };
}

// The draft and its exact retry stay together above route boundaries. A session
// loss unmounts this provider. A database change resets only the sale, preserving
// other modules' open forms so their original versions can still be rejected.
export function SaleDraftProvider({ children }) {
  const { products, customers, settings, cashSession, runtime, heldSales: serverHeldSales, registerSale, saveHeldSale, deleteHeldSale } =
    usePosStore();
  const cashCustomer = customers.find((row) => row.isCashCustomer);
  const initialRecovery = useRef(runtime.pending?.path === '/api/ventas' && runtime.pending.id === runtime.saleOperationId ? runtime.pending.id : null);
  const initialDraft = useRef(
    initialRecovery.current
      ? null
      : restoreDraftState(readSavedDraft(runtime.databaseId), products, customers, cashCustomer, settings.defaultPriceLevel),
  );
  const [draftDatabase, setDraftDatabase] = useState(runtime.databaseId);
  const currentDatabase = useRef(runtime.databaseId);
  currentDatabase.current = runtime.databaseId;
  const [customerId, setCustomerId] = useState(() => initialDraft.current?.customerId ?? cashCustomer?.id ?? null);
  const [comprobante, setComprobante] = useState(() => initialDraft.current?.comprobante ?? "B02");
  const [condition, setCondition] = useState(() => initialDraft.current?.condition ?? "contado");
  const [paymentMethod, setPaymentMethod] = useState(() => initialDraft.current?.paymentMethod ?? "efectivo");
  const [paymentReference, setPaymentReference] = useState(() => initialDraft.current?.paymentReference ?? "");
  const [discountMode, setDiscountMode] = useState(() => initialDraft.current?.discountMode ?? "percent");
  const [discountValue, setDiscountValue] = useState(() => initialDraft.current?.discountValue ?? "");
  const discount = useMemo(
    () => ({ mode: discountMode, value: discountValue }),
    [discountMode, discountValue],
  );
  const discountPercent = discountMode === "percent" ? Number(discountValue) || 0 : 0;
  const setDiscountPercent = (value) => {
    setDiscountMode("percent");
    const num = Number(value);
    setDiscountValue(!value || !Number.isFinite(num) || num <= 0 ? "" : String(value));
  };
  const [received, setReceived] = useState(() => initialDraft.current?.received ?? "");
  const [priceLevel, setPriceLevelState] = useState(
    () => initialDraft.current?.priceLevel ?? (settings.defaultPriceLevel === "p2" ? "p2" : "p1"),
  );
  const setPriceLevel = (nextLevel) => {
    const resolved = nextLevel === "p2" ? "p2" : nextLevel === "p3" ? "p3" : "p1";
    setPriceLevelState(resolved);
    if (!locked && !inFlight.current && !receipt && itemsRef.current.length > 0) {
      const repriced = repriceSaleLines(itemsRef.current, resolved);
      itemsRef.current = repriced;
      updateItems(repriced);
      setFailure(null);
    }
  };
  const [items, updateItems] = useState(() => initialDraft.current?.items ?? []);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const [activeHoldId, setActiveHoldId] = useState(() => initialDraft.current?.activeHoldId ?? null);
  const [activeHoldVersion, setActiveHoldVersion] = useState(() => initialDraft.current?.activeHoldVersion ?? null);
  const [activeHoldLabel, setActiveHoldLabel] = useState(() => initialDraft.current?.activeHoldLabel ?? "");
  const [holdBusy, setHoldBusy] = useState(false);
  const [holdSyncState, setHoldSyncState] = useState("idle"); // 'idle' | 'saving' | 'saved' | 'error'
  const [holdLastSavedAt, setHoldLastSavedAt] = useState(null);
  const holdBusyRef = useRef(false);
  const autoSaveTimerRef = useRef(null);
  const lastFailedAutoSaveRef = useRef(null);
  const autoSavePromiseRef = useRef(null);
  const heldSalesRef = useRef([]);
  const activeHoldVersionRef = useRef(activeHoldVersion);
  activeHoldVersionRef.current = activeHoldVersion;
  const { runWithPin, pinDialog } = usePinAuthorization(Boolean(runtime?.isOwner && settings?.pinEditActive));
  const [receipt, setReceipt] = useState(null);
  const [lastCashChange, setLastCashChange] = useState(null);
  const pendingCashReceivedRef = useRef(undefined);
  const [failure, setFailure] = useState(null);
  const [sending, setSending] = useState(false);
  const inFlight = useRef(false);
  const resolved = useRef(null);
  const customer = customers.find((row) => row.id === customerId);
  const catalog = useMemo(() => {
    const map = new Map();
    for (let i = 0; i < products.length; i++) {
      const p = products[i];
      map.set(p.id, p);
    }
    return map;
  }, [products]);

  // Sincroniza automáticamente líneas cuya única diferencia es stock/versión (otra PC vendió o entró compra)
  // sin interrumpir la venta; si cambió precio, ITBIS o fue eliminado, lo marca explícitamente para confirmación en 1 clic.
  const staleByKey = useMemo(() => {
    const map = {};
    for (const item of items) {
      const live = catalog.get(item.product.id);
      if (!live) {
        map[item.key] = { kind: "deleted", label: "Eliminado del catálogo" };
        continue;
      }
      if (live.version === item.product.version) continue;
      const oldPrice = Number((item.product.pricesExact ?? item.product.prices)?.[item.priceLevel] ?? 0);
      const newPrice = Number((live.pricesExact ?? live.prices)?.[item.priceLevel] ?? 0);
      const priceChanged = !item.priceEdited && oldPrice !== newPrice;
      const taxChanged = Boolean(item.product.taxable) !== Boolean(live.taxable);
      if (priceChanged || taxChanged) {
        map[item.key] = {
          kind: "changed",
          priceChanged,
          taxChanged,
          oldPrice,
          newPrice,
          label: priceChanged
            ? `Precio cambió: ${oldPrice.toFixed(2)} → ${newPrice.toFixed(2)}`
            : "ITBIS actualizado",
        };
      }
    }
    return map;
  }, [items, catalog]);

  const staleKeys = useMemo(() => Object.keys(staleByKey), [staleByKey]);

  useEffect(() => {
    if (sending || holdBusy || failure?.retry || inFlight.current || receipt) return;
    if (!items.length) return;
    let changed = false;
    const next = items.map((item) => {
      const live = catalog.get(item.product.id);
      if (!live || live.version === item.product.version || live.databaseId !== item.product.databaseId) {
        return item;
      }
      const oldPrice = Number((item.product.pricesExact ?? item.product.prices)?.[item.priceLevel] ?? 0);
      const newPrice = Number((live.pricesExact ?? live.prices)?.[item.priceLevel] ?? 0);
      const priceChanged = !item.priceEdited && oldPrice !== newPrice;
      const taxChanged = Boolean(item.product.taxable) !== Boolean(live.taxable);
      if (priceChanged || taxChanged) return item;
      changed = true;
      return { ...item, product: live };
    });
    if (changed) {
      itemsRef.current = next;
      updateItems(next);
    }
  }, [items, catalog, sending, holdBusy, failure?.retry, receipt]);

  function refreshStaleCart() {
    if (locked || inFlight.current || receipt) return;
    let removed = 0;
    let updated = 0;
    const next = [];
    for (const item of itemsRef.current) {
      const live = catalog.get(item.product.id);
      if (!live) {
        removed += 1;
        continue;
      }
      if (live.version !== item.product.version) updated += 1;
      next.push({ ...item, product: live });
    }
    itemsRef.current = next;
    updateItems(next);
    setFailure(null);
    if (removed > 0 || updated > 0) {
      const parts = [];
      if (updated > 0) parts.push(`${updated} ${updated === 1 ? "artículo actualizado" : "artículos actualizados"}`);
      if (removed > 0) parts.push(`${removed} ${removed === 1 ? "eliminado retirado" : "eliminados retirados"}`);
      ue.success("Carrito actualizado", { description: parts.join(" · ") });
    }
  }
  const heldSales = useMemo(() => {
    return (serverHeldSales || []).map((entry) => {
      const grouped = new Map();
      const quoteItems = [];
      for (const saved of entry.items || []) {
        const live = catalog.get(saved.productId);
        if (!live) continue;
        const level = saved.priceLevel || "p1";
        const key = `${live.id}-${level}`;
        const existing = grouped.get(key);
        if (existing) {
          existing.quantity = Math.round((existing.quantity + Number(saved.quantity || 0)) * 100) / 100;
        } else {
          const row = {
            key,
            product: live,
            priceLevel: level,
            quantity: Number(saved.quantity || 0),
          };
          grouped.set(key, row);
          quoteItems.push(row);
        }
      }
      let total = 0;
      let itemCount = 0;
      if (quoteItems.length > 0) {
        try {
          const quoted = quoteSale(quoteItems, settings.itbisRate, {
            mode: entry.discountMode || "percent",
            value: entry.discountValue || "",
          });
          total = quoted.totals.total;
          itemCount = quoted.totals.items;
        } catch {
          itemCount = quoteItems.reduce((sum, i) => sum + (Number(i.quantity) || 0), 0);
        }
      }
      const itemTokens = quoteItems
        .map((q) => [q.product.code, q.product.reference, q.product.name].filter(Boolean).join(" "))
        .join(" ");
      const distinctLineKeys = new Set((entry.items || []).map((s) => `${s.productId}-${s.priceLevel || "p1"}`));
      return { ...entry, lineCount: distinctLineKeys.size, total, itemCount, itemTokens };
    });
  }, [serverHeldSales, catalog, settings.itbisRate]);
  heldSalesRef.current = heldSales;
  const { lines, totals, discountError } = useMemo(
    () => quoteSale(items, settings.itbisRate, discount),
    [items, settings.itbisRate, discount],
  );
  const { creditInitialPayment, initialPaymentError } = useMemo(() => {
    if (condition !== "credito") return { creditInitialPayment: null, initialPaymentError: null };
    const raw = String(received ?? "").trim();
    if (!raw || raw === "0") return { creditInitialPayment: null, initialPaymentError: null };
    const isCashMethod = paymentMethod === "efectivo";
    const validFmt = isCashMethod ? /^\d{1,12}$/.test(raw) : /^\d{1,12}(?:\.\d{1,2})?$/.test(raw);
    if (!validFmt) {
      return {
        creditInitialPayment: null,
        initialPaymentError: isCashMethod
          ? "El abono inicial en efectivo debe ser en pesos enteros sin centavos."
          : "Indica un abono inicial válido (hasta dos decimales).",
      };
    }
    const val = Number(raw);
    if (!Number.isFinite(val) || val <= 0) return { creditInitialPayment: null, initialPaymentError: null };
    if (totals.total > 0 && Math.round(val * 100) >= Math.round(totals.total * 100)) {
      return {
        creditInitialPayment: null,
        initialPaymentError: "El abono cubre el total completo. Cambia a Contado para facturar.",
      };
    }
    return {
      creditInitialPayment: { amount: raw, value: val, method: paymentMethod },
      initialPaymentError: null,
    };
  }, [condition, received, paymentMethod, totals.total]);
  const cartQuantities = useMemo(() => {
    const map = {};
    for (const item of items) {
      map[item.product.id] =
        Math.round(
          ((map[item.product.id] ?? 0) + item.quantity) * 100,
        ) / 100;
    }
    return map;
  }, [items]);
  // Another tab's confirmation or a catalog refresh must not freeze this draft.
  // Checkout still waits for the shared journal; an already-sent sale stays locked.
  const locked = sending || holdBusy || !!failure?.retry;

  useEffect(() => {
    lastFailedAutoSaveRef.current = null;
  }, [activeHoldId, runtime?.connection]);

  // Guardado automático inmediato en ventas en espera: cuando un cliente en espera está activo
  // en el carrito y se agrega/modifica un artículo o dato, se graba de inmediato sin esperar a F11.
  useEffect(() => {
    if (autoSaveTimerRef.current) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    if (!activeHoldId || !items.length) {
      setHoldSyncState("idle");
      setHoldLastSavedAt(null);
      return undefined;
    }
    if (
      locked ||
      sending ||
      inFlight.current ||
      receipt ||
      holdBusyRef.current ||
      runtime?.busy ||
      !runtime?.databaseId ||
      runtime?.pending ||
      runtime?.connection === "unavailable" ||
      runtime?.desktop?.connection === "conflict"
    ) {
      return undefined;
    }
    const liveHold = heldSales.find((h) => h.id === activeHoldId);
    if (!liveHold) {
      setHoldSyncState("idle");
      return undefined;
    }
    if (liveHold.version !== activeHoldVersionRef.current) {
      activeHoldVersionRef.current = liveHold.version;
      setActiveHoldVersion(liveHold.version);
    }
    const payloadItems = expandItemsForHold(items);
    const holdDiscountMode = discountMode === "target" ? "amount" : discountMode;
    const holdDiscountValue = discountMode === "target"
      ? (totals.discount > 0 ? cleanDiscountForHold(totals.discount.toFixed(2)) : "")
      : cleanDiscountForHold(discountValue);
    const resolvedLabel = activeHoldLabel.trim() || liveHold.label || customer?.name || "Cliente Contado";
    const differs =
      liveHold.label !== resolvedLabel ||
      (liveHold.customerId ?? null) !== (customerId ?? null) ||
      liveHold.comprobante !== comprobante ||
      liveHold.condition !== condition ||
      liveHold.paymentMethod !== paymentMethod ||
      liveHold.discountMode !== holdDiscountMode ||
      (liveHold.discountValue ?? "") !== holdDiscountValue ||
      !sameHoldItems(liveHold.items, payloadItems);

    if (!differs) {
      lastFailedAutoSaveRef.current = null;
      setHoldSyncState("saved");
      setHoldLastSavedAt(liveHold.updatedAt || liveHold.createdAt || null);
      return undefined;
    }
    const attemptSignature = JSON.stringify({
      id: liveHold.id,
      version: liveHold.version,
      label: resolvedLabel,
      customerId: customerId ?? null,
      comprobante,
      condition,
      paymentMethod,
      discountMode: holdDiscountMode,
      discountValue: holdDiscountValue,
      items: payloadItems,
    });
    if (lastFailedAutoSaveRef.current === attemptSignature) {
      setHoldSyncState("error");
      return undefined;
    }
    if (autoSavePromiseRef.current) return undefined;

    let cancelled = false;
    setHoldSyncState("saving");
    const autoSaveDelayMs = typeof window !== "undefined" && window.__FELIX_DESKTOP__ ? 1200 : 700;
    autoSaveTimerRef.current = window.setTimeout(() => {
      autoSaveTimerRef.current = null;
      if (cancelled || locked || sending || inFlight.current || receipt || holdBusyRef.current) return;
      const latestHold = heldSalesRef.current.find((h) => h.id === activeHoldId);
      if (!latestHold) return;
      const run = saveHeldSale({
        databaseId: runtime.databaseId,
        id: latestHold.id,
        version: latestHold.version,
        label: resolvedLabel,
        customerId: customerId ?? null,
        comprobante,
        condition,
        paymentMethod,
        discountMode: holdDiscountMode,
        discountValue: holdDiscountValue,
        items: payloadItems,
      })
        .then((res) => {
          lastFailedAutoSaveRef.current = null;
          const updated = res?.state?.ventasEspera?.find((h) => h.id === latestHold.id);
          if (updated) {
            activeHoldVersionRef.current = updated.version;
            setActiveHoldVersion(updated.version);
            setHoldLastSavedAt(updated.actualizadoEn || updated.creadoEn || new Date().toISOString());
          } else {
            activeHoldVersionRef.current = latestHold.version + 1;
            setActiveHoldVersion(latestHold.version + 1);
            setHoldLastSavedAt(new Date().toISOString());
          }
          if (!cancelled) setHoldSyncState("saved");
        })
        .catch(() => {
          lastFailedAutoSaveRef.current = attemptSignature;
          if (!cancelled) setHoldSyncState("error");
        })
        .finally(() => {
          autoSavePromiseRef.current = null;
        });
      autoSavePromiseRef.current = run;
    }, autoSaveDelayMs);

    return () => {
      cancelled = true;
      if (autoSaveTimerRef.current) {
        window.clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
    };
  }, [
    activeHoldId,
    activeHoldLabel,
    items,
    customerId,
    customer?.name,
    comprobante,
    condition,
    paymentMethod,
    discountMode,
    discountValue,
    totals.discount,
    heldSales,
    locked,
    sending,
    receipt,
    holdBusy,
    runtime?.databaseId,
    runtime?.pending,
    runtime?.busy,
    runtime?.connection,
    saveHeldSale,
  ]);
  let disabledReason;
  if (runtime.connection !== "connected")
    disabledReason = "Conecta con el servicio para registrar la venta.";
  else if (runtime.pending && runtime.inFlightOperationId !== runtime.pending.id)
    disabledReason = "Hay una solicitud pendiente de confirmación.";
  else if (runtime.busy && !sending) disabledReason = "Espera a que termine la operación en curso.";
  else if (!cashSession?.open) disabledReason = "La caja está cerrada. Ábrela para facturar.";
  else if (!customer) disabledReason = "Selecciona un cliente activo.";
  else if (comprobante !== "B02" && !customer.rnc)
    disabledReason = "Selecciona un cliente con RNC.";
  else if (condition === "credito" && customer.isCashCustomer)
    disabledReason = "Selecciona un cliente con nombre para vender a crédito.";
  else if (condition === "credito" && customer.allowsCredit === false)
    disabledReason = "Este cliente no tiene crédito autorizado (solo contado).";
  else if (
    condition === "credito" &&
    customer.creditLimit !== null &&
    customer.creditLimit !== undefined &&
    Number(customer.creditLimit) > 0 &&
    Math.round(customer.balance * 100) + Math.round(totals.total * 100) - Math.round((creditInitialPayment?.value ?? 0) * 100) >
      Math.round(Number(customer.creditLimit) * 100)
  )
    disabledReason = "La venta excede el crédito disponible del cliente.";
  else if (initialPaymentError) disabledReason = initialPaymentError;
  else if (items.some((item) => item.product.databaseId !== runtime.databaseId))
    disabledReason = "La base cambió. Inicia una nueva venta.";
  else if (discountError) disabledReason = discountError;
  else if (staleKeys.length > 0) {
    const hasDeleted = staleKeys.some((k) => staleByKey[k]?.kind === "deleted");
    disabledReason = hasDeleted
      ? `${staleKeys.length === 1 ? "1 artículo fue eliminado" : `${staleKeys.length} artículos cambiaron o fueron eliminados`} del catálogo.`
      : `${staleKeys.length === 1 ? "1 artículo cambió de precio o ITBIS" : `${staleKeys.length} artículos cambiaron de precio o ITBIS`} en el catálogo.`;
  } else if (
    items.some(
      (item) => catalog.get(item.product.id)?.version !== item.product.version,
    )
  )
    disabledReason = "Sincronizando cambios del catálogo…";

  function clearSale() {
    itemsRef.current = [];
    updateItems([]);
    setCustomerId(cashCustomer?.id ?? null);
    setComprobante("B02");
    setCondition("contado");
    setPaymentMethod("efectivo");
    setPaymentReference("");
    setDiscountMode("percent");
    setDiscountValue("");
    setReceived("");
    setPriceLevelState("p1");
    setActiveHoldId(null);
    setActiveHoldVersion(null);
    setActiveHoldLabel("");
    setFailure(null);
    writeSavedDraft(currentDatabase.current, null);
  }
  useEffect(() => {
    if (draftDatabase !== runtime.databaseId) return;
    if (!items.length) {
      writeSavedDraft(runtime.databaseId, null);
      return;
    }
    writeSavedDraft(runtime.databaseId, {
      customerId,
      comprobante,
      condition,
      paymentMethod,
      paymentReference,
      discountMode,
      discountValue,
      received,
      priceLevel,
      activeHoldId,
      activeHoldVersion,
      activeHoldLabel,
      items: items.map((item) => ({
        productId: item.product.id,
        priceLevel: item.priceLevel,
        quantity: item.quantity,
        ...(item.batches?.length >= 2 ? { batches: item.batches } : {}),
        ...(item.customPrice != null ? { customPrice: item.customPrice, updateCatalogPrice: Boolean(item.updateCatalogPrice) } : {}),
      })),
    });
  }, [draftDatabase, runtime.databaseId, items, customerId, comprobante, condition, paymentMethod, paymentReference, discountMode, discountValue, received, priceLevel, activeHoldId, activeHoldVersion, activeHoldLabel]);
  function showReceipt(snapshot, cashReceived) {
    const config = snapshot.state.configuracion;
    const baseSale = receiptFromConfirmation(snapshot);
    const resolvedCash = Number.isFinite(cashReceived) ? cashReceived : pendingCashReceivedRef.current;
    pendingCashReceivedRef.current = undefined;
    const isCashWithReceived = Number.isFinite(resolvedCash) && baseSale.paymentLabel === "Efectivo";
    const sale = isCashWithReceived
      ? { ...baseSale, received: resolvedCash }
      : baseSale;
    if (isCashWithReceived) {
      setLastCashChange({
        invoiceNumber: baseSale.invoiceNumber,
        total: baseSale.totals.total,
        received: resolvedCash,
        change: Math.max(0, Math.round((resolvedCash - baseSale.totals.total) * 100) / 100),
      });
    } else {
      setLastCashChange(null);
    }
    setReceipt({
      sale,
      footer: config.pieTicket,
      printFormat: config.formatoImpresion ?? "Térmica 80 mm",
      business: { name: config.empresa, rnc: config.rnc, address: config.direccion, phone: config.tel },
    });
  }
  function showSaleDocument(saleObj, options = {}) {
    setReceipt({
      ...options,
      sale: saleObj,
      footer: settings.ticketFooter,
      printFormat: settings.printer ?? "Térmica 80 mm",
      business: { name: settings.business.name, rnc: settings.business.rnc, address: settings.business.address, phone: settings.business.phone },
    });
  }
  function openQuote() {
    if (!items.length || receipt) return;
    if (discountError) {
      ue.warning(discountError);
      return;
    }
    setReceipt({
      isQuote: true,
      sale: {
        invoiceNumber: "Cotización",
        dateOnly: businessTodayIso(),
        customerName: customer?.name ?? "Cliente Contado",
        customerRnc: customer?.rnc ?? "",
        ncf: null,
        comprobante,
        itbisRate: settings.itbisRate,
        conditionLabel: condition === "credito" ? "Crédito" : "Contado",
        paymentLabel: "Cotización (no válida como factura)",
        totals,
        lines: lines.map((line) => ({
          key: line.key,
          product: { name: line.product.name },
          quantity: line.quantity,
          unitPrice: line.unitPrice,
          subtotal: line.subtotal,
        })),
      },
      footer: settings.ticketFooter,
      printFormat: settings.printer ?? "Térmica 80 mm",
      business: { name: settings.business.name, rnc: settings.business.rnc, address: settings.business.address, phone: settings.business.phone },
    });
  }
  async function holdCurrentSale(customLabel = "") {
    if (locked || inFlight.current || holdBusyRef.current || receipt || !itemsRef.current.length) return false;
    if (autoSaveTimerRef.current) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    if (autoSavePromiseRef.current) {
      await autoSavePromiseRef.current.catch(() => {});
    }
    const clean = typeof customLabel === "string" ? customLabel.trim() : "";
    const label = clean || activeHoldLabel.trim() || customer?.name || "Cliente Contado";
    const lineTotalCount = itemsRef.current.length;
    const payloadItems = expandItemsForHold(itemsRef.current);
    const existingLive = activeHoldId ? heldSalesRef.current.find((h) => h.id === activeHoldId) : null;
    const holdDiscountMode = discountMode === "target" ? "amount" : discountMode;
    const holdDiscountValue = discountMode === "target"
      ? (totals.discount > 0 ? cleanDiscountForHold(totals.discount.toFixed(2)) : "")
      : cleanDiscountForHold(discountValue);
    const alreadySynced = Boolean(
      existingLive &&
      existingLive.label === label &&
      (existingLive.customerId ?? null) === (customerId ?? null) &&
      existingLive.comprobante === comprobante &&
      existingLive.condition === condition &&
      existingLive.paymentMethod === paymentMethod &&
      existingLive.discountMode === holdDiscountMode &&
      (existingLive.discountValue ?? "") === holdDiscountValue &&
      sameHoldItems(existingLive.items, payloadItems),
    );
    if (alreadySynced) {
      clearSale();
      ue.success("Venta en espera", {
        description: `${label} · ${lineTotalCount} ${lineTotalCount === 1 ? "línea" : "líneas"}`,
      });
      return true;
    }
    holdBusyRef.current = true;
    setHoldBusy(true);
    try {
      await saveHeldSale({
        databaseId: runtime.databaseId,
        id: existingLive ? existingLive.id : crypto.randomUUID(),
        ...(existingLive ? { version: Math.max(existingLive.version, activeHoldVersionRef.current ?? 0) } : {}),
        label,
        customerId: customerId ?? null,
        comprobante,
        condition,
        paymentMethod,
        discountMode: holdDiscountMode,
        discountValue: holdDiscountValue,
        items: payloadItems,
      });
      const hadCustomPrices = itemsRef.current.some((item) => item.customPrice != null);
      clearSale();
      ue.success("Venta en espera", {
        description: `${label} · ${lineTotalCount} ${lineTotalCount === 1 ? "línea" : "líneas"}${hadCustomPrices ? " (al retomar usará precios de catálogo)" : ""}`,
      });
      return true;
    } catch (error) {
      ue.error(error?.message || "No se pudo guardar la venta en espera.");
      return false;
    } finally {
      holdBusyRef.current = false;
      setHoldBusy(false);
    }
  }
  async function resumeHeldSale(holdId) {
    if (locked || inFlight.current || holdBusyRef.current || receipt) return false;
    if (autoSaveTimerRef.current) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    if (autoSavePromiseRef.current) {
      await autoSavePromiseRef.current.catch(() => {});
    }
    const entry = heldSalesRef.current.find((h) => h.id === holdId);
    if (!entry) return false;
    let restored = [];
    const skipped = [];
    for (let i = 0; i < entry.items.length; i++) {
      const saved = entry.items[i];
      const live = catalog.get(saved.productId);
      if (!live) { skipped.push("un artículo ya no está activo"); continue; }
      try {
        restored = updateSaleLine(restored, live, saved.priceLevel, saved.quantity, false, {
          keepOrder: true,
          append: true,
        });
      } catch (error) {
        skipped.push(live.name + " (" + error.message + ")");
      }
    }
    if (restored.length === 0) {
      ue.error("No se pudo retomar la venta en espera", {
        description: skipped.length ? skipped.join("; ") : "Ningún artículo de esta venta está disponible.",
      });
      return false;
    }
    const hadOtherCart = itemsRef.current.length > 0 && activeHoldId !== holdId;
    let stashedPrevious = false;
    if (hadOtherCart) {
      const currentPayloadItems = expandItemsForHold(itemsRef.current);
      const currentLiveHold = activeHoldId ? heldSalesRef.current.find((h) => h.id === activeHoldId) : null;
      const latestHoldVersion = currentLiveHold
        ? Math.max(currentLiveHold.version, activeHoldVersionRef.current ?? 0)
        : null;
      const stashDiscMode = discountMode === "target" ? "amount" : discountMode;
      const cleanDisc = discountMode === "target"
        ? (totals.discount > 0 ? cleanDiscountForHold(totals.discount.toFixed(2)) : "")
        : cleanDiscountForHold(discountValue);
      const stashedLabel = activeHoldLabel.trim() || customer?.name || "Cliente Contado";
      const currentDiffersFromServer = !currentLiveHold ||
        currentLiveHold.label !== stashedLabel ||
        (currentLiveHold.customerId ?? null) !== (customerId ?? null) ||
        currentLiveHold.comprobante !== comprobante ||
        currentLiveHold.condition !== condition ||
        currentLiveHold.paymentMethod !== paymentMethod ||
        currentLiveHold.discountMode !== stashDiscMode ||
        (currentLiveHold.discountValue ?? "") !== cleanDisc ||
        !sameHoldItems(currentLiveHold.items, currentPayloadItems);
      if (currentDiffersFromServer) {
        holdBusyRef.current = true;
        setHoldBusy(true);
        try {
          await saveHeldSale({
            databaseId: runtime.databaseId,
            id: currentLiveHold ? currentLiveHold.id : crypto.randomUUID(),
            ...(currentLiveHold ? { version: latestHoldVersion } : {}),
            label: stashedLabel,
            customerId: customerId ?? null,
            comprobante,
            condition,
            paymentMethod,
            discountMode: stashDiscMode,
            discountValue: cleanDisc,
            items: currentPayloadItems,
          });
          stashedPrevious = true;
        } catch (error) {
          ue.error(error?.message || "No se pudo guardar el carrito actual en espera.");
          return false;
        } finally {
          holdBusyRef.current = false;
          setHoldBusy(false);
        }
      }
    }
    itemsRef.current = restored;
    updateItems(restored);
    setLastCashChange(null);
    setCustomerId(customers.some((c) => c.id === entry.customerId) ? entry.customerId : cashCustomer?.id ?? null);
    setComprobante(entry.comprobante || "B02");
    setCondition(entry.condition || "contado");
    setPaymentMethod(entry.paymentMethod || "efectivo");
    setPaymentReference("");
    if (entry.discountMode === "amount" || entry.discountMode === "percent") {
      setDiscountMode(entry.discountMode);
      setDiscountValue(entry.discountValue ?? "");
    } else {
      setDiscountMode("percent");
      setDiscountValue(entry.discountPercent ? String(entry.discountPercent) : "");
    }
    setReceived("");
    setPriceLevelState(restored[0]?.priceLevel === "p2" ? "p2" : "p1");
    setActiveHoldId(entry.id);
    setActiveHoldVersion(entry.version);
    setActiveHoldLabel(entry.label || (entry.customerName !== cashCustomer?.name ? entry.customerName : "") || "");
    setFailure(null);
    const resumedName = entry.label || entry.customerName;
    if (skipped.length) ue.warning("Venta retomada con ajustes", { description: skipped.join("; ") });
    else if (stashedPrevious) ue.success(`Retomada: ${resumedName}`, { description: "Tu carrito anterior se guardó en espera." });
    else ue.success(`Retomada: ${resumedName}`);
    return true;
  }
  async function renameHeldSale(holdId, nextLabel) {
    if (locked || inFlight.current || holdBusyRef.current) return false;
    if (autoSaveTimerRef.current) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    if (autoSavePromiseRef.current) {
      await autoSavePromiseRef.current.catch(() => {});
    }
    const clean = typeof nextLabel === "string" ? nextLabel.trim() : "";
    if (!clean) return false;
    const entry = heldSalesRef.current.find((h) => h.id === holdId);
    if (!entry) return false;
    holdBusyRef.current = true;
    setHoldBusy(true);
    try {
      const liveVersion = entry.id === activeHoldId
        ? Math.max(entry.version, activeHoldVersionRef.current ?? 0)
        : entry.version;
      await saveHeldSale({
        databaseId: runtime.databaseId,
        id: entry.id,
        version: liveVersion,
        label: clean,
      });
      if (activeHoldId === entry.id) {
        setActiveHoldLabel(clean);
        setActiveHoldVersion(liveVersion + 1);
        activeHoldVersionRef.current = liveVersion + 1;
      }
      return true;
    } catch (error) {
      ue.error(error?.message || "No se pudo renombrar la venta en espera.");
      return false;
    } finally {
      holdBusyRef.current = false;
      setHoldBusy(false);
    }
  }
  async function removeHeldSale(holdId) {
    if (locked || inFlight.current || holdBusyRef.current) return false;
    if (autoSaveTimerRef.current) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    if (autoSavePromiseRef.current) {
      await autoSavePromiseRef.current.catch(() => {});
    }
    const entry = heldSalesRef.current.find((h) => h.id === holdId);
    if (!entry) return false;
    holdBusyRef.current = true;
    setHoldBusy(true);
    try {
      const liveVersion = entry.id === activeHoldId
        ? Math.max(entry.version, activeHoldVersionRef.current ?? 0)
        : entry.version;
      await deleteHeldSale({
        databaseId: runtime.databaseId,
        id: entry.id,
        version: liveVersion,
      });
      if (activeHoldId === entry.id) {
        setActiveHoldId(null);
        setActiveHoldVersion(null);
        setActiveHoldLabel("");
      }
      return true;
    } catch (error) {
      ue.error(error?.message || "No se pudo eliminar la venta en espera.");
      return false;
    } finally {
      holdBusyRef.current = false;
      setHoldBusy(false);
    }
  }
  useEffect(() => {
    const result = runtime.resolution;
    if (!result || result.path !== '/api/ventas' || result.databaseId !== currentDatabase.current ||
        resolved.current === result.operationId) return;
    const ownDraft = result.operationId === failure?.operationId;
    if (!ownDraft && result.operationId !== initialRecovery.current) return;
    resolved.current = result.operationId;
    initialRecovery.current = null;
    if (result.snapshot) {
      showReceipt(result.snapshot);
      if (ownDraft) clearSale();
    } else if (ownDraft) setFailure({ message: result.error, retry: null });
  }, [runtime.resolution, failure?.operationId]);
  function editQuantity(product, level, quantity, replace = false, options = undefined) {
    if (locked || inFlight.current || receipt) return false;
    try {
      const updated = updateSaleLine(itemsRef.current, product, level, quantity, replace, options);
      quoteSale(updated, settings.itbisRate, discount);
      itemsRef.current = updated;
      setItems(updated);
      setFailure(null);
      return true;
    } catch (error) {
      ue.error(error.message);
      return false;
    }
  }
  function removeBatch(key, batchIndex) {
    if (locked || inFlight.current || receipt) return false;
    const target = itemsRef.current.find((row) => row.key === key);
    if (!target) return false;
    const outcome = removeSaleLineBatch(itemsRef.current, key, batchIndex);
    if (!outcome) return false;
    try {
      quoteSale(outcome.items, settings.itbisRate, discount);
      itemsRef.current = outcome.items;
      setItems(outcome.items);
      setFailure(null);
      ue.info(
        `${target.product.name}: −${formatNumber(outcome.removed)} → ${formatNumber(outcome.nextQuantity)} uds.`,
        { id: "sale-qty-sum", duration: 2800 },
      );
      return true;
    } catch (error) {
      ue.error(error.message);
      return false;
    }
  }
  function editPrice(key, priceValue, updateCatalogPrice = undefined) {
    if (locked || inFlight.current || receipt) return false;
    const current = itemsRef.current.find((row) => row.key === key);
    if (!current) return false;
    const canPersist = runtime?.isOwner !== false;
    const persistFlag = updateCatalogPrice !== undefined
      ? (canPersist && Boolean(updateCatalogPrice))
      : (canPersist && Boolean(current.updateCatalogPrice));
    try {
      const updated = setSaleLinePrice(itemsRef.current, key, priceValue, persistFlag);
      quoteSale(updated, settings.itbisRate, discount);
      itemsRef.current = updated;
      setItems(updated);
      setFailure(null);
      return true;
    } catch (error) {
      ue.error(error.message);
      return false;
    }
  }
  function setLineUpdateCatalogPrice(key, checked) {
    if (locked || inFlight.current || receipt || runtime?.isOwner === false) return;
    const updated = itemsRef.current.map((row) =>
      row.key === key && row.customPrice != null
        ? { ...row, updateCatalogPrice: Boolean(checked) }
        : row,
    );
    itemsRef.current = updated;
    setItems(updated);
  }
  async function checkout(retry = false) {
    if (inFlight.current || receipt) return;
    if (!retry && (disabledReason || locked || !items.length)) return;
    if (!retry && condition === "contado" && paymentMethod === "efectivo" &&
        (!Number.isFinite(Number(received)) || Number(received) < totals.total)) {
      ue.warning("El monto recibido es menor al total");
      return;
    }
    const needsCatalogPin = !retry && Boolean(settings?.pinEditActive) &&
      items.some((item) => item.updateCatalogPrice === true && item.customPrice != null);
    const executeCheckout = async (authPin) => {
      if (autoSaveTimerRef.current) {
        window.clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
      if (autoSavePromiseRef.current) {
        await autoSavePromiseRef.current.catch(() => {});
      }
      inFlight.current = true;
      setSending(true);
      const requestDatabase = currentDatabase.current;
      const wasCashSale = condition === "contado" && paymentMethod === "efectivo";
      const hadCreditInitialPayment = condition === "credito" && Boolean(creditInitialPayment);
      const shouldOpenDrawer = wasCashSale || hadCreditInitialPayment;
      const attemptedCashReceived = wasCashSale && received !== "" && Number.isFinite(Number(received))
        ? Number(received)
        : undefined;
      if (!retry) pendingCashReceivedRef.current = attemptedCashReceived;
      const liveHoldForCheckout = activeHoldId ? heldSalesRef.current.find((h) => h.id === activeHoldId) : null;
      const checkoutHoldVersion = Math.max(liveHoldForCheckout?.version ?? 0, activeHoldVersionRef.current ?? 0) || null;
      const holdRef = activeHoldId && checkoutHoldVersion ? { id: activeHoldId, version: checkoutHoldVersion } : null;
      try {
        const snapshot = retry
          ? await failure.retry()
          : await registerSale(
              saleRequest(items, settings, customerId, condition, comprobante, cashSession, paymentMethod, discount, null, holdRef, creditInitialPayment, authPin, paymentMethod === 'cheque' ? paymentReference : ''),
            );
        if (requestDatabase !== currentDatabase.current) return;
        resolved.current = snapshot.confirmation.operationId;
        const soldItems = itemsRef.current;
        const cashReceived = attemptedCashReceived ?? pendingCashReceivedRef.current;
        showReceipt(snapshot, cashReceived);
        clearSale();
        if (shouldOpenDrawer) maybeAutoOpenDrawerOnCashSale();
        const { newlyOut, newlyLow } = detectPostSaleStockCrossings(soldItems, snapshot.state?.productos ?? []);
        if (newlyOut.length > 0) {
          suppressStockLiveToast(8000);
          const title = newlyOut.length === 1
            ? `Se agotó: ${newlyOut[0].name}`
            : `${newlyOut.length} artículos quedaron agotados`;
          ue.warning(title, {
            description: newlyOut.length === 1
              ? "Quedó en 0 unidades tras esta venta."
              : newlyOut.slice(0, 3).map((x) => x.name).join(", "),
          });
        } else if (newlyLow.length > 0) {
          suppressStockLiveToast(8000);
          const title = newlyLow.length === 1
            ? `Bajo mínimo: ${newlyLow[0].name}`
            : `${newlyLow.length} artículos cayeron bajo mínimo`;
          ue.warning(title, {
            description: newlyLow.length === 1
              ? `Quedan ${newlyLow[0].stock} (mín. ${newlyLow[0].minStock}).`
              : newlyLow.slice(0, 3).map((x) => `${x.name} (${x.stock})`).join(", "),
          });
        }
      } catch (error) {
        if (requestDatabase !== currentDatabase.current) return;
        if (error?.code === "PIN_INVALID" || error?.code === "PIN_REQUIRED") {
          throw error;
        }
        setFailure({
          message: error.message,
          operationId: error.operationId ?? (retry ? failure.operationId : null),
          recoveryStopped: error.recoveryStopped,
          retry:
            error.retry ?? (retry && !error.definitive ? failure.retry : null),
        });
      } finally {
        if (requestDatabase === currentDatabase.current) {
          inFlight.current = false;
          setSending(false);
        }
      }
    };
    if (needsCatalogPin) {
      try {
        await runWithPin({
          title: "Autorizar cambio de precio en catálogo",
          description: "Esta venta actualiza precios guardados en el inventario.",
          execute: executeCheckout,
        });
      } catch (err) {
        if (!err?.cancelled && err?.code !== "PIN_INVALID" && err?.code !== "PIN_REQUIRED") {
          ue.error(err?.message || "No se pudo completar la venta.");
        }
      }
      return;
    }
    await executeCheckout(undefined);
  }

  function setItems(next) {
    if (locked || inFlight.current || receipt) return;
    const updated = typeof next === 'function' ? next(itemsRef.current) : next;
    itemsRef.current = updated;
    updateItems(updated);
    if (updated.length > 0) setLastCashChange(null);
    if (!updated.length) {
      setActiveHoldId(null);
      setActiveHoldVersion(null);
      setActiveHoldLabel('');
    }
  }
  function clearLastCashChange() {
    setLastCashChange(null);
  }
  function resetSale() {
    if (!locked && !inFlight.current && !receipt) {
      clearSale();
      setLastCashChange(null);
    }
  }
  if (draftDatabase !== runtime.databaseId) {
    setDraftDatabase(runtime.databaseId);
    clearSale();
    setReceipt(null);
    setLastCashChange(null);
    pendingCashReceivedRef.current = undefined;
    initialRecovery.current = null;
    setSending(false);
    setHoldBusy(false);
    setPriceLevelState(settings.defaultPriceLevel === 'p2' ? 'p2' : 'p1');
    inFlight.current = false;
    holdBusyRef.current = false;
    return null; // React retries this render before committing children.
  }
  return <SaleDraftContext.Provider value={{ products, customers, settings, cashSession, runtime, cashCustomer,
    customerId, setCustomerId, comprobante, setComprobante, condition, setCondition,
    paymentMethod, setPaymentMethod, paymentReference, setPaymentReference, discountMode, setDiscountMode, discountValue, setDiscountValue, discountError,
    discountPercent, setDiscountPercent, received, setReceived, priceLevel, setPriceLevel,
    items, setItems, heldSales, activeHoldId, activeHoldLabel, setActiveHoldLabel, holdBusy, holdSyncState, holdLastSavedAt, holdCurrentSale, resumeHeldSale, renameHeldSale, removeHeldSale, openQuote,
    showReceipt, showSaleDocument, lastCashChange, clearLastCashChange,
    receipt, failure, sending, customer, lines, totals, cartQuantities,
    staleByKey, hasStaleItems: staleKeys.length > 0, refreshStaleCart,
    locked, disabledReason, resetSale, editQuantity, removeBatch, editPrice, setLineUpdateCatalogPrice, checkout }}>
    {children}
      {receipt && (
        <ReceiptDialog
          {...receipt}
          open
          onOpenChange={(open) => {
            if (!open) setReceipt(null);
          }}
          onNewSale={() => setReceipt(null)}
        />
      )}
      {pinDialog}
  </SaleDraftContext.Provider>;
}
