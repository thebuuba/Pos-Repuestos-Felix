// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { flushSync } from "react-dom";
import { Link } from "react-router-dom";
import {
  analyzePurchaseDuplicates,
  cleanPurchaseDecimal,
  computePaperInvoiceComparison,
  evaluatePurchaseDivision,
  evaluatePurchaseMoneyExpression,
  evaluatePurchaseQuantity,
  prorateCostsAcrossLines,
  purchaseCostFromList,
  purchaseDecimal,
  purchaseLineAmounts,
  purchaseListFromCost,
  purchasePrices,
  purchaseSuggestedPrices,
  purchaseTotals,
  resolvePurchaseMoneyInput,
  resolvePurchaseQuantityInput,
  signedPurchaseMoney,
} from "../../data/operational-purchases.js";
import { costUnits, decimalUnits, money, quantityUnits } from "../../../../src/pos/operation-fields.js";
import { Field } from "./form-field.jsx";
import { Select } from "../ui/select.jsx";
import { SelectTrigger } from "../ui/select.jsx";
import { inputClass } from "./form-field.jsx";
import { SelectValue } from "../ui/select.jsx";
import { SelectContent } from "../ui/select.jsx";
import { SelectItem } from "../ui/select.jsx";
import { Input } from "../ui/input.jsx";
import { cn } from "../../lib/utils.js";
import { Button } from "../ui/button.jsx";
import { AlertTriangle, Barcode, BookOpen, Check, ChevronDown, CirclePause, Merge, Pencil, Plus, RotateCcw, Save, Scale, Search, Sparkles, X } from "lucide-react";
import { CircleCheck } from "lucide-react";
import { toast as ue } from "sonner";
import { formatMoney, formatNumber, formatUnitMoney } from "../../lib/format.js";
import { formatTime } from "../../lib/accounts.js";
import { CATEGORIES } from "../../data/catalog-options.js";
import { EmptyState } from "./section-card.jsx";
import { PackageOpen } from "lucide-react";
import { factorFromPercent } from "../../lib/pricing.js";
import { Trash2 } from "lucide-react";
import { MoneyDisplay } from "./money-display.jsx";
import { Upload } from "lucide-react";
import { Fragment, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { businessTodayIso } from "../../lib/dates.js";
import { countMatchingProducts, searchTopProducts } from "../../data/product-search.js";
import { CatalogBrowserDialog } from "./catalog-browser-dialog.jsx";
import { RestockRecommendationsDialog } from "./restock-recommendations-dialog.jsx";
import { HeldPurchasesDialog } from "./held-purchases-dialog.jsx";
import { ConfirmDialog } from "./confirm-dialog.jsx";
import { hasOpenModal, isEditableElement, isPlainAlt, isPrimaryMod, isTouchMobile } from "../../data/keyboard-shortcuts.js";
import { clearPurchaseDraft, hasPurchaseDraftContent, readPurchaseDraft, writePurchaseDraft } from "../../data/purchase-draft.js";
import { readRememberedListPrice, rememberProductListPrice, resolveProductListPrice } from "../../data/purchase-list-price-cache.js";
import { getCachedEditPin, subscribePinSession } from "../../data/pin-session.js";
const PURCHASE_PRICE_COLUMNS = [
  { key: "p2", label: "P/Mayor" },
  { key: "p1", label: "Detalle" },
];
var EMPTY_ENTRY = {
  code: "",
  reference: "",
  name: "",
  category: "Motor",
  quantity: "1",
  minStock: "",
  listPrice: "",
  listPriceAuto: false,
  cost: "",
  costManual: false,
  directItbis: false,
};
function formatMinStockDraft(value) {
  if (value === null || value === undefined || value === "") return "";
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return "";
  return String(num).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1");
}
function productCatalogSnapshot(product) {
  if (!product) return null;
  const p = product.pricesExact ?? product.prices ?? {};
  return {
    code: String(product.code ?? ""),
    reference: String(product.reference ?? ""),
    name: String(product.name ?? ""),
    cost: String(product.costExact ?? product.cost ?? ""),
    p1: String(p.p1 ?? ""),
    p2: String(p.p2 ?? ""),
    p3: String(p.p3 ?? ""),
    minStock: formatMinStockDraft(product.minStock),
  };
}
function snapshotsEqual(a, b) {
  if (!a || !b) return false;
  const eqUnit = (x, y) => (x === y) || (String(x ?? "").trim() !== "" && String(y ?? "").trim() !== "" && sameUnitAmount(x, y));
  const eqQty = (x, y) => (x === y) || (String(x ?? "").trim() !== "" && String(y ?? "").trim() !== "" && sameQuantityAmount(x, y));
  return (
    a.code === b.code &&
    a.reference === b.reference &&
    a.name === b.name &&
    eqUnit(a.cost, b.cost) &&
    eqUnit(a.p1, b.p1) &&
    eqUnit(a.p2, b.p2) &&
    eqUnit(a.p3, b.p3) &&
    eqQty(a.minStock ?? "", b.minStock ?? "")
  );
}
function catalogFields(product) {
  return {
    productId: product?.id ?? null,
    productVersion: product?.version ?? null,
    catalogPrices: product?.pricesExact ?? product?.prices,
    catalogSnapshot: productCatalogSnapshot(product),
  };
}
function catalogChanged(line, product) {
  return (line.productId ?? null) !== (product?.id ?? null) ||
    (line.productVersion ?? null) !== (product?.version ?? null);
}
function isBenignCatalogVersionBump(line, product) {
  if (!line || !product) return false;
  if (line.productId == null || line.productId !== product.id) return false;
  if (line.code !== product.code) return false;
  if (line.productVersion === product.version) return false;
  return snapshotsEqual(line.catalogSnapshot, productCatalogSnapshot(product));
}
function addMonthsIso(anchor, months = 2) {
  const [y, m, d] = anchor.split("-").map(Number);
  const totalMonths = y * 12 + (m - 1) + months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = totalMonths % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  return new Date(Date.UTC(targetYear, targetMonth, Math.min(d, lastDay))).toISOString().slice(0, 10);
}
function defaultDueDate(days, baseIso = businessTodayIso()) {
  const anchor = /^\d{4}-\d{2}-\d{2}$/.test(baseIso || "") ? baseIso : businessTodayIso();
  if (days !== null && days !== undefined && days !== "") {
    const parsed = Number(days);
    if (Number.isFinite(parsed) && parsed >= 0) {
      const d = new Date(anchor + "T00:00:00Z");
      if (!Number.isFinite(d.getTime())) return businessTodayIso();
      d.setUTCDate(d.getUTCDate() + Math.trunc(parsed));
      return d.toISOString().slice(0, 10);
    }
  }
  return addMonthsIso(anchor, 2);
}
function normalizeFilterText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}
function normalizeHeldMoneyDraft(raw, allowSigned = false) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  let candidate = trimmed;
  if (!allowSigned) {
    const parsed = evaluatePurchaseDivision(trimmed);
    if (parsed.isExpression) {
      if (parsed.error) return "";
      candidate = parsed.exactValue;
    }
  }
  const clean = purchaseDecimal(candidate);
  const re = allowSigned ? /^-?\d{1,12}(?:\.\d{1,4})?$/ : /^\d{1,12}(?:\.\d{1,4})?$/;
  return re.test(clean) ? clean : "";
}
function normalizeHeldListPriceDraft(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  const parsed = evaluatePurchaseMoneyExpression(trimmed);
  if (parsed.isExpression) {
    if (parsed.error) return "";
    if (parsed.operator === "/" && parsed.numerator !== undefined && parsed.divisor !== undefined) {
      const compact = `${parsed.numerator}/${parsed.divisor}`;
      return compact.length <= 40 ? compact : normalizeHeldMoneyDraft(parsed.exactValue);
    }
    return normalizeHeldMoneyDraft(parsed.exactValue);
  }
  return normalizeHeldMoneyDraft(trimmed);
}
function sameUnitAmount(a, b) {
  try {
    return costUnits(purchaseDecimal(String(a ?? "").trim()), "el importe") ===
      costUnits(purchaseDecimal(String(b ?? "").trim()), "el importe");
  } catch {
    return false;
  }
}
function sameQuantityAmount(a, b) {
  try {
    return quantityUnits(purchaseDecimal(String(a ?? "").trim()), "la cantidad") ===
      quantityUnits(purchaseDecimal(String(b ?? "").trim()), "la cantidad");
  } catch {
    return false;
  }
}
function normalizeHeldQtyDraft(raw) {
  try {
    const clean = resolvePurchaseQuantityInput(raw);
    quantityUnits(clean, "la cantidad", 0.01);
    const num = Number(Number(clean).toFixed(2));
    return Number.isFinite(num) && num > 0 ? num : null;
  } catch {
    return null;
  }
}
function sameHeldPurchaseItems(a = [], b = []) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      (x.productId ?? null) !== (y.productId ?? null) ||
      (x.code ?? "") !== (y.code ?? "") ||
      (x.reference ?? "") !== (y.reference ?? "") ||
      (x.name ?? "") !== (y.name ?? "") ||
      (x.category ?? "") !== (y.category ?? "") ||
      Math.round(Number(x.quantity) * 100) !== Math.round(Number(y.quantity) * 100) ||
      Math.round((Number(x.appliedStockQty ?? 0) || 0) * 100) !== Math.round((Number(y.appliedStockQty ?? 0) || 0) * 100) ||
      (x.listPrice ?? "") !== (y.listPrice ?? "") ||
      Boolean(x.listPriceAuto) !== Boolean(y.listPriceAuto) ||
      (x.cost ?? "") !== (y.cost ?? "") ||
      Boolean(x.costManual) !== Boolean(y.costManual) ||
      (x.price1 ?? "") !== (y.price1 ?? "") ||
      (x.price2 ?? "") !== (y.price2 ?? "") ||
      (x.price3 ?? "") !== (y.price3 ?? "")
    ) {
      return false;
    }
  }
  return true;
}
function appliedStockUnitsOf(line) {
  const raw = line?.appliedStockQty;
  if (raw === undefined || raw === null || String(raw).trim() === "") return 0n;
  try {
    return quantityUnits(purchaseDecimal(String(raw).trim()), "la existencia adelantada");
  } catch {
    return 0n;
  }
}
function PurchaseEntryForm({
  suppliers,
  formulas,
  products,
  rounding,
  runtime,
  heldPurchases = [],
  saveHeldPurchase = null,
  deleteHeldPurchase = null,
  initialSupplierId = "",
  initialSearch = "",
  restockCounts = null,
  restockInsights = null,
  restockOpen = false,
  onRestockOpenChange = null,
  onApplySuggestedMin = null,
  onPrintLineBarcode = null,
  onEditProduct = null,
  onQuickSaveProduct = null,
  pinProtected = false,
  onSubmit,
}) {
  const isOperational = Boolean(runtime);
  const runtimeDatabaseId = runtime?.databaseId ?? null;
  const initialDraftRef = useRef(undefined);
  if (initialDraftRef.current === undefined) {
    initialDraftRef.current = runtime?.databaseId
      ? readPurchaseDraft(runtime.databaseId, EMPTY_ENTRY)
      : null;
  }
  const savedDraft = initialDraftRef.current;
  const savedMatchedSupplier = savedDraft?.supplierId
    ? suppliers.find((s) => String(s.id) === String(savedDraft.supplierId))
    : undefined;
  const initialMatchedSupplier = initialSupplierId
    ? suppliers.find((s) => String(s.id) === String(initialSupplierId))
    : undefined;
  const effectiveInitialSupplier = savedMatchedSupplier ?? (!savedDraft?.lines?.length ? initialMatchedSupplier : undefined);
  const [supplierId, setSupplierId] = useState(() => (effectiveInitialSupplier ? String(effectiveInitialSupplier.id) : ""));
  const [invoice, setInvoice] = useState(() => savedDraft?.invoice ?? "");
  const [invoiceDate, setInvoiceDate] = useState(() => savedDraft?.invoiceDate ?? businessTodayIso());
  const [condition, setCondition] = useState(() => savedDraft?.condition ?? "credito");
  const [dueDate, setDueDate] = useState(() => savedDraft?.dueDate ?? defaultDueDate(effectiveInitialSupplier?.creditDays, savedDraft?.invoiceDate ?? businessTodayIso()));
  const [dueDateManual, setDueDateManual] = useState(() => Boolean(savedDraft?.dueDateManual));
  const appliedInitialSupplierRef = useRef(effectiveInitialSupplier && initialSupplierId && String(effectiveInitialSupplier.id) === String(initialSupplierId) ? String(initialSupplierId) : "");
  const [entry, setEntry] = useState(() => savedDraft?.entry ?? EMPTY_ENTRY);
  const entryCodeRef = useRef(entry.code);
  entryCodeRef.current = entry.code;
  const [lines, setLines] = useState(() => savedDraft?.lines ?? []);
  const [tried, setTried] = useState(false);
  const [listFilter, setListFilter] = useState("");
  const [onlyDuplicates, setOnlyDuplicates] = useState(false);
  const [activeRowKey, setActiveRowKey] = useState(null);
  const [lineToRemove, setLineToRemove] = useState(null);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [revertingStock, setRevertingStock] = useState(false);
  const revertingStockRef = useRef(false);
  revertingStockRef.current = revertingStock;
  const [paperTotal, setPaperTotal] = useState(() => savedDraft?.paperTotal ?? "");
  const [invoiceAdjustment, setInvoiceAdjustment] = useState(() => savedDraft?.invoiceAdjustment ?? "");
  const [invoiceAdjustmentNote, setInvoiceAdjustmentNote] = useState(() => savedDraft?.invoiceAdjustmentNote ?? "");
  const [activeHoldId, setActiveHoldId] = useState(() => savedDraft?.activeHoldId ?? null);
  const [activeHoldVersion, setActiveHoldVersion] = useState(() => savedDraft?.activeHoldVersion ?? null);
  const [activeHoldLabel, setActiveHoldLabel] = useState(() => savedDraft?.activeHoldLabel ?? "");
  const [heldDialogOpen, setHeldDialogOpen] = useState(false);
  const [holdBusy, setHoldBusy] = useState(false);
  const [holdSyncState, setHoldSyncState] = useState("idle");
  const [holdLastSavedAt, setHoldLastSavedAt] = useState(null);
  const activeHoldVersionRef = useRef(activeHoldVersion);
  activeHoldVersionRef.current = activeHoldVersion;
  const holdBusyRef = useRef(false);
  const heldPurchasesRef = useRef(heldPurchases);
  heldPurchasesRef.current = heldPurchases;
  const autoSaveTimerRef = useRef(null);
  const lastFailedAutoSaveRef = useRef(null);
  const autoSavePromiseRef = useRef(null);
  const [localRestockOpen, setLocalRestockOpen] = useState(false);
  const isRestockDialogOpen = onRestockOpenChange ? restockOpen : localRestockOpen;
  const setRestockDialogOpen = onRestockOpenChange || setLocalRestockOpen;
  const invoiceInputRef = useRef(null);
  const invoiceDateRef = useRef(null);
  const conditionTriggerRef = useRef(null);
  const dueDateRef = useRef(null);
  const codeRef = useRef(null);
  const suppressCodeEnterUntilRef = useRef(0);
  const qtyRef = useRef(null);
  const minStockRef = useRef(null);
  const listPriceRef = useRef(null);
  const costRef = useRef(null);
  const nameRef = useRef(null);
  const tableRef = useRef(null);
  const linesScrollRef = useRef(null);
  const prevLinesCountRef = useRef(lines.length);
  const submitRef = useRef(null);
  const typeSearchRef = useRef(null);
  const supplierBoxRef = useRef(null);
  const supplierSearchRef = useRef(null);
  const [supplierOpen, setSupplierOpen] = useState(false);
  const [supplierQuery, setSupplierQuery] = useState("");
  const [supplierHighlight, setSupplierHighlight] = useState(0);
  const [productMenuOpen, setProductMenuOpen] = useState(false);
  const productBlurTimerRef = useRef(null);
  const [productHighlight, setProductHighlight] = useState(0);
  const [productSelected, setProductSelected] = useState(false);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalogSeed, setCatalogSeed] = useState("");
  const appliedInitialSearchRef = useRef("");
  const linesRef = useRef(lines);
  linesRef.current = lines;
  const activeRowKeyRef = useRef(activeRowKey);
  activeRowKeyRef.current = activeRowKey;
  const [error, setError] = useState(null);
  const [retryInput, setRetryInput] = useState(null);
  const [sending, setSending] = useState(false);
  const [databaseId, setDatabaseId] = useState(runtime?.databaseId);
  const inFlight = useRef(false);
  const databaseChanged = databaseId !== runtime?.databaseId;
  const locked = sending || !!retryInput || databaseChanged;
  const supplier = suppliers.find(s => String(s.id) === supplierId);
  const formula = supplier?.formulaId != null
    ? formulas.find(f => String(f.id) === String(supplier.formulaId))
    : undefined;
  const { productsByCode, productsByLowerCode, productsById, altCodeMap } = useMemo(() => {
    const byCode = new Map();
    const byLower = isOperational ? null : new Map();
    const byId = new Map();
    const byAlt = new Map();
    for (let i = 0; i < products.length; i++) {
      const p = products[i];
      byCode.set(p.code, p);
      if (byLower) byLower.set(p.code.toLowerCase(), p);
      byId.set(p.id, p);
      if (p.altCodes?.length) {
        for (let j = 0; j < p.altCodes.length; j++) {
          byAlt.set(p.altCodes[j].toLowerCase(), p);
        }
      }
    }
    return { productsByCode: byCode, productsByLowerCode: byLower, productsById: byId, altCodeMap: byAlt };
  }, [products, isOperational]);
  const findProduct = (code) => isOperational ? productsByCode.get(code) : productsByLowerCode.get(code.trim().toLowerCase());
  const altCodeOwner = useMemo(() => {
    const q = entry.code.trim().toLowerCase();
    if (!q) return null;
    const owner = altCodeMap.get(q);
    return owner && owner.code !== entry.code ? owner : null;
  }, [entry.code, altCodeMap]);
  const match = findProduct(entry.code);
  const entryBenignBump = Boolean(runtime && !locked && entry.code && isBenignCatalogVersionBump(entry, match));
  const entryChanged = runtime && !entryBenignBump && entry.code && catalogChanged(entry, match);
  const filteredSuppliers = useMemo(() => {
    const q = supplierQuery.trim().toLowerCase();
    if (!q) return suppliers;
    return suppliers.filter((s) =>
      (s.name || "").toLowerCase().includes(q) ||
      (s.rnc || "").toLowerCase().includes(q) ||
      (s.contact || "").toLowerCase().includes(q),
    );
  }, [suppliers, supplierQuery]);
  useEffect(() => {
    if (!initialSupplierId || appliedInitialSupplierRef.current === String(initialSupplierId)) return;
    if (supplierId || linesRef.current.length > 0) return;
    const found = suppliers.find((s) => String(s.id) === String(initialSupplierId));
    if (!found) return;
    appliedInitialSupplierRef.current = String(initialSupplierId);
    setSupplierId(String(found.id));
    setDueDate(defaultDueDate(found.creditDays, invoiceDate));
    setDueDateManual(false);
    if (isOperational && !isTouchMobile()) {
      requestAnimationFrame(() => {
        const inv = document.getElementById("purchase-invoice");
        if (inv && !inv.value.trim()) inv.focus();
      });
    }
  }, [initialSupplierId, suppliers, invoiceDate, isOperational, supplierId]);
  const currentDraft = useMemo(() => ({
    supplierId,
    invoice,
    invoiceDate,
    condition,
    dueDate,
    dueDateManual,
    entry,
    lines,
    paperTotal,
    invoiceAdjustment,
    invoiceAdjustmentNote,
    activeHoldId,
    activeHoldVersion,
    activeHoldLabel,
  }), [supplierId, invoice, invoiceDate, condition, dueDate, dueDateManual, entry, lines, paperTotal, invoiceAdjustment, invoiceAdjustmentNote, activeHoldId, activeHoldVersion, activeHoldLabel]);
  const hasDraft = useMemo(() => hasPurchaseDraftContent(currentDraft), [currentDraft]);
  const pendingDraftWriteRef = useRef(null);
  useEffect(() => {
    if (!runtimeDatabaseId || databaseChanged) {
      pendingDraftWriteRef.current = null;
      return undefined;
    }
    pendingDraftWriteRef.current = { databaseId: runtimeDatabaseId, draft: currentDraft };
    const timer = window.setTimeout(() => {
      const pending = pendingDraftWriteRef.current;
      if (!pending) return;
      pendingDraftWriteRef.current = null;
      writePurchaseDraft(pending.databaseId, pending.draft);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [runtimeDatabaseId, databaseChanged, currentDraft]);
  useEffect(() => {
    const flushPendingDraft = () => {
      const pending = pendingDraftWriteRef.current;
      if (!pending) return;
      pendingDraftWriteRef.current = null;
      writePurchaseDraft(pending.databaseId, pending.draft);
    };
    window.addEventListener("beforeunload", flushPendingDraft);
    return () => {
      window.removeEventListener("beforeunload", flushPendingDraft);
      flushPendingDraft();
    };
  }, []);
  const editableEntryProduct = match ?? altCodeOwner ?? null;
  const [savingCatalogKey, setSavingCatalogKey] = useState(null);
  const [pendingCatalogSaveKeys, setPendingCatalogSaveKeys] = useState(() => new Set());
  const [savedCatalogKeys, setSavedCatalogKeys] = useState(() => new Set());
  const [failedCatalogKeys, setFailedCatalogKeys] = useState(() => new Set());
  const [pinSessionTick, setPinSessionTick] = useState(0);
  const autoSaveCatalogRef = useRef(Promise.resolve());
  const autoSaveTimersRef = useRef(new Map());
  const autoSaveRetryCountRef = useRef(new Map());
  const pendingRetryRef = useRef(new Map());
  const editedCatalogLineKeysRef = useRef(new Set());
  const lineEditSeqRef = useRef(new Map());
  const autoSavingProductIdsRef = useRef(new Set());
  const savedCatalogVersionsRef = useRef(new Map());
  const pricedLinesRef = useRef([]);
  const productsByCodeRef = useRef(productsByCode);
  const productsByIdRef = useRef(productsById);
  const runtimeRef = useRef(runtime);
  const lockedRef = useRef(locked);
  const pinProtectedRef = useRef(pinProtected);
  productsByCodeRef.current = productsByCode;
  productsByIdRef.current = productsById;
  runtimeRef.current = runtime;
  lockedRef.current = locked;
  pinProtectedRef.current = pinProtected;
  useEffect(() => {
    if (!pinProtected) return undefined;
    return subscribePinSession(() => setPinSessionTick((t) => t + 1));
  }, [pinProtected]);
  useEffect(() => () => {
    for (const timer of autoSaveTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    autoSaveTimersRef.current.clear();
  }, []);
  const pinLockedForAutoSave = Boolean(pinProtected && !getCachedEditPin());
  void pinSessionTick;
  const updateKeySet = (setter, key, present) => {
    if (!key) return;
    setter((prev) => {
      const has = prev.has(key);
      if (present ? has : !has) return prev;
      const next = new Set(prev);
      if (present) next.add(key);
      else next.delete(key);
      return next;
    });
  };
  const hasStuckPending = Boolean(runtime?.pending && runtime?.inFlightOperationId !== runtime.pending.id);
  const canSilentAutoSaveCatalog = ({ ignoreOpenModal = false, ignoreHoldBusy = false } = {}) => {
    if (!onQuickSaveProduct || lockedRef.current || inFlight.current || revertingStockRef.current || (!ignoreHoldBusy && holdBusyRef.current)) return false;
    const rt = runtimeRef.current;
    if ((rt?.pending && rt?.inFlightOperationId !== rt.pending.id) || rt?.connection === "unavailable") return false;
    if (!ignoreOpenModal && hasOpenModal()) return false;
    if (pinProtectedRef.current && !getCachedEditPin()) return false;
    return true;
  };
  const cancelAutoSaveTimer = (lineKey) => {
    const timer = autoSaveTimersRef.current.get(lineKey);
    if (timer) {
      window.clearTimeout(timer);
      autoSaveTimersRef.current.delete(lineKey);
    }
    updateKeySet(setPendingCatalogSaveKeys, lineKey, false);
  };
  const clearAllAutoSaveTimers = () => {
    for (const timer of autoSaveTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    autoSaveTimersRef.current.clear();
    setPendingCatalogSaveKeys((prev) => (prev.size === 0 ? prev : new Set()));
  };
  const clearLineCatalogStatus = (lineKey) => {
    if (!lineKey) return;
    cancelAutoSaveTimer(lineKey);
    autoSaveRetryCountRef.current.delete(lineKey);
    editedCatalogLineKeysRef.current.delete(lineKey);
    lineEditSeqRef.current.delete(lineKey);
    updateKeySet(setSavedCatalogKeys, lineKey, false);
    updateKeySet(setFailedCatalogKeys, lineKey, false);
  };
  const clearAllCatalogStatuses = () => {
    clearAllAutoSaveTimers();
    autoSaveRetryCountRef.current.clear();
    pendingRetryRef.current.clear();
    editedCatalogLineKeysRef.current.clear();
    lineEditSeqRef.current.clear();
    setSavedCatalogKeys((prev) => (prev.size === 0 ? prev : new Set()));
    setFailedCatalogKeys((prev) => (prev.size === 0 ? prev : new Set()));
  };
  const productFromRawRow = (fresh, fallbackMin = 0) => ({
    id: fresh.id,
    version: fresh.version,
    code: fresh.codigo,
    reference: fresh.referencia ?? "",
    altCodes: fresh.codigosAlternativos ?? [],
    name: fresh.nombre,
    category: fresh.categoria ?? "",
    stock: fresh.stock,
    minStock: fresh.stockMinimo ?? fallbackMin,
    cost: fresh.costo,
    costExact: fresh.costoExacto ?? String(fresh.costo),
    pricesExact: fresh.preciosExactos,
    prices: { p1: fresh.precio1, p2: fresh.precio2, p3: fresh.precio3 },
  });
  const flushAutoSaveCatalog = async () => {
    clearAllAutoSaveTimers();
    await autoSaveCatalogRef.current.catch(() => {});
  };
  const applyUpdatedCatalogProduct = (product, updated, options = {}) => {
    if (!updated) return;
    if (updated.id != null && updated.version != null) {
      savedCatalogVersionsRef.current.set(updated.id, updated.version);
    }
    const seqMatches =
      !options.lineKey ||
      options.expectedEditSeq === undefined ||
      (lineEditSeqRef.current.get(options.lineKey) || 0) === options.expectedEditSeq;
    if (options.lineKey && seqMatches) {
      editedCatalogLineKeysRef.current.delete(options.lineKey);
      updateKeySet(setFailedCatalogKeys, options.lineKey, false);
      if (options.markSaved !== false) {
        updateKeySet(setSavedCatalogKeys, options.lineKey, true);
      }
    }
    const nextCatalog = catalogFields(updated);
    const prevCode = String(options.previousCode ?? product?.code ?? "").trim();
    const updatedListExpr = options.preserveListPrice !== undefined
      ? options.preserveListPrice
      : updated.listPrice && evaluatePurchaseDivision(updated.listPrice).isExpression && !evaluatePurchaseDivision(updated.listPrice).error
        ? updated.listPrice.trim()
        : resolveProductListPrice(updated, formula, runtime?.databaseId).listPrice;
    const updatedCostClean = cleanPurchaseDecimal(updated.costExact ?? String(updated.cost));
    const preserveUserDraft = Boolean(options.preserveUserDraft);
    setEntry((prev) => {
      const matchesEntry =
        options.fromEntry ||
        (updated.id != null && prev.productId === updated.id) ||
        (prevCode && prev.code.trim() === prevCode) ||
        (!prev.productId && prev.code.trim() !== "" && prev.code.trim() === updated.code) ||
        (product?.altCodes || []).some((ac) => ac.toLowerCase() === prev.code.trim().toLowerCase());
      if (!matchesEntry) return prev;
      if (preserveUserDraft) {
        return {
          ...prev,
          ...nextCatalog,
        };
      }
      return {
        ...prev,
        ...nextCatalog,
        code: updated.code,
        reference: updated.reference ?? "",
        name: updated.name,
        category: updated.category,
        minStock: formatMinStockDraft(updated.minStock),
        listPrice: updatedListExpr,
        listPriceAuto: true,
        cost: updatedCostClean,
        costManual: false,
      };
    });
    setLines((prev) => {
      const next = prev.map((l) => {
        const isTargetLine = Boolean(options.lineKey && l.key === options.lineKey);
        const matchesLine =
          isTargetLine ||
          (updated.id != null && l.productId === updated.id) ||
          (prevCode && l.code.trim() === prevCode) ||
          (!l.productId && l.code.trim() !== "" && l.code.trim() === updated.code);
        if (!matchesLine) return l;
        if (preserveUserDraft) {
          const nextOverrides = { ...(l.overrides || {}) };
          for (const key of ["p1", "p2", "p3"]) {
            const savedVal = updated.pricesExact?.[key] ?? updated.prices?.[key];
            if (nextOverrides[key] !== undefined && savedVal !== undefined && sameUnitAmount(nextOverrides[key], savedVal)) {
              delete nextOverrides[key];
            }
          }
          return {
            ...l,
            ...nextCatalog,
            ...(isTargetLine && options.appliedStockQty !== undefined ? { appliedStockQty: options.appliedStockQty } : {}),
            overrides: nextOverrides,
          };
        }
        const shouldSyncAmounts = options.syncRowAmounts !== false && (!options.lineKey || isTargetLine);
        return {
          ...l,
          ...nextCatalog,
          ...(isTargetLine && options.appliedStockQty !== undefined ? { appliedStockQty: options.appliedStockQty } : {}),
          code: updated.code,
          reference: updated.reference ?? "",
          name: updated.name,
          category: updated.category,
          minStock: formatMinStockDraft(updated.minStock),
          ...(shouldSyncAmounts ? {
            listPrice: updatedListExpr,
            listPriceAuto: true,
            cost: updatedCostClean,
            costManual: false,
            overrides: {},
          } : {}),
        };
      });
      linesRef.current = next;
      return next;
    });
    setError(null);
  };
  const enqueueAutoSaveLine = (lineKey, { notify = false, ignoreOpenModal = false, ignoreHoldBusy = false } = {}) => {
    if (!lineKey) return Promise.resolve();
    cancelAutoSaveTimer(lineKey);
    const run = autoSaveCatalogRef.current.catch(() => {}).then(async () => {
      if (!canSilentAutoSaveCatalog({ ignoreOpenModal, ignoreHoldBusy })) return;
      const row = pricedLinesRef.current.find((r) => r.key === lineKey);
      if (!row || row.error || row.changed || !row.needsAutoSave) return;
      if (pendingRetryRef.current.has(lineKey)) return;
      const shouldSave = row.existing
        ? (row.stockDirty || editedCatalogLineKeysRef.current.has(lineKey))
        : editedCatalogLineKeysRef.current.has(lineKey);
      if (!shouldSave) return;
      const isNewLine = !row.existing;
      if (isNewLine && (!String(row.code ?? "").trim() || !String(row.name ?? "").trim())) return;
      const startSeq = lineEditSeqRef.current.get(lineKey) || 0;
      const latestExisting = row.existing
        ? (productsByIdRef.current.get(row.existing.id) ?? productsByCodeRef.current.get(row.code) ?? row.existing)
        : null;
      const targetQtyUnits = quantityUnits(resolvePurchaseQuantityInput(row.quantity), "la cantidad", 0.01);
      const appliedUnits = latestExisting ? appliedStockUnitsOf(row) : 0n;
      const deltaUnits = targetQtyUnits - appliedUnits;
      if (!isNewLine && !row.catalogDirty && deltaUnits === 0n) return;
      const resolvedCost = cleanPurchaseDecimal(resolvePurchaseMoneyInput(row.cost));
      const cleanMin = row.minStock !== undefined && String(row.minStock).trim() !== ""
        ? purchaseDecimal(String(row.minStock).trim())
        : String(latestExisting?.minStock ?? 0);
      const normalizedP1 = row.prices?.p1 !== undefined && String(row.prices.p1).trim() !== ""
        ? purchaseDecimal(String(row.prices.p1).trim())
        : String(latestExisting?.pricesExact?.p1 ?? latestExisting?.prices?.p1 ?? "");
      const normalizedP2 = row.prices?.p2 !== undefined && String(row.prices.p2).trim() !== ""
        ? purchaseDecimal(String(row.prices.p2).trim())
        : String(latestExisting?.pricesExact?.p2 ?? latestExisting?.prices?.p2 ?? normalizedP1);
      const rawList = String(row.listPrice ?? "").trim();
      const productId = latestExisting?.id ?? null;
      if (productId != null) autoSavingProductIdsRef.current.add(productId);
      setSavingCatalogKey(lineKey);
      try {
        await flushHeldAutoSave();
        const updated = await onQuickSaveProduct(
          latestExisting,
          {
            fromPurchase: true,
            ...(isNewLine ? {
              code: String(row.code ?? "").trim(),
              name: String(row.name ?? "").trim(),
              category: String(row.category ?? "").trim(),
              initialStock: decimalUnits(targetQtyUnits, 2),
            } : (deltaUnits !== 0n ? {
              deltaStock: decimalUnits(deltaUnits, 2),
              adjustmentReason: deltaUnits > 0n ? "Adelanto compra en curso" : "Reversión adelanto compra en curso",
            } : {})),
            reference: row.reference ?? "",
            minStock: cleanMin,
            listPrice: rawList,
            cost: resolvedCost,
            p1: normalizedP1,
            p2: normalizedP2,
          },
          { silentPin: true },
        );
        if (!updated) return;
        autoSaveRetryCountRef.current.delete(lineKey);
        const keepExpr = evaluatePurchaseDivision(rawList);
        flushSync(() => {
          applyUpdatedCatalogProduct(latestExisting, updated, {
            lineKey,
            expectedEditSeq: startSeq,
            markSaved: true,
            appliedStockQty: decimalUnits(targetQtyUnits, 2),
            previousCode: row.code,
            preserveListPrice: keepExpr.isExpression && !keepExpr.error ? rawList : undefined,
            preserveUserDraft: true,
            syncRowAmounts: false,
          });
        });
        if ((lineEditSeqRef.current.get(lineKey) || 0) !== startSeq && !autoSaveTimersRef.current.has(lineKey)) {
          scheduleAutoSaveLine(lineKey, 350, { notify: false, ignoreOpenModal, ignoreHoldBusy });
        }
        if (notify) {
          ue.success(`Guardado en catálogo · ${updated.code}`, {
            id: "purchase-catalog-autosave",
            duration: 2400,
            description: "Existencia y precios actualizados; ya disponible para la venta.",
          });
        }
      } catch (cause) {
        if (cause?.cancelled) return;
        if (cause?.code !== "PIN_REQUIRED" && cause?.code !== "PIN_INVALID") {
          if (cause?.uncertain && cause?.operationId) {
            // Nunca generar una nueva clave de idempotencia sobre una operación incierta:
            // pos-client.js reintentará la misma operación (evita duplicar deltaStock tras 503 o corte de red).
            pendingRetryRef.current.set(lineKey, {
              operationId: cause.operationId,
              retry: typeof cause.retry === "function" ? cause.retry : null,
              targetQtyUnits,
              startSeq,
              rawList,
              product: latestExisting,
              previousCode: row.code,
              fallbackMin: cleanMin,
              ignoreOpenModal,
              ignoreHoldBusy,
            });
            updateKeySet(setPendingCatalogSaveKeys, lineKey, true);
            return;
          }
          const isContention = /Otra caja está usando estos datos/i.test(cause?.message || "");
          const retries = autoSaveRetryCountRef.current.get(lineKey) || 0;
          if (isContention && retries < 1 && canSilentAutoSaveCatalog({ ignoreOpenModal, ignoreHoldBusy })) {
            autoSaveRetryCountRef.current.set(lineKey, retries + 1);
            scheduleAutoSaveLine(lineKey, 900, { notify, ignoreOpenModal, ignoreHoldBusy });
            return;
          }
          updateKeySet(setFailedCatalogKeys, lineKey, true);
          ue.warning(`Pendiente de guardar · ${row.code}`, {
            id: "purchase-catalog-autosave",
            duration: 4200,
            description: cause?.message || "Reintenta con el botón de la fila o sube la factura.",
          });
        }
      } finally {
        if (productId != null) autoSavingProductIdsRef.current.delete(productId);
        setSavingCatalogKey((prev) => (prev === lineKey ? null : prev));
      }
    });
    autoSaveCatalogRef.current = run;
    return run;
  };
  const scheduleAutoSaveLine = (lineKey, delayMs = 0, options = {}) => {
    if (!lineKey || !canSilentAutoSaveCatalog(options)) return;
    cancelAutoSaveTimer(lineKey);
    updateKeySet(setPendingCatalogSaveKeys, lineKey, true);
    const timer = window.setTimeout(() => {
      autoSaveTimersRef.current.delete(lineKey);
      updateKeySet(setPendingCatalogSaveKeys, lineKey, false);
      enqueueAutoSaveLine(lineKey, options);
    }, delayMs);
    autoSaveTimersRef.current.set(lineKey, timer);
  };
  const revertLineAdvancedStock = async (lineKey, reason = "Reversión línea retirada de compra") => {
    if (!lineKey || !onQuickSaveProduct) return { ok: true };
    cancelAutoSaveTimer(lineKey);
    await flushAutoSaveCatalog();
    const liveLine = linesRef.current.find((l) => l.key === lineKey);
    if (!liveLine) return { ok: true };
    const appliedUnits = appliedStockUnitsOf(liveLine);
    if (appliedUnits <= 0n) return { ok: true };
    const latestExisting =
      (liveLine.productId != null ? productsByIdRef.current.get(liveLine.productId) : null) ??
      productsByCodeRef.current.get(liveLine.code) ??
      null;
    if (!latestExisting) return { ok: true };
    const productId = latestExisting.id;
    autoSavingProductIdsRef.current.add(productId);
    setSavingCatalogKey(lineKey);
    try {
      await flushHeldAutoSave();
      const updated = await onQuickSaveProduct(
        latestExisting,
        {
          fromPurchase: true,
          deltaStock: decimalUnits(-appliedUnits, 2),
          adjustmentReason: reason,
        },
        { silentPin: false },
      );
      if (!updated) return { ok: false };
      if (updated.id != null && updated.version != null) {
        savedCatalogVersionsRef.current.set(updated.id, updated.version);
      }
      return { ok: true };
    } catch (cause) {
      if (cause?.cancelled) return { ok: false, cancelled: true };
      ue.error(cause?.message || `No se pudo revertir la existencia adelantada de ${liveLine.code}.`);
      return { ok: false };
    } finally {
      autoSavingProductIdsRef.current.delete(productId);
      setSavingCatalogKey((prev) => (prev === lineKey ? null : prev));
    }
  };
  const handleEditProduct = async (product, initialOverrides = null, meta = {}) => {
    if (!onEditProduct || locked) return;
    if (meta.lineKey) cancelAutoSaveTimer(meta.lineKey);
    await flushAutoSaveCatalog();
    flushHeldAutoSave().catch(() => {});
    const latestProduct = product?.id != null
      ? (productsByIdRef.current.get(product.id) ?? product)
      : product;
    const wasNew = !latestProduct;
    onEditProduct(latestProduct ?? null, (updated) => {
      applyUpdatedCatalogProduct(latestProduct ?? null, updated, {
        syncRowAmounts: true,
        ...(meta.lineKey ? { lineKey: meta.lineKey } : {}),
        ...(meta.previousCode ? { previousCode: meta.previousCode } : {}),
        ...(meta.fromEntry ? { fromEntry: true } : {}),
      });
      if (wasNew && meta.lineKey && canSilentAutoSaveCatalog({ ignoreOpenModal: true })) {
        editedCatalogLineKeysRef.current.add(meta.lineKey);
        lineEditSeqRef.current.set(meta.lineKey, (lineEditSeqRef.current.get(meta.lineKey) || 0) + 1);
        scheduleAutoSaveLine(meta.lineKey, 0, { notify: false, ignoreOpenModal: true });
      }
    }, initialOverrides);
  };
  const handleQuickSaveLine = async (line) => {
    if (!onQuickSaveProduct || !line || line.error || locked) return { ok: false };
    cancelAutoSaveTimer(line.key);
    await flushAutoSaveCatalog();
    const pendingRetry = pendingRetryRef.current.get(line.key);
    if (pendingRetry?.retry) {
      setSavingCatalogKey(line.key);
      try {
        const res = await pendingRetry.retry();
        const targetId = pendingRetry.product?.id ?? res?.result?.id;
        const fresh = res?.state?.productos?.find((p) =>
          targetId != null ? p.id === targetId : p.codigo === String(pendingRetry.previousCode ?? "").trim(),
        );
        pendingRetryRef.current.delete(line.key);
        autoSaveRetryCountRef.current.delete(line.key);
        updateKeySet(setPendingCatalogSaveKeys, line.key, false);
        if (fresh) {
          const updated = productFromRawRow(fresh, pendingRetry.fallbackMin);
          const keepExpr = evaluatePurchaseDivision(pendingRetry.rawList);
          flushSync(() => {
            applyUpdatedCatalogProduct(pendingRetry.product, updated, {
              lineKey: line.key,
              expectedEditSeq: pendingRetry.startSeq,
              markSaved: true,
              appliedStockQty: decimalUnits(pendingRetry.targetQtyUnits, 2),
              previousCode: pendingRetry.previousCode,
              preserveListPrice: keepExpr.isExpression && !keepExpr.error ? pendingRetry.rawList : undefined,
              preserveUserDraft: true,
              syncRowAmounts: false,
            });
          });
          if ((lineEditSeqRef.current.get(line.key) || 0) !== pendingRetry.startSeq && canSilentAutoSaveCatalog()) {
            scheduleAutoSaveLine(line.key, 350, { notify: false });
          }
          ue.success(`Guardado en ${updated.code}`, {
            description: "Existencia y precios confirmados sin duplicar.",
          });
        }
        return { ok: true };
      } catch (cause) {
        if (cause?.definitive) {
          pendingRetryRef.current.delete(line.key);
          updateKeySet(setPendingCatalogSaveKeys, line.key, false);
          updateKeySet(setFailedCatalogKeys, line.key, true);
        }
        ue.error(cause?.message || "No se pudo confirmar la operación pendiente.");
        return { ok: false };
      } finally {
        setSavingCatalogKey((prev) => (prev === line.key ? null : prev));
      }
    }
    const liveRow = pricedLinesRef.current.find((r) => r.key === line.key) ?? line;
    if (liveRow.error) return { ok: false };
    const isNewLine = !liveRow.existing;
    const targetQtyUnits = quantityUnits(resolvePurchaseQuantityInput(liveRow.quantity), "la cantidad", 0.01);
    const appliedUnits = liveRow.existing ? appliedStockUnitsOf(liveRow) : 0n;
    const deltaUnits = targetQtyUnits - appliedUnits;
    if (!isNewLine && !liveRow.catalogDirty && deltaUnits === 0n) return { ok: true };
    if (isNewLine && (!String(liveRow.code ?? "").trim() || !String(liveRow.name ?? "").trim())) return { ok: false };
    const existingId = liveRow.existing?.id ?? null;
    if (existingId != null) autoSavingProductIdsRef.current.add(existingId);
    setSavingCatalogKey(liveRow.key);
    try {
      await flushHeldAutoSave();
      const latestExisting = liveRow.existing
        ? (productsByIdRef.current.get(liveRow.existing.id) ?? productsByCodeRef.current.get(liveRow.code) ?? liveRow.existing)
        : null;
      const resolvedCost = cleanPurchaseDecimal(resolvePurchaseMoneyInput(liveRow.cost));
      const cleanMin = liveRow.minStock !== undefined && String(liveRow.minStock).trim() !== ""
        ? purchaseDecimal(String(liveRow.minStock).trim())
        : String(latestExisting?.minStock ?? 0);
      const normalizedP1 = liveRow.prices?.p1 !== undefined && String(liveRow.prices.p1).trim() !== ""
        ? purchaseDecimal(String(liveRow.prices.p1).trim())
        : liveRow.prices?.p1;
      const normalizedP2 = liveRow.prices?.p2 !== undefined && String(liveRow.prices.p2).trim() !== ""
        ? purchaseDecimal(String(liveRow.prices.p2).trim())
        : liveRow.prices?.p2;
      const updated = await onQuickSaveProduct(latestExisting, {
        fromPurchase: true,
        ...(isNewLine ? {
          code: String(liveRow.code ?? "").trim(),
          name: String(liveRow.name ?? "").trim(),
          category: String(liveRow.category ?? "").trim(),
          initialStock: decimalUnits(targetQtyUnits, 2),
        } : (deltaUnits !== 0n ? {
          deltaStock: decimalUnits(deltaUnits, 2),
          adjustmentReason: deltaUnits > 0n ? "Adelanto compra en curso" : "Reversión adelanto compra en curso",
        } : {})),
        reference: liveRow.reference ?? "",
        minStock: cleanMin,
        listPrice: String(liveRow.listPrice ?? "").trim(),
        cost: resolvedCost,
        p1: normalizedP1,
        p2: normalizedP2,
      });
      if (!updated) return { ok: false };
      const keepExpr = evaluatePurchaseDivision(liveRow.listPrice);
      flushSync(() => {
        applyUpdatedCatalogProduct(latestExisting, updated, {
          lineKey: liveRow.key,
          markSaved: true,
          appliedStockQty: decimalUnits(targetQtyUnits, 2),
          previousCode: liveRow.code,
          preserveListPrice: keepExpr.isExpression && !keepExpr.error ? String(liveRow.listPrice).trim() : undefined,
          syncRowAmounts: true,
        });
      });
      ue.success(isNewLine ? `Artículo ${updated.code} guardado en el catálogo` : `Guardado en ${updated.code}`, {
        description: "Existencia y precios actualizados; ya disponible para la venta.",
      });
      return { ok: true };
    } catch (cause) {
      if (cause?.cancelled) return { ok: false, cancelled: true };
      ue.error(cause?.message || "No se pudieron guardar los cambios del artículo.");
      return { ok: false };
    } finally {
      if (existingId != null) autoSavingProductIdsRef.current.delete(existingId);
      setSavingCatalogKey((prev) => (prev === liveRow.key ? null : prev));
    }
  };
  const handleQuickSaveAllDirty = async () => {
    if (!onQuickSaveProduct || locked) return;
    const dirtyKeys = pricedLinesRef.current
      .filter((r) => !r.error && !r.changed && r.needsAutoSave)
      .map((r) => r.key);
    for (const key of dirtyKeys) {
      const row = pricedLinesRef.current.find((r) => r.key === key);
      if (!row || !row.needsAutoSave || row.error) continue;
      const res = await handleQuickSaveLine(row);
      if (res?.cancelled) break;
    }
  };
  const handleQuickSaveEntry = async () => {
    if (!onQuickSaveProduct || !match || entryError || locked || savingCatalogKey) return;
    setSavingCatalogKey("entry");
    try {
      await flushHeldAutoSave();
      const resolvedCost = cleanPurchaseDecimal(resolvePurchaseMoneyInput(entry.cost));
      const cleanMin = entry.minStock !== undefined && String(entry.minStock).trim() !== ""
        ? purchaseDecimal(String(entry.minStock).trim())
        : String(match.minStock ?? 0);
      const updated = await onQuickSaveProduct(match, {
        fromPurchase: true,
        reference: entry.reference ?? "",
        minStock: cleanMin,
        listPrice: String(entry.listPrice ?? "").trim(),
        cost: resolvedCost,
        p1: match.pricesExact?.p1 ?? String(match.prices.p1),
        p2: match.pricesExact?.p2 ?? String(match.prices.p2),
      });
      if (!updated) return;
      const keepExpr = evaluatePurchaseDivision(entry.listPrice);
      applyUpdatedCatalogProduct(match, updated, {
        preserveListPrice: keepExpr.isExpression && !keepExpr.error ? String(entry.listPrice).trim() : undefined,
        syncRowAmounts: false,
      });
      ue.success(`Cambios guardados en ${updated.code}`, {
        description: "Cambios guardados en el catálogo antes de subir la factura.",
      });
    } catch (cause) {
      if (cause?.cancelled) return;
      ue.error(cause?.message || "No se pudieron guardar los cambios del artículo.");
    } finally {
      setSavingCatalogKey(null);
    }
  };

  useEffect(() => {
    if (!supplierOpen) return;
    requestAnimationFrame(() => supplierSearchRef.current?.focus());
    const onOutside = (e) => {
      if (supplierBoxRef.current && !supplierBoxRef.current.contains(e.target)) {
        setSupplierOpen(false);
      }
    };
    document.addEventListener("mousedown", onOutside);
    return () => document.removeEventListener("mousedown", onOutside);
  }, [supplierOpen]);
  const selectSupplier = (s) => {
    const nextFormula = s?.formulaId != null
      ? formulas.find(f => String(f.id) === String(s.formulaId))
      : undefined;
    setSupplierId(String(s.id));
    setDueDate(defaultDueDate(s?.creditDays, invoiceDate));
    setDueDateManual(false);
    setEntry((e) => {
      if (e.listPriceAuto && match) {
        return {
          ...e,
          listPrice: resolveProductListPrice(match, nextFormula, runtime?.databaseId).listPrice,
        };
      }
      if (!e.listPrice.trim() || e.costManual) return e;
      try {
        return { ...e, cost: purchaseCostFromList(e.listPrice, nextFormula, { directItbis: e.directItbis || evaluatePurchaseQuantity(e.quantity).directItbis }) };
      } catch {
        return e;
      }
    });
    setLines((prev) => prev.map((l) => {
      if (l.listPriceAuto) {
        const existing = productsByCode.get(l.code) ?? (l.productId != null ? productsById.get(l.productId) : undefined);
        return {
          ...l,
          listPrice: existing
            ? resolveProductListPrice(existing, nextFormula, runtime?.databaseId).listPrice
            : purchaseListFromCost(l.cost, nextFormula),
        };
      }
      if (!l.listPrice || !String(l.listPrice).trim() || l.costManual) return l;
      try {
        return { ...l, cost: purchaseCostFromList(l.listPrice, nextFormula, { directItbis: l.directItbis || evaluatePurchaseQuantity(l.quantity).directItbis }) };
      } catch {
        return l;
      }
    }));
    setSupplierOpen(false);
    setSupplierQuery("");
    setSupplierHighlight(0);
    if (runtime && !isTouchMobile()) {
      invoiceInputRef.current?.focus();
      invoiceInputRef.current?.select();
      window.requestAnimationFrame(() => {
        const active = document.activeElement;
        if (!active || active === document.body || supplierBoxRef.current?.contains(active)) {
          invoiceInputRef.current?.focus();
          invoiceInputRef.current?.select();
        }
      });
    }
  };
  const focusAfterCondition = (nextCondition = condition) => {
    if (!runtime || isTouchMobile()) return;
    window.requestAnimationFrame(() => {
      if (nextCondition === "credito" && dueDateRef.current) {
        dueDateRef.current.focus();
      } else {
        codeRef.current?.focus();
      }
    });
  };
  const onInvoiceDateChange = (nextDate) => {
    setInvoiceDate(nextDate);
    if (!dueDateManual || (nextDate && dueDate && dueDate < nextDate)) {
      setDueDate(defaultDueDate(supplier?.creditDays, nextDate));
      setDueDateManual(false);
    }
  };
  const deferredEntryCode = useDeferredValue(entry.code);
  const productResults = useMemo(() => {
    if (!productMenuOpen || !deferredEntryCode.trim()) return [];
    return searchTopProducts(products, deferredEntryCode, 20);
  }, [productMenuOpen, products, deferredEntryCode]);
  const totalProductMatches = useMemo(() => {
    if (!productMenuOpen || !deferredEntryCode.trim()) return 0;
    return countMatchingProducts(products, deferredEntryCode);
  }, [productMenuOpen, products, deferredEntryCode]);
  const existingPurchaseQuantities = useMemo(() => {
    const map = new Map();
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.productId == null) continue;
      const qty = Number(l.quantity);
      if (!Number.isFinite(qty) || qty <= 0) continue;
      map.set(l.productId, Math.round(((map.get(l.productId) ?? 0) + qty) * 100) / 100);
    }
    return map;
  }, [lines]);
  const openCatalogBrowser = (seed = entry.code.trim()) => {
    if (locked) return;
    setProductMenuOpen(false);
    setCatalogSeed(seed);
    setCatalogOpen(true);
  };
  useEffect(() => {
    if (!isOperational) return undefined;
    const onShortcut = (event) => {
      if (event.detail?.action === "open-catalog" && !locked) {
        event.preventDefault();
        openCatalogBrowser(entryCodeRef.current.trim());
      }
    };
    window.addEventListener("felix:shortcut", onShortcut);
    return () => window.removeEventListener("felix:shortcut", onShortcut);
  }, [isOperational, locked]);
  useEffect(() => {
    const clean = (initialSearch || "").trim();
    if (!clean || appliedInitialSearchRef.current === clean) return;
    const found = findProduct(clean);
    if (found) {
      appliedInitialSearchRef.current = clean;
      pickProduct(found);
    }
  }, [initialSearch, productsByCode, productsByLowerCode]);
  const quickAddFromCatalog = (product, rawQty) => {
    if (locked || !product) return false;
    let qtyUnits;
    try {
      qtyUnits = quantityUnits(purchaseDecimal(rawQty), "la cantidad", 0.01);
    } catch {
      return false;
    }
    const currentCost = product.costExact ?? String(product.cost);
    const normalizedCost = purchaseDecimal(cleanPurchaseDecimal(currentCost));
    const resolvedAutoList = resolveProductListPrice(product, formula, runtime?.databaseId);
    const autoList = resolvedAutoList.listPrice;
    const prev = linesRef.current;
    const existingIdx = prev.findIndex((l) => {
      if (!(l.productId === product.id && !l.costManual && l.listPriceAuto && l.cost === normalizedCost)) return false;
      try {
        quantityUnits(purchaseDecimal(l.quantity), "la cantidad", 0.01);
        return true;
      } catch {
        return false;
      }
    });
    let next;
    let targetKey = null;
    if (existingIdx >= 0) {
      targetKey = prev[existingIdx].key;
      next = prev.map((l, idx) => {
        if (idx !== existingIdx) return l;
        const prevUnits = quantityUnits(purchaseDecimal(l.quantity), "la cantidad", 0.01);
        const sumText = cleanPurchaseDecimal(decimalUnits(prevUnits + qtyUnits, 2));
        return { ...l, quantity: purchaseDecimal(sumText) };
      });
    } else {
      if (prev.length >= 1000) return false;
      targetKey = crypto.randomUUID();
      next = [
        ...prev,
        {
          key: targetKey,
          ...catalogFields(product),
          code: runtime ? product.code : product.code.trim().toUpperCase(),
          reference: (product.reference ?? "").trim(),
          name: product.name.trim(),
          category: product.category || "Motor",
          quantity: purchaseDecimal(cleanPurchaseDecimal(decimalUnits(qtyUnits, 2))),
          appliedStockQty: "0",
          minStock: formatMinStockDraft(product.minStock),
          listPrice: autoList ? (resolvedAutoList.isPackage ? autoList : purchaseDecimal(autoList)) : "",
          listPriceAuto: true,
          cost: normalizedCost,
          costManual: false,
          overrides: {},
        },
      ];
    }
    linesRef.current = next;
    setLines(next);
    if (targetKey) {
      editedCatalogLineKeysRef.current.add(targetKey);
      lineEditSeqRef.current.set(targetKey, (lineEditSeqRef.current.get(targetKey) || 0) + 1);
      autoSaveRetryCountRef.current.delete(targetKey);
      updateKeySet(setSavedCatalogKeys, targetKey, false);
      updateKeySet(setFailedCatalogKeys, targetKey, false);
      if (canSilentAutoSaveCatalog({ ignoreOpenModal: true })) {
        scheduleAutoSaveLine(targetKey, 0, { notify: false, ignoreOpenModal: true });
      }
    }
    return true;
  };
  const pickProduct = (product) => {
    const currentCost = product.costExact ?? String(product.cost);
    setEntry((e) => ({
      ...e,
      code: product.code,
      reference: product.reference ?? "",
      ...catalogFields(product),
      name: product.name,
      category: product.category || e.category,
      minStock: formatMinStockDraft(product.minStock),
      listPrice: resolveProductListPrice(product, formula, runtime?.databaseId).listPrice,
      listPriceAuto: true,
      cost: cleanPurchaseDecimal(currentCost),
      costManual: false,
    }));
    setProductMenuOpen(false);
    setProductHighlight(0);
    setProductSelected(false);
    qtyRef.current?.focus();
    qtyRef.current?.select();
  };
  const focusRowCell = (lineKey, field) => {
    if (!field) {
      codeRef.current?.focus();
      codeRef.current?.select();
      return;
    }
    setActiveRowKey(lineKey);
    const target = tableRef.current?.querySelector(
      `input[data-row-key="${lineKey}"][data-row-field="${field}"]`,
    );
    if (target) {
      target.focus();
      target.select();
      target.closest("tr")?.scrollIntoView({ block: "nearest" });
    }
  };
  const searchingMatches = productMenuOpen && productResults.length > 0;
  const showNewDescription = Boolean(entry.code.trim() && !match && !altCodeOwner && !searchingMatches);
  const entryQtyEval = useMemo(() => evaluatePurchaseQuantity(entry.quantity), [entry.quantity]);
  const entryListEval = useMemo(() => evaluatePurchaseMoneyExpression(entry.listPrice), [entry.listPrice]);
  const entryCostEval = useMemo(() => evaluatePurchaseMoneyExpression(entry.cost), [entry.cost]);
  const evaluate = (line, catalogPrices) => {
    let prices = {}, amounts = {}, suggested = null;
    try {
      if (line.listPrice !== undefined && String(line.listPrice).trim() !== "") {
        costUnits(resolvePurchaseMoneyInput(line.listPrice), "el precio de lista");
      }
      if (line.minStock !== undefined && String(line.minStock).trim() !== "") {
        quantityUnits(purchaseDecimal(String(line.minStock).trim()), "el mínimo");
      }
      const resolvedCost = resolvePurchaseMoneyInput(line.cost);
      const resolvedQty = resolvePurchaseQuantityInput(line.quantity);
      prices = { ...purchasePrices(resolvedCost, formula, rounding, catalogPrices), ...line.overrides };
      amounts = purchaseLineAmounts(resolvedCost, resolvedQty);
      suggested = purchaseSuggestedPrices(resolvedCost, formula, rounding);
      if (line.overrides) {
        for (const { key, label } of PURCHASE_PRICE_COLUMNS) {
          if (prices[key] === undefined || prices[key] === "") throw new Error(`Completa el precio ${label}.`);
          costUnits(purchaseDecimal(prices[key]), `el precio ${label}`);
        }
      }
      if (prices.p2 !== undefined && prices.p2 !== "") {
        prices.p3 = prices.p2;
      }
      return { prices, suggested, ...amounts };
    } catch (cause) {
      return { prices, suggested, ...amounts, error: cause.message };
    }
  };
  const entryResult = entry.cost === "" ? {} : evaluate(entry, match?.pricesExact ?? match?.prices);
  const entryError = altCodeOwner
    ? `Este código es alternativo de «${altCodeOwner.name}» (${altCodeOwner.code}). Usa el código principal.`
    : !runtime && entryResult.prices && Number(evaluatePurchaseMoneyExpression(entry.cost).exactValue || entry.cost) === 0
      ? "Indica un costo unitario mayor que cero." : entryResult.error;
  const entrySuggested = !entryError ? entryResult.suggested : null;
  const canAddLine = !locked && !entryChanged && !altCodeOwner && !entryError && entryResult.units && entry.code.trim() && entry.name.trim() && lines.length < 1000;
  const { pricedLines, linesSubtotal, total, adjustmentCents, adjustmentError, units, error: totalError } = useMemo(() => {
    const projectedStock = new Map();
    const evaluated = lines.map(line => {
      const result = evaluate(line, line.catalogPrices);
      const existing = productsByCode.get(line.code) ?? (line.productId != null ? productsById.get(line.productId) : undefined);
      const benignBump = Boolean(isOperational && !locked && isBenignCatalogVersionBump(line, existing));
      const selfSaving = Boolean(
        existing &&
        line.productId === existing.id &&
        existing.code === line.code &&
        (autoSavingProductIdsRef.current.has(existing.id) || savedCatalogVersionsRef.current.get(existing.id) === existing.version),
      );
      result.changed = Boolean(isOperational && !benignBump && !selfSaving && (catalogChanged(line, existing) || (existing && existing.code !== line.code)));
      result.benignSyncing = benignBump;
      result.canKeepValues = Boolean(
        result.changed && existing && line.productId != null && line.productId === existing.id && existing.code === line.code,
      );
      const stockBefore = projectedStock.get(line.code) ?? quantityUnits(existing?.stock ?? 0, "las existencias");
      const appliedUnits = existing ? appliedStockUnitsOf(line) : 0n;
      let catalogDirty = false;
      if (existing && !result.error) {
        const resolvedRowCost = (() => {
          try { return resolvePurchaseMoneyInput(line.cost); } catch { return ""; }
        })();
        const cleanMin = line.minStock !== undefined && String(line.minStock).trim() !== ""
          ? String(line.minStock).trim()
          : "";
        const savedPkg = readRememberedListPrice(runtimeDatabaseId, existing);
        const listEval = evaluatePurchaseDivision(line.listPrice);
        const pkgChanged = Boolean(listEval.isExpression && !listEval.error && savedPkg?.expr !== String(line.listPrice).trim());
        catalogDirty = Boolean(
          (cleanMin !== "" && !sameQuantityAmount(cleanMin, existing.minStock ?? 0)) ||
          (resolvedRowCost && !sameUnitAmount(resolvedRowCost, existing.costExact ?? existing.cost)) ||
          (result.prices?.p1 !== undefined && !sameUnitAmount(result.prices.p1, existing.pricesExact?.p1 ?? existing.prices.p1)) ||
          (result.prices?.p2 !== undefined && !sameUnitAmount(result.prices.p2, existing.pricesExact?.p2 ?? existing.prices.p2)) ||
          (String(line.reference ?? "").trim() !== String(existing.reference ?? "").trim()) ||
          pkgChanged
        );
      }
      const stockPendingDelta = result.units !== undefined ? result.units - appliedUnits : 0n;
      const stockDirty = Boolean(
        !result.error &&
        result.units !== undefined &&
        ((existing && stockPendingDelta !== 0n) || (!existing && line.code?.trim() && line.name?.trim())),
      );
      const needsAutoSave = Boolean(!result.error && !result.changed && (catalogDirty || stockDirty));
      if (result.units === undefined) {
        return { ...line, ...result, existing, stockBefore, appliedUnits, stockPendingDelta, catalogDirty, stockDirty, needsAutoSave };
      }
      const stockAfter = stockBefore + stockPendingDelta;
      projectedStock.set(line.code, stockAfter < 0n ? 0n : stockAfter);
      if (stockAfter >= 0n) {
        try {
          quantityUnits(decimalUnits(stockAfter, 2), "las existencias");
        } catch (cause) {
          result.error = cause.message;
        }
      }
      return { ...line, ...result, existing, stockBefore, stockAfter: stockAfter < 0n ? 0n : stockAfter, appliedUnits, stockPendingDelta, catalogDirty, stockDirty, needsAutoSave };
    });
    const base = purchaseTotals(evaluated);
    let adjCents = 0n;
    let adjErr = null;
    const rawAdj = String(invoiceAdjustment ?? "").trim();
    if (rawAdj && rawAdj !== "-" && rawAdj !== "+") {
      const parsedAdj = signedPurchaseMoney(rawAdj);
      if (parsedAdj === null) adjErr = "El ajuste debe ser un monto válido con hasta 2 decimales (ej. -500 o 250).";
      else adjCents = parsedAdj;
    }
    let netTotal = base.total;
    if (!adjErr && base.total !== null && adjCents !== 0n) {
      const sumCents = pricedLinesCents(evaluated) + adjCents;
      if (sumCents < 0n) {
        adjErr = "El ajuste no puede dejar el total de la compra por debajo de 0.00.";
        netTotal = null;
      } else {
        try {
          netTotal = money(sumCents);
        } catch (cause) {
          adjErr = cause.message;
          netTotal = null;
        }
      }
    }
    return {
      pricedLines: evaluated,
      linesSubtotal: base.total,
      total: netTotal,
      adjustmentCents: adjCents,
      adjustmentError: adjErr,
      units: base.units,
      error: base.error || adjErr,
    };
  }, [lines, formula, rounding, productsByCode, productsById, isOperational, runtimeDatabaseId, locked, invoiceAdjustment]);
  pricedLinesRef.current = pricedLines;
  const dirtyExistingLines = useMemo(
    () => pricedLines.filter((l) => !l.error && !l.changed && l.needsAutoSave),
    [pricedLines],
  );
  useEffect(() => {
    if (!isOperational || locked) return;
    if (entryBenignBump && match) {
      setEntry((prev) =>
        isBenignCatalogVersionBump(prev, match)
          ? { ...prev, ...catalogFields(match) }
          : prev,
      );
    }
    let anyBenign = false;
    let anyRealChanged = false;
    for (let i = 0; i < pricedLines.length; i++) {
      if (pricedLines[i].benignSyncing) anyBenign = true;
      if (pricedLines[i].changed) anyRealChanged = true;
    }
    if (!anyBenign) return;
    setLines((prev) => {
      let mutated = false;
      const next = prev.map((line) => {
        const existing = productsByCode.get(line.code) ?? (line.productId != null ? productsById.get(line.productId) : undefined);
        if (!isBenignCatalogVersionBump(line, existing)) return line;
        mutated = true;
        return { ...line, ...catalogFields(existing) };
      });
      return mutated ? next : prev;
    });
    if (!anyRealChanged && error && /cambió\./i.test(error)) {
      setError(null);
      ue.info("Se actualizó la existencia del catálogo. Puedes confirmar la compra nuevamente.");
    }
  }, [isOperational, locked, entryBenignBump, match, pricedLines, productsByCode, productsById, error]);
  function pricedLinesCents(evaluated) {
    let sum = 0n;
    for (let i = 0; i < evaluated.length; i++) {
      if (evaluated[i].cents !== undefined) sum += evaluated[i].cents;
    }
    return sum;
  }
  useEffect(() => {
    const prevCount = prevLinesCountRef.current;
    prevLinesCountRef.current = lines.length;
    if (lines.length === 0 && (invoiceAdjustment || invoiceAdjustmentNote || paperTotal)) {
      setInvoiceAdjustment("");
      setInvoiceAdjustmentNote("");
      setPaperTotal("");
    }
    if (lines.length > prevCount) {
      const scrollToBottom = () => {
        const container = linesScrollRef.current;
        if (container) container.scrollTop = container.scrollHeight;
      };
      scrollToBottom();
      const raf = window.requestAnimationFrame(scrollToBottom);
      return () => window.cancelAnimationFrame(raf);
    }
    return undefined;
  }, [lines.length]);
  const duplicateInfo = useMemo(() => analyzePurchaseDuplicates(lines), [lines]);
  const entryDuplicateMatch = useMemo(() => {
    const cleanCode = entry.code.trim().toLowerCase();
    if (!cleanCode && !match) return null;
    const key = match ? `id:${match.id}` : `code:${cleanCode}`;
    return duplicateInfo.byProductKey.get(key) ?? null;
  }, [entry.code, match, duplicateInfo]);
  const visibleLines = useMemo(() => {
    const q = normalizeFilterText(listFilter.trim());
    return pricedLines.filter((l) => {
      if (onlyDuplicates && !duplicateInfo.byLineKey.has(l.key)) return false;
      if (!q) return true;
      return (
        normalizeFilterText(l.code).includes(q) ||
        normalizeFilterText(l.reference).includes(q) ||
        normalizeFilterText(l.name).includes(q)
      );
    });
  }, [pricedLines, listFilter, onlyDuplicates, duplicateInfo]);
  useEffect(() => {
    if (onlyDuplicates && duplicateInfo.groups.length === 0) {
      setOnlyDuplicates(false);
    }
  }, [onlyDuplicates, duplicateInfo.groups.length]);
  const paperComparison = useMemo(
    () => computePaperInvoiceComparison(pricedLines, total, paperTotal),
    [pricedLines, total, paperTotal],
  );
  const moveRowFocus = (currentKey, direction, field = null) => {
    const idx = visibleLines.findIndex((row) => row.key === currentKey);
    if (idx < 0) return;
    const nextIdx = Math.max(0, Math.min(visibleLines.length - 1, idx + direction));
    const nextRow = visibleLines[nextIdx];
    if (!nextRow) return;
    setActiveRowKey(nextRow.key);
    if (field) {
      const target = tableRef.current?.querySelector(
        `input[data-row-key="${nextRow.key}"][data-row-field="${field}"]`,
      );
      if (target) {
        target.focus();
        target.select();
        target.closest("tr")?.scrollIntoView({ block: "nearest" });
        return;
      }
    }
    const rowEl = tableRef.current?.querySelector(`tr[data-row-key="${nextRow.key}"]`);
    if (rowEl instanceof HTMLElement) {
      rowEl.focus();
      rowEl.scrollIntoView({ block: "nearest" });
    }
  };
  const mergeDuplicateGroup = (group) => {
    if (!group || group.keys.length < 2 || !group.allSameCost || locked) return;
    const keySet = new Set(group.keys);
    const keepKey = group.keys[0];
    for (const k of group.keys) {
      if (k !== keepKey) clearLineCatalogStatus(k);
    }
    setLines((prev) => {
      let sumQtyUnits = 0n;
      let sumAppliedUnits = 0n;
      for (const l of prev) {
        if (!keySet.has(l.key)) continue;
        try {
          sumQtyUnits += quantityUnits(resolvePurchaseQuantityInput(l.quantity), "la cantidad", 0.01);
          sumAppliedUnits += appliedStockUnitsOf(l);
        } catch {
          return prev;
        }
      }
      const sumText = decimalUnits(sumQtyUnits, 2).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1");
      const appliedText = decimalUnits(sumAppliedUnits, 2);
      return prev
        .filter((l) => !keySet.has(l.key) || l.key === keepKey)
        .map((l) => (l.key === keepKey ? { ...l, quantity: sumText, appliedStockQty: appliedText } : l));
    });
    setActiveRowKey(keepKey);
    ue.success("Artículos duplicados combinados", {
      description: `${group.name} · ${formatNumber(group.totalQuantity)} uds. en 1 línea`,
    });
  };
  const applyPaperInvoiceAdjustment = () => {
    if (!paperComparison?.active || paperComparison.invalid || paperComparison.status === "exact" || locked) return;
    if (adjustmentError) return;
    const nextAdjCents = adjustmentCents + paperComparison.diffCents;
    if (nextAdjCents === 0n) {
      setInvoiceAdjustment("");
      setInvoiceAdjustmentNote("");
      ue.success("Ajuste retirado; factura cuadrada");
      return;
    }
    const nextAdjStr = decimalUnits(nextAdjCents, 2);
    setInvoiceAdjustment(nextAdjStr);
    if (!invoiceAdjustmentNote && paperComparison.diffCents < 0n) {
      setInvoiceAdjustmentNote("Descuento en factura");
    }
    ue.success("Diferencia ajustada en el total de la factura", {
      description: `Ajuste aplicado: ${nextAdjCents > 0n ? "+" : "−"} ${formatMoney(decimalUnits(nextAdjCents < 0n ? -nextAdjCents : nextAdjCents, 2))} → Total ${formatMoney(paperComparison.paperMoney)}`,
    });
  };
  const applyProratedCostAdjustment = () => {
    if (!paperComparison?.active || paperComparison.invalid || paperComparison.status === "exact" || locked) return;
    const result = prorateCostsAcrossLines(pricedLines, paperComparison.paperCents);
    if (!result) {
      ue.error("No se pudo repartir en costos mientras haya líneas con error o pendientes de actualizar.");
      return;
    }
    setLines((prev) =>
      prev.map((l) => {
        const nextCost = result.updates.get(l.key);
        if (!nextCost) return l;
        return { ...l, cost: nextCost, costManual: true, listPriceAuto: false };
      }),
    );
    if (result.residualCents !== 0n) {
      setInvoiceAdjustment(decimalUnits(result.residualCents, 2));
    } else {
      setInvoiceAdjustment("");
      setInvoiceAdjustmentNote("");
    }
    ue.success("Diferencia repartida en los costos", {
      description: `Se ajustaron ${result.count} ${result.count === 1 ? "artículo" : "artículos"} para cuadrar en ${formatMoney(paperComparison.paperMoney)}`,
    });
  };
  const applyPaperAdjustment = () => {
    const adj = paperComparison?.adjustment;
    if (!adj || locked) return;
    updateLine(adj.lineKey, {
      cost: adj.newCostExact,
      costManual: true,
      listPriceAuto: false,
    });
    setActiveRowKey(adj.lineKey);
    ue.success("Diferencia ajustada al centavo en 1 línea", {
      description: `${adj.lineName}: costo ${formatUnitMoney(adj.oldCost)} → ${formatUnitMoney(adj.newCostExact)}`,
    });
  };
  const invalidInvoiceDate = !/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate);
  const invalidDueDate = condition === "credito" && Boolean(dueDate && invoiceDate && dueDate < invoiceDate);
  const changedLines = useMemo(() => pricedLines.filter((line) => line.changed), [pricedLines]);
  const allChangedCanKeepValues = changedLines.length > 0 && changedLines.every((line) => line.canKeepValues);
  const keepAllChangedLineValues = () => {
    if (!allChangedCanKeepValues || locked) return;
    setLines((prev) =>
      prev.map((line) => {
        const existing = productsByCode.get(line.code) ?? (line.productId != null ? productsById.get(line.productId) : undefined);
        if (!existing || line.productId == null || line.productId !== existing.id || existing.code !== line.code) return line;
        return { ...line, ...catalogFields(existing) };
      }),
    );
    setError(null);
    ue.success("Versiones actualizadas conservando tus valores.");
  };
  const focusFirstChangedLine = () => {
    const first = changedLines[0];
    if (!first) return;
    if (listFilter) setListFilter("");
    if (onlyDuplicates) setOnlyDuplicates(false);
    setActiveRowKey(first.key);
    window.requestAnimationFrame(() => {
      const target = tableRef.current?.querySelector(`input[data-row-key="${first.key}"][data-row-field="qty"]`);
      target?.scrollIntoView({ behavior: "smooth", block: "center" });
      target?.focus();
    });
  };
  const hasInvalidLine = !!totalError || invalidInvoiceDate || invalidDueDate || pricedLines.some(line => line.error || line.changed);
  const onCodeChange = (code) => {
    const found = findProduct(code);
    const foundCost = found ? (found.costExact ?? String(found.cost)) : "";
    const resolvedInitialList = found ? resolveProductListPrice(found, formula, runtime?.databaseId).listPrice : "";
    setEntry(e => ({
      ...e, code, ...catalogFields(found),
      reference: found ? (found.reference ?? "") : match ? "" : e.reference,
      name: found ? found.name : match ? "" : e.name,
      category: found ? found.category : e.category,
      minStock: found ? formatMinStockDraft(found.minStock) : match ? "" : e.minStock,
      listPrice: found ? resolvedInitialList : match ? "" : e.listPrice,
      listPriceAuto: found ? true : match ? false : e.listPriceAuto,
      cost: found ? cleanPurchaseDecimal(foundCost) : match ? "" : e.cost,
      costManual: false,
    }));
  };
  const onEntryListPriceChange = (raw) => {
    setEntry((e) => {
      const trimmed = raw.trim();
      const parsed = evaluatePurchaseMoneyExpression(raw);
      const qtyParsed = evaluatePurchaseQuantity(e.quantity);
      const directItbis = Boolean(e.directItbis || parsed.directItbis || qtyParsed.directItbis);
      if (!trimmed) {
        return {
          ...e,
          listPrice: raw,
          listPriceAuto: false,
          costManual: false,
          directItbis,
          cost: match ? cleanPurchaseDecimal(match.costExact ?? String(match.cost)) : "",
        };
      }
      try {
        const computed = purchaseCostFromList(raw, formula, { directItbis });
        return { ...e, listPrice: raw, listPriceAuto: false, cost: computed, costManual: false, directItbis };
      } catch {
        return { ...e, listPrice: raw, listPriceAuto: false, costManual: false, directItbis };
      }
    });
  };
  const commitEntryListPrice = () => {
    setEntry((e) => {
      const trimmed = String(e.listPrice ?? "").trim();
      const parsed = evaluatePurchaseMoneyExpression(trimmed);
      if (!parsed.isExpression || parsed.error) return e;
      const preservedExpr = trimmed.replace(/\s*\/\s*/, "/");
      const directItbis = Boolean(e.directItbis || parsed.directItbis);
      try {
        const computed = purchaseCostFromList(parsed.exactValue, formula, { directItbis });
        return { ...e, listPrice: preservedExpr, listPriceAuto: false, cost: computed, costManual: false, directItbis };
      } catch {
        return { ...e, listPrice: preservedExpr, listPriceAuto: false, directItbis };
      }
    });
  };
  const commitEntryCost = () => {
    setEntry((e) => {
      const parsed = evaluatePurchaseMoneyExpression(e.cost);
      if (!parsed.isExpression || parsed.error) return e;
      if (parsed.directItbis) {
        try {
          const computed = purchaseCostFromList(parsed.exactValue, formula, { directItbis: true });
          return { ...e, cost: computed, costManual: true, listPriceAuto: false, directItbis: true };
        } catch { /* fall back to the plain value */ }
      }
      return { ...e, cost: parsed.value, costManual: true, listPriceAuto: false };
    });
  };
  const commitEntryQuantity = () => {
    setEntry((e) => {
      const parsed = evaluatePurchaseQuantity(e.quantity);
      if (!parsed.isExpression || parsed.error) return e;
      const directItbis = Boolean(e.directItbis || parsed.directItbis);
      const next = { ...e, quantity: parsed.value, directItbis };
      if (directItbis && String(e.listPrice ?? "").trim()) {
        try {
          next.cost = purchaseCostFromList(e.listPrice, formula, { directItbis: true });
          next.costManual = false;
        } catch { /* keep current cost */ }
      }
      return next;
    });
  };
  const onLineListPriceChange = (lineKey, raw) => {
    const trimmed = raw.trim();
    const line = linesRef.current.find((l) => l.key === lineKey);
    const parsed = evaluatePurchaseMoneyExpression(raw);
    const qtyParsed = evaluatePurchaseQuantity(line?.quantity);
    const directItbis = Boolean(line?.directItbis || parsed.directItbis || qtyParsed.directItbis);
    if (!trimmed) {
      updateLine(lineKey, { listPrice: raw, listPriceAuto: false, costManual: false, directItbis });
      return;
    }
    try {
      const computed = purchaseCostFromList(raw, formula, { directItbis });
      updateLine(lineKey, { listPrice: raw, listPriceAuto: false, cost: computed, costManual: false, directItbis });
    } catch {
      updateLine(lineKey, { listPrice: raw, listPriceAuto: false, costManual: false, directItbis });
    }
  };
  const commitLineExpression = (lineKey, field, raw) => {
    const line = linesRef.current.find((l) => l.key === lineKey);
    if (field === "qty") {
      const parsed = evaluatePurchaseQuantity(raw);
      if (parsed.isExpression && !parsed.error) {
        const directItbis = Boolean(line?.directItbis || parsed.directItbis);
        const patch = { quantity: parsed.value, directItbis };
        if (directItbis && String(line?.listPrice ?? "").trim()) {
          try {
            patch.cost = purchaseCostFromList(line.listPrice, formula, { directItbis: true });
            patch.costManual = false;
          } catch { /* keep current cost */ }
        }
        updateLine(lineKey, patch);
      }
    } else if (field === "list") {
      const trimmed = String(raw ?? "").trim();
      const parsed = evaluatePurchaseMoneyExpression(trimmed);
      if (parsed.isExpression && !parsed.error) {
        const preservedExpr = trimmed.replace(/\s*\/\s*/, "/");
        const directItbis = Boolean(line?.directItbis || parsed.directItbis);
        try {
          const computed = purchaseCostFromList(parsed.exactValue, formula, { directItbis });
          updateLine(lineKey, { listPrice: preservedExpr, listPriceAuto: false, cost: computed, costManual: false, directItbis });
        } catch {
          updateLine(lineKey, { listPrice: preservedExpr, listPriceAuto: false, directItbis });
        }
      }
    } else if (field === "cost") {
      const parsed = evaluatePurchaseMoneyExpression(raw);
      if (parsed.isExpression && !parsed.error) {
        if (parsed.directItbis) {
          try {
            const computed = purchaseCostFromList(parsed.exactValue, formula, { directItbis: true });
            updateLine(lineKey, { cost: computed, costManual: true, listPriceAuto: false, directItbis: true });
            return;
          } catch { /* fall back to the plain value */ }
        }
        updateLine(lineKey, { cost: parsed.value, costManual: true, listPriceAuto: false });
      }
    }
  };
  const addLine = () => {
    if (!canAddLine || !entryCodeRef.current.trim()) return;
    const resolvedQty = resolvePurchaseQuantityInput(entry.quantity);
    const resolvedCost = cleanPurchaseDecimal(resolvePurchaseMoneyInput(entry.cost));
    const trimmedList = entry.listPrice.trim();
    const listEval = evaluatePurchaseDivision(trimmedList);
    const resolvedList = !trimmedList
      ? ""
      : listEval.isExpression && !listEval.error
        ? trimmedList.replace(/\s*\/\s*/, "/")
        : cleanPurchaseDecimal(resolvePurchaseMoneyInput(trimmedList));
    const newKey = crypto.randomUUID();
    const existingDup = entryDuplicateMatch;
    const resolvedDirectItbis = Boolean(entry.directItbis || entryQtyEval.directItbis || entryListEval.directItbis);
    const existingMatch = match;
    // Each receipt line keeps its own unit cost and rounded subtotal.
    setLines(prev => [...prev, {
      key: newKey, ...catalogFields(match), code: runtime ? (existingMatch ? entry.code : entry.code.trim()) : entry.code.trim().toUpperCase(),
      reference: entry.reference.trim(),
      name: entry.name.trim(), category: entry.category, quantity: resolvedQty,
      appliedStockQty: "0",
      minStock: String(entry.minStock ?? "").trim(),
      listPrice: resolvedList,
      listPriceAuto: entry.listPriceAuto,
      cost: resolvedCost,
      costManual: entry.costManual,
      directItbis: resolvedDirectItbis,
      overrides: {},
    }]);
    setActiveRowKey(newKey);
    if (existingMatch) {
      editedCatalogLineKeysRef.current.add(newKey);
      lineEditSeqRef.current.set(newKey, 1);
      if (canSilentAutoSaveCatalog()) {
        scheduleAutoSaveLine(newKey, 0, { notify: false });
      }
    }
    if (existingDup) {
      const totalAfter = Math.round((existingDup.totalQuantity + (Number(resolvedQty) || 0)) * 100) / 100;
      ue.warning(`Artículo repetido (×${existingDup.count + 1})`, {
        description: `${entry.name.trim()} ya estaba en la compra · acumulado: ${formatNumber(totalAfter)} uds.`,
      });
    }
    setEntry(EMPTY_ENTRY);
    entryCodeRef.current = "";
    suppressCodeEnterUntilRef.current = Date.now() + 350;
    setProductMenuOpen(false);
    setProductSelected(false);
    setProductHighlight(0);
    codeRef.current?.focus();
  };
  const updateLine = (key, patch, options = {}) => {
    const touchesSyncedField =
      Object.hasOwn(patch, "quantity") ||
      Object.hasOwn(patch, "minStock") ||
      Object.hasOwn(patch, "listPrice") ||
      Object.hasOwn(patch, "cost") ||
      Object.hasOwn(patch, "overrides") ||
      Object.hasOwn(patch, "reference");
    if (touchesSyncedField && !options.skipAutoSave) {
      editedCatalogLineKeysRef.current.add(key);
      lineEditSeqRef.current.set(key, (lineEditSeqRef.current.get(key) || 0) + 1);
      autoSaveRetryCountRef.current.delete(key);
      updateKeySet(setSavedCatalogKeys, key, false);
      updateKeySet(setFailedCatalogKeys, key, false);
    }
    setLines((prev) =>
      prev.map((l) =>
        l.key === key
          ? {
              ...l,
              ...patch,
            }
          : l,
      ),
    );
    if (touchesSyncedField && !options.skipAutoSave && canSilentAutoSaveCatalog()) {
      scheduleAutoSaveLine(key, 750, { notify: false });
    }
  };
  const buildHeldPayload = (labelOverride = undefined) => {
    if (!linesRef.current.length) return null;
    const mappedItems = [];
    for (const line of linesRef.current) {
      const qty = normalizeHeldQtyDraft(line.quantity);
      if (qty === null) return null;
      const liveProd = (line.productId != null ? productsById.get(line.productId) : null) ??
        (line.code ? productsByCode.get(line.code) : null);
      mappedItems.push({
        productId: liveProd?.id ?? null,
        code: String(line.code ?? "").trim().slice(0, 200),
        reference: String(line.reference ?? "").trim().slice(0, 200),
        name: String(line.name ?? "").trim().slice(0, 2000),
        category: String(line.category ?? "").trim().slice(0, 200),
        quantity: qty,
        appliedStockQty: Number(decimalUnits(appliedStockUnitsOf(line), 2)),
        listPrice: normalizeHeldListPriceDraft(line.listPrice),
        listPriceAuto: Boolean(line.listPriceAuto),
        cost: normalizeHeldMoneyDraft(line.cost),
        costManual: Boolean(line.costManual),
        price1: normalizeHeldMoneyDraft(line.overrides?.p1 ?? ""),
        price2: normalizeHeldMoneyDraft(line.overrides?.p2 ?? ""),
        price3: normalizeHeldMoneyDraft(line.overrides?.p3 ?? ""),
      });
    }
    const cleanSupId = supplier ? supplier.id : null;
    const cleanInvoice = invoice.trim().slice(0, 200);
    const cleanDate = /^\d{4}-\d{2}-\d{2}$/.test(invoiceDate || "") ? invoiceDate : null;
    const cleanDue = condition === "credito" && /^\d{4}-\d{2}-\d{2}$/.test(dueDate || "") ? dueDate : null;
    const fallbackLabel = [supplier?.name, cleanInvoice].filter(Boolean).join(" · ") || "Compra en espera";
    const resolvedLabel = (typeof labelOverride === "string" ? labelOverride.trim() : activeHoldLabel.trim()) || fallbackLabel;
    return {
      label: resolvedLabel.slice(0, 200),
      supplierId: cleanSupId,
      invoice: cleanInvoice,
      invoiceDate: cleanDate,
      condition: condition === "contado" ? "contado" : "credito",
      dueDate: cleanDue,
      paperTotal: normalizeHeldMoneyDraft(paperTotal),
      invoiceAdjustment: normalizeHeldMoneyDraft(invoiceAdjustment, true),
      invoiceAdjustmentNote: invoiceAdjustmentNote.trim().slice(0, 200),
      items: mappedItems,
    };
  };
  const flushHeldAutoSave = async () => {
    if (autoSaveTimerRef.current) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    if (autoSavePromiseRef.current) {
      await autoSavePromiseRef.current.catch(() => {});
    }
  };
  const clearFormAfterHoldOrSubmit = (keepSupplier = false) => {
    const today = businessTodayIso();
    clearAllCatalogStatuses();
    setLines([]);
    setEntry(EMPTY_ENTRY);
    setListFilter("");
    setOnlyDuplicates(false);
    setActiveRowKey(null);
    setPaperTotal("");
    setInvoiceAdjustment("");
    setInvoiceAdjustmentNote("");
    if (!keepSupplier) setSupplierId("");
    setInvoice("");
    setInvoiceDate(today);
    setCondition("credito");
    setDueDate(defaultDueDate(keepSupplier ? supplier?.creditDays : null, today));
    setDueDateManual(false);
    setActiveHoldId(null);
    setActiveHoldVersion(null);
    setActiveHoldLabel("");
    setHoldSyncState("idle");
    setHoldLastSavedAt(null);
    setTried(false);
    setRetryInput(null);
    setError(null);
    pendingDraftWriteRef.current = null;
    clearPurchaseDraft(runtime?.databaseId);
  };

  const catalogAutoSaveBusy = Boolean(
    savingCatalogKey !== null ||
    pendingCatalogSaveKeys.size > 0 ||
    pendingRetryRef.current.size > 0 ||
    revertingStock ||
    pricedLines.some((l) => !l.error && !l.changed && l.units !== undefined && l.appliedUnits > l.units)
  );

  // Sincronizar resultados recuperados automáticamente por pos-client.js (misma Idempotency-Key)
  // para actualizar appliedStockQty una sola vez y evitar duplicar deltaStock.
  const justResolvedKeysRef = useRef(new Set());
  useEffect(() => {
    const res = runtime?.resolution;
    if (!res?.operationId || pendingRetryRef.current.size === 0) return;
    for (const [lineKey, entry] of pendingRetryRef.current.entries()) {
      if (entry.operationId !== res.operationId) continue;
      pendingRetryRef.current.delete(lineKey);
      updateKeySet(setPendingCatalogSaveKeys, lineKey, false);
      if (res.error) {
        updateKeySet(setFailedCatalogKeys, lineKey, true);
        ue.warning(`Pendiente de guardar · ${entry.previousCode}`, {
          id: "purchase-catalog-autosave",
          duration: 4200,
          description: res.error,
        });
        continue;
      }
      autoSaveRetryCountRef.current.delete(lineKey);
      const targetId = entry.product?.id ?? res.snapshot?.result?.id;
      const fresh = res.snapshot?.state?.productos?.find((p) =>
        targetId != null ? p.id === targetId : p.codigo === String(entry.previousCode ?? "").trim(),
      );
      if (fresh) {
        justResolvedKeysRef.current.add(lineKey);
        const updated = productFromRawRow(fresh, entry.fallbackMin);
        const keepExpr = evaluatePurchaseDivision(entry.rawList);
        applyUpdatedCatalogProduct(entry.product, updated, {
          lineKey,
          expectedEditSeq: entry.startSeq,
          markSaved: true,
          appliedStockQty: decimalUnits(entry.targetQtyUnits, 2),
          previousCode: entry.previousCode,
          preserveListPrice: keepExpr.isExpression && !keepExpr.error ? entry.rawList : undefined,
          preserveUserDraft: true,
          syncRowAmounts: false,
        });
        if ((lineEditSeqRef.current.get(lineKey) || 0) !== entry.startSeq && !autoSaveTimersRef.current.has(lineKey)) {
          scheduleAutoSaveLine(lineKey, 350, {
            notify: false,
            ignoreOpenModal: entry.ignoreOpenModal,
            ignoreHoldBusy: entry.ignoreHoldBusy,
          });
        }
      }
    }
  }, [runtime?.resolution]);

  // Si pos-client.js detuvo la recuperación automática, mostrar el botón de reintento en la fila.
  useEffect(() => {
    const issue = runtime?.recoveryIssue;
    if (!issue?.operationId || pendingRetryRef.current.size === 0) return;
    for (const [lineKey, entry] of pendingRetryRef.current.entries()) {
      if (entry.operationId !== issue.operationId) continue;
      updateKeySet(setPendingCatalogSaveKeys, lineKey, false);
      updateKeySet(setFailedCatalogKeys, lineKey, true);
    }
  }, [runtime?.recoveryIssue]);

  // Limpiar reintentos fallidos al reconectar o cambiar de compra en espera.
  useEffect(() => {
    lastFailedAutoSaveRef.current = null;
    if (runtime?.connection === "connected") {
      autoSaveRetryCountRef.current.clear();
      setFailedCatalogKeys((prev) => (prev.size === 0 ? prev : new Set()));
    }
  }, [activeHoldId, runtime?.connection]);

  // Watchdog: retoma líneas pendientes de autoguardado tras desbloquear PIN,
  // reconectar o completar una edición hecha mientras otro guardado estaba en vuelo.
  useEffect(() => {
    const skipThisCycle = justResolvedKeysRef.current;
    justResolvedKeysRef.current = new Set();
    if (!canSilentAutoSaveCatalog()) return undefined;
    for (const l of pricedLines) {
      if (l.error || l.changed || !l.needsAutoSave) continue;
      if (skipThisCycle.has(l.key)) continue;
      if (savingCatalogKey === l.key) continue;
      if (failedCatalogKeys.has(l.key)) continue;
      if (pendingRetryRef.current.has(l.key)) continue;
      if (autoSaveTimersRef.current.has(l.key)) continue;
      const shouldSave = l.existing
        ? (l.stockDirty || editedCatalogLineKeysRef.current.has(l.key))
        : editedCatalogLineKeysRef.current.has(l.key);
      if (!shouldSave) continue;
      scheduleAutoSaveLine(l.key, 150, { notify: false });
    }
    return undefined;
  }, [
    pricedLines,
    savingCatalogKey,
    pendingCatalogSaveKeys,
    failedCatalogKeys,
    pinSessionTick,
    revertingStock,
    runtime?.connection,
    runtime?.pending,
    runtime?.inFlightOperationId,
    runtime?.resolution,
    locked,
    holdBusy,
  ]);

  // Guardado automático inmediato en compras en espera: al agregar o editar artículos
  // en una compra retomada, se graba al instante antes de presionar F11.
  useEffect(() => {
    if (autoSaveTimerRef.current) {
      window.clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    if (!saveHeldPurchase || !activeHoldId || !lines.length) {
      setHoldSyncState("idle");
      setHoldLastSavedAt(null);
      return undefined;
    }
    if (
      locked ||
      sending ||
      inFlight.current ||
      holdBusyRef.current ||
      catalogAutoSaveBusy ||
      runtime?.busy ||
      !runtime?.databaseId ||
      runtime?.pending ||
      runtime?.connection === "unavailable" ||
      runtime?.desktop?.connection === "conflict"
    ) {
      return undefined;
    }
    const liveHold = heldPurchases.find((h) => h.id === activeHoldId);
    if (!liveHold) {
      setHoldSyncState("idle");
      return undefined;
    }
    if (liveHold.version !== activeHoldVersionRef.current) {
      activeHoldVersionRef.current = liveHold.version;
      setActiveHoldVersion(liveHold.version);
    }
    const payload = buildHeldPayload(activeHoldLabel || liveHold.label);
    if (!payload) return undefined;
    const differs =
      liveHold.label !== payload.label ||
      (liveHold.supplierId ?? null) !== (payload.supplierId ?? null) ||
      (liveHold.invoice ?? "") !== payload.invoice ||
      (liveHold.invoiceDate ?? null) !== payload.invoiceDate ||
      (liveHold.condition || "credito") !== payload.condition ||
      (liveHold.dueDate ?? null) !== payload.dueDate ||
      (liveHold.paperTotal ?? "") !== payload.paperTotal ||
      (liveHold.invoiceAdjustment ?? "") !== payload.invoiceAdjustment ||
      (liveHold.invoiceAdjustmentNote ?? "") !== payload.invoiceAdjustmentNote ||
      !sameHeldPurchaseItems(liveHold.items, payload.items);

    if (!differs) {
      lastFailedAutoSaveRef.current = null;
      setHoldSyncState("saved");
      setHoldLastSavedAt(liveHold.updatedAt || liveHold.createdAt || null);
      return undefined;
    }
    const attemptSignature = JSON.stringify({ id: liveHold.id, version: liveHold.version, ...payload });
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
      if (cancelled || locked || sending || inFlight.current || holdBusyRef.current) return;
      const latestHold = heldPurchasesRef.current.find((h) => h.id === activeHoldId);
      if (!latestHold) return;
      const run = saveHeldPurchase({
        databaseId: runtime.databaseId,
        id: latestHold.id,
        version: latestHold.version,
        ...payload,
      })
        .then((res) => {
          lastFailedAutoSaveRef.current = null;
          const updated = res?.state?.comprasEspera?.find((h) => h.id === latestHold.id);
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
    saveHeldPurchase,
    activeHoldId,
    activeHoldLabel,
    lines,
    supplier?.id,
    supplier?.name,
    invoice,
    invoiceDate,
    condition,
    dueDate,
    paperTotal,
    invoiceAdjustment,
    invoiceAdjustmentNote,
    heldPurchases,
    locked,
    sending,
    holdBusy,
    catalogAutoSaveBusy,
    runtime?.databaseId,
    runtime?.pending,
    runtime?.busy,
    runtime?.connection,
  ]);

  const holdCurrentPurchase = async (customLabel) => {
    if (!saveHeldPurchase || locked || inFlight.current || holdBusyRef.current || !runtime?.databaseId) return false;
    clearAllAutoSaveTimers();
    if (canSilentAutoSaveCatalog({ ignoreOpenModal: true })) {
      for (const row of pricedLinesRef.current) {
        const shouldSave = row.existing
          ? (row.stockDirty || editedCatalogLineKeysRef.current.has(row.key))
          : editedCatalogLineKeysRef.current.has(row.key);
        if (!row.error && !row.changed && row.needsAutoSave && shouldSave) {
          enqueueAutoSaveLine(row.key, { notify: false, ignoreOpenModal: true });
        }
      }
      await flushAutoSaveCatalog();
    }
    await flushHeldAutoSave();
    const payload = buildHeldPayload(typeof customLabel === "string" && customLabel.trim() ? customLabel.trim() : undefined);
    if (!payload) {
      ue.error("Revisa las cantidades de los artículos antes de poner la compra en espera.");
      return false;
    }
    const existingHold = activeHoldId != null ? heldPurchasesRef.current.find((h) => h.id === activeHoldId) : null;
    const latestVersion = existingHold ? Math.max(existingHold.version, activeHoldVersionRef.current ?? 0) : null;
    const alreadySynced = Boolean(
      existingHold &&
      existingHold.label === payload.label &&
      (existingHold.supplierId ?? null) === (payload.supplierId ?? null) &&
      (existingHold.invoice ?? "") === payload.invoice &&
      (existingHold.invoiceDate ?? null) === payload.invoiceDate &&
      (existingHold.condition || "credito") === payload.condition &&
      (existingHold.dueDate ?? null) === payload.dueDate &&
      (existingHold.paperTotal ?? "") === payload.paperTotal &&
      (existingHold.invoiceAdjustment ?? "") === payload.invoiceAdjustment &&
      (existingHold.invoiceAdjustmentNote ?? "") === payload.invoiceAdjustmentNote &&
      sameHeldPurchaseItems(existingHold.items, payload.items),
    );
    if (alreadySynced) {
      clearFormAfterHoldOrSubmit(false);
      ue.success("Compra puesta en espera", {
        description: `${payload.label} · ${payload.items.length} ${payload.items.length === 1 ? "línea" : "líneas"}`,
      });
      return true;
    }
    holdBusyRef.current = true;
    setHoldBusy(true);
    try {
      await saveHeldPurchase({
        databaseId: runtime.databaseId,
        id: existingHold ? existingHold.id : crypto.randomUUID(),
        ...(existingHold ? { version: latestVersion } : {}),
        ...payload,
      });
      clearFormAfterHoldOrSubmit(false);
      ue.success("Compra puesta en espera", {
        description: `${payload.label} · ${payload.items.length} ${payload.items.length === 1 ? "línea" : "líneas"}`,
      });
      return true;
    } catch (cause) {
      ue.error(cause?.message || "No se pudo poner la compra en espera.");
      return false;
    } finally {
      holdBusyRef.current = false;
      setHoldBusy(false);
    }
  };

  const resumeHeldPurchase = async (holdId) => {
    if (!saveHeldPurchase || locked || inFlight.current || holdBusyRef.current || !runtime?.databaseId) return false;
    await flushHeldAutoSave();
    const entryHold = heldPurchasesRef.current.find((h) => h.id === holdId);
    if (!entryHold) return false;
    let stashedPrevious = false;
    if (linesRef.current.length > 0 && activeHoldId !== entryHold.id) {
      const currentPayload = buildHeldPayload();
      if (currentPayload) {
        const currentHold = activeHoldId != null ? heldPurchasesRef.current.find((h) => h.id === activeHoldId) : null;
        const latestVersion = currentHold ? Math.max(currentHold.version, activeHoldVersionRef.current ?? 0) : null;
        const alreadySynced = Boolean(
          currentHold &&
          currentHold.label === currentPayload.label &&
          (currentHold.supplierId ?? null) === (currentPayload.supplierId ?? null) &&
          (currentHold.invoice ?? "") === currentPayload.invoice &&
          (currentHold.invoiceDate ?? null) === currentPayload.invoiceDate &&
          (currentHold.condition || "credito") === currentPayload.condition &&
          (currentHold.dueDate ?? null) === currentPayload.dueDate &&
          (currentHold.paperTotal ?? "") === currentPayload.paperTotal &&
          (currentHold.invoiceAdjustment ?? "") === currentPayload.invoiceAdjustment &&
          (currentHold.invoiceAdjustmentNote ?? "") === currentPayload.invoiceAdjustmentNote &&
          sameHeldPurchaseItems(currentHold.items, currentPayload.items),
        );
        if (alreadySynced) {
          stashedPrevious = true;
        } else {
          holdBusyRef.current = true;
          setHoldBusy(true);
          try {
            await saveHeldPurchase({
              databaseId: runtime.databaseId,
              id: currentHold ? currentHold.id : crypto.randomUUID(),
              ...(currentHold ? { version: latestVersion } : {}),
              ...currentPayload,
            });
            stashedPrevious = true;
          } catch (cause) {
            ue.error(cause?.message || "No se pudo guardar la compra actual en espera.");
            return false;
          } finally {
            holdBusyRef.current = false;
            setHoldBusy(false);
          }
        }
      }
    }
    const nextSupplier = entryHold.supplierId != null
      ? suppliers.find((s) => s.id === entryHold.supplierId)
      : undefined;
    const restoredLines = (entryHold.items || []).map((item) => {
      const liveProd = (item.productId != null ? productsById.get(item.productId) : null) ??
        (item.code ? productsByCode.get(item.code) : null);
      const qtyText = String(item.quantity).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1");
      const overrides = {};
      if (item.price1) overrides.p1 = item.price1;
      if (item.price2) overrides.p2 = item.price2;
      if (item.price3) overrides.p3 = item.price3;
      const appliedQty = Number(item.appliedStockQty ?? 0) || 0;
      return {
        key: crypto.randomUUID(),
        ...catalogFields(liveProd),
        code: item.code || liveProd?.code || "",
        reference: item.reference ?? liveProd?.reference ?? "",
        name: item.name || liveProd?.name || "",
        category: item.category || liveProd?.category || "Motor",
        quantity: qtyText,
        appliedStockQty: appliedQty > 0 ? appliedQty.toFixed(2) : "0",
        minStock: formatMinStockDraft(liveProd?.minStock),
        listPrice: item.listPrice ?? "",
        listPriceAuto: Boolean(item.listPriceAuto),
        cost: item.cost ?? "",
        costManual: Boolean(item.costManual),
        overrides,
      };
    });
    const nextInvoiceDate = entryHold.invoiceDate || businessTodayIso();
    const nextCondition = entryHold.condition === "contado" ? "contado" : "credito";
    setSupplierId(nextSupplier ? String(nextSupplier.id) : "");
    setInvoice(entryHold.invoice || "");
    setInvoiceDate(nextInvoiceDate);
    setCondition(nextCondition);
    setDueDate(entryHold.dueDate || defaultDueDate(nextSupplier?.creditDays, nextInvoiceDate));
    setDueDateManual(Boolean(entryHold.dueDate));
    setPaperTotal(entryHold.paperTotal || "");
    setInvoiceAdjustment(entryHold.invoiceAdjustment || "");
    setInvoiceAdjustmentNote(entryHold.invoiceAdjustmentNote || "");
    setEntry(EMPTY_ENTRY);
    clearAllCatalogStatuses();
    linesRef.current = restoredLines;
    setLines(restoredLines);
    setListFilter("");
    setOnlyDuplicates(false);
    setActiveRowKey(null);
    setActiveHoldId(entryHold.id);
    setActiveHoldVersion(entryHold.version);
    activeHoldVersionRef.current = entryHold.version;
    setActiveHoldLabel(entryHold.label || "");
    setHoldSyncState("saved");
    setHoldLastSavedAt(entryHold.updatedAt || entryHold.createdAt || null);
    setError(null);
    setTried(false);
    const resumedName = entryHold.label || [entryHold.supplierName, entryHold.invoice].filter(Boolean).join(" · ") || "Compra";
    if (stashedPrevious) ue.success(`Retomada: ${resumedName}`, { description: "Tu compra anterior se guardó en espera." });
    else ue.success(`Retomada: ${resumedName}`);
    return true;
  };

  const renameHeldPurchase = async (holdId, nextLabel) => {
    if (!saveHeldPurchase || locked || inFlight.current || holdBusyRef.current || !runtime?.databaseId) return false;
    await flushHeldAutoSave();
    const clean = typeof nextLabel === "string" ? nextLabel.trim() : "";
    if (!clean) return false;
    const entryHold = heldPurchasesRef.current.find((h) => h.id === holdId);
    if (!entryHold) return false;
    holdBusyRef.current = true;
    setHoldBusy(true);
    try {
      const liveVersion = entryHold.id === activeHoldId
        ? Math.max(entryHold.version, activeHoldVersionRef.current ?? 0)
        : entryHold.version;
      await saveHeldPurchase({
        databaseId: runtime.databaseId,
        id: entryHold.id,
        version: liveVersion,
        label: clean,
      });
      if (activeHoldId === entryHold.id) {
        setActiveHoldLabel(clean);
        setActiveHoldVersion(liveVersion + 1);
        activeHoldVersionRef.current = liveVersion + 1;
      }
      return true;
    } catch (cause) {
      ue.error(cause?.message || "No se pudo renombrar la compra en espera.");
      return false;
    } finally {
      holdBusyRef.current = false;
      setHoldBusy(false);
    }
  };

  const removeHeldPurchase = async (holdId) => {
    if (!deleteHeldPurchase || locked || inFlight.current || holdBusyRef.current || !runtime?.databaseId) return false;
    await flushHeldAutoSave();
    const entryHold = heldPurchasesRef.current.find((h) => h.id === holdId);
    if (!entryHold) return false;
    holdBusyRef.current = true;
    setHoldBusy(true);
    try {
      const liveVersion = entryHold.id === activeHoldId
        ? Math.max(entryHold.version, activeHoldVersionRef.current ?? 0)
        : entryHold.version;
      await deleteHeldPurchase({
        databaseId: runtime.databaseId,
        id: entryHold.id,
        version: liveVersion,
      });
      if (activeHoldId === entryHold.id) {
        clearFormAfterHoldOrSubmit(false);
      }
      return true;
    } catch (cause) {
      ue.error(cause?.message || "No se pudo eliminar la compra en espera.");
      return false;
    } finally {
      holdBusyRef.current = false;
      setHoldBusy(false);
    }
  };

  const submit = async () => {
    if (inFlight.current || databaseChanged) return;
    setTried(true);
    if (!retryInput && (!supplier || (runtime && !invoice.trim()) || !lines.length || hasInvalidLine)) return;
    setError(null);
    inFlight.current = true;
    setSending(true);
    let input = retryInput;
    try {
      await flushAutoSaveCatalog();
      await flushHeldAutoSave();
      const liveHold = activeHoldId != null ? heldPurchasesRef.current.find((h) => h.id === activeHoldId) : null;
      const liveHoldVersion = liveHold ? Math.max(liveHold.version, activeHoldVersionRef.current ?? 0) : null;
      const liveLines = pricedLinesRef.current.length ? pricedLinesRef.current : pricedLines;
      if (!input) {
        input = {
          databaseId, supplierId: supplier.id, supplierInvoice: invoice.trim(), date: invoiceDate, formulaId: formula?.id, condition,
          dueDate: condition === "credito" ? dueDate || null : null,
          ...(liveHold ? { heldPurchaseId: liveHold.id, heldPurchaseVersion: liveHoldVersion } : {}),
          ...(adjustmentCents !== 0n ? {
            adjustment: decimalUnits(adjustmentCents, 2),
            adjustmentNote: invoiceAdjustmentNote.trim(),
          } : {}),
          lines: liveLines.map(l => {
            const cleanQty = resolvePurchaseQuantityInput(l.quantity);
            const cleanCost = resolvePurchaseMoneyInput(l.cost);
            const cleanMin = l.minStock !== undefined && l.minStock !== null ? String(l.minStock).trim() : "";
            const freshProd = (l.productId != null ? productsByIdRef.current.get(l.productId) : null) ?? productsByCodeRef.current.get(l.code);
            const appliedRaw = appliedStockUnitsOf(l);
            const resolvedProductId = l.productId ?? (freshProd && (appliedRaw > 0n || savedCatalogVersionsRef.current.has(freshProd.id)) ? freshProd.id : null);
            const knownSelfVersion = freshProd && savedCatalogVersionsRef.current.get(freshProd.id) === freshProd.version;
            const safeProductVersion = resolvedProductId === null
              ? null
              : (freshProd && (l.productId == null || l.benignSyncing || knownSelfVersion || (l.productId === freshProd.id && !l.changed))
                  ? freshProd.version
                  : l.productVersion);
            const appliedUnits = (l.existing || resolvedProductId != null) ? appliedRaw : 0n;
            const appliedStr = appliedUnits > 0n ? decimalUnits(appliedUnits, 2) : "0";
            const resolvedCode = resolvedProductId === null ? String(l.code ?? "").trim() : l.code;
            return {
              productId: resolvedProductId, productVersion: safeProductVersion, code: resolvedCode, reference: l.reference ?? "", name: l.name, category: l.category,
              quantity: runtime ? cleanQty : Number(cleanQty),
              ...(appliedUnits > 0n ? { appliedStockQty: appliedStr } : {}),
              ...(cleanMin !== "" ? { minStock: runtime ? purchaseDecimal(cleanMin) : Number(purchaseDecimal(cleanMin)) } : {}),
              cost: runtime ? cleanCost : Number(cleanCost),
              prices: runtime
                ? { p1: l.prices.p1, p2: l.prices.p2, p3: l.prices.p2 }
                : { p1: Number(l.prices.p1), p2: Number(l.prices.p2), p3: Number(l.prices.p2) },
            };
          }),
        };
      }
      const listSnapshot = liveLines.map((l) => ({
        productId: l.productId ?? l.existing?.id ?? null,
        code: l.code,
        listPrice: String(l.listPrice ?? "").trim(),
        cost: (() => { try { return resolvePurchaseMoneyInput(l.cost); } catch { return ""; } })(),
      }));
      await onSubmit(input);
      for (const item of listSnapshot) {
        if (item.listPrice) {
          rememberProductListPrice(runtime?.databaseId, { productId: item.productId, code: item.code }, item.listPrice, item.cost);
        }
      }
      editedCatalogLineKeysRef.current.clear();
      clearFormAfterHoldOrSubmit(true);
    } catch (cause) {
      setError(cause.message || "No se pudo confirmar la compra.");
      if (cause.uncertain && input) setRetryInput(input);
      else if (cause.definitive) setRetryInput(null);
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  };
  const submitDisabled = sending || databaseChanged || (!retryInput && (hasInvalidLine || hasStuckPending || runtime?.connection === "unavailable"));
  submitRef.current = { submit, submitDisabled, locked, linesCount: lines.length, canHold: Boolean(saveHeldPurchase) };
  typeSearchRef.current = {
    locked,
    supplierOpen,
    catalogOpen,
    restockOpen: isRestockDialogOpen,
    heldDialogOpen,
    onCodeChange,
  };
  useEffect(() => {
    const onTypeToSearch = (event) => {
      const st = typeSearchRef.current;
      if (!st || st.locked || st.supplierOpen || st.catalogOpen || st.restockOpen || st.heldDialogOpen) return;
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
      if (hasOpenModal()) return;
      if (isEditableElement(event.target) || isEditableElement(document.activeElement)) return;
      if (event.key.length !== 1 || !/^[0-9a-zA-Z\-_.\/]$/.test(event.key)) return;
      const input = codeRef.current;
      if (!input || input.disabled) return;
      event.preventDefault();
      event.stopPropagation();
      const next = (entryCodeRef.current || "") + event.key;
      entryCodeRef.current = next;
      flushSync(() => {
        st.onCodeChange(next);
        setProductMenuOpen(true);
        setProductHighlight(0);
        setProductSelected(false);
      });
      input.focus();
      try {
        const end = input.value.length;
        input.setSelectionRange(end, end);
      } catch { /* ignore */ }
    };
    window.addEventListener("keydown", onTypeToSearch, true);
    return () => window.removeEventListener("keydown", onTypeToSearch, true);
  }, []);
  useEffect(() => {
    if (!isOperational) return undefined;
    const onKeyDown = (event) => {
      if (event.defaultPrevented || event.isComposing || hasOpenModal()) return;
      const st = submitRef.current;
      if (isPlainAlt(event) && event.code === "KeyS") {
        event.preventDefault();
        if (event.repeat || st.locked) return;
        setSupplierOpen(true);
        setSupplierQuery("");
        setSupplierHighlight(0);
        window.requestAnimationFrame(() => supplierSearchRef.current?.focus());
        return;
      }
      const isF11 = event.key === "F11" && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey;
      if (isF11 && st.canHold && !st.locked) {
        event.preventDefault();
        if (!event.repeat) {
          if (document.activeElement instanceof HTMLElement && document.activeElement.hasAttribute("data-row-field")) {
            document.activeElement.blur();
          }
          setHeldDialogOpen(true);
        }
        return;
      }
      const isF9 = event.key === "F9" && !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey;
      const isCtrlEnter = isPrimaryMod(event) && event.key === "Enter";
      const modOnly = isPrimaryMod(event) && !event.altKey && !event.shiftKey;
      if (modOnly && (event.code === "KeyM" || event.code === "KeyA") && linesRef.current.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) return;
        const activeAttr = document.activeElement?.getAttribute?.("data-row-key");
        const targetKey = activeAttr || activeRowKeyRef.current || linesRef.current[0]?.key;
        if (!targetKey) return;
        const field = event.code === "KeyM" ? "p2" : "p1";
        focusRowCell(targetKey, field);
        return;
      }
      if ((isF9 || isCtrlEnter) && !st.submitDisabled && st.linesCount > 0) {
        event.preventDefault();
        if (!event.repeat) st.submit();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isOperational]);
  const restart = () => {
    const today = businessTodayIso();
    pendingDraftWriteRef.current = null;
    clearPurchaseDraft(databaseId);
    if (runtime?.databaseId) {
      clearPurchaseDraft(runtime.databaseId);
      setDatabaseId(runtime.databaseId);
    }
    setSupplierId("");
    setInvoice("");
    setInvoiceDate(today);
    setCondition("credito");
    setDueDate(defaultDueDate(null, today));
    setDueDateManual(false);
    setEntry(EMPTY_ENTRY);
    clearAllCatalogStatuses();
    setLines([]);
    setListFilter("");
    setOnlyDuplicates(false);
    setActiveRowKey(null);
    setPaperTotal("");
    setInvoiceAdjustment("");
    setInvoiceAdjustmentNote("");
    setActiveHoldId(null);
    setActiveHoldVersion(null);
    activeHoldVersionRef.current = null;
    setActiveHoldLabel("");
    setHoldSyncState("idle");
    setHoldLastSavedAt(null);
    setError(null);
    setRetryInput(null);
    setTried(false);
  };
  return (
    <div className="purchase-workspace-grid" style={{ overflow: "visible" }}>
      <fieldset disabled={locked} style={{ overflow: "visible" }} className="min-w-0 space-y-5 rounded-2xl border border-border bg-card p-5">
        {saveHeldPurchase && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {activeHoldId && lines.length > 0 && (
                <span
                  data-hold-purchase-autosave-status={holdSyncState}
                  className="inline-flex h-8 items-center gap-1.5 rounded-xl bg-accent px-2.5 text-xs font-medium text-accent-foreground"
                >
                  <span className="truncate">{activeHoldLabel || "Compra en espera"}</span>
                  {holdSyncState === "saving" && (
                    <span className="text-[11px] opacity-75">{"· Guardando…"}</span>
                  )}
                  {holdSyncState === "saved" && (
                    <span className="text-[11px] opacity-80 tabular-nums">
                      {holdLastSavedAt ? `· Guardado ${formatTime(holdLastSavedAt)}` : "· Guardado"}
                    </span>
                  )}
                </span>
              )}
            </div>
            <Button
              type="button"
              variant="outline"
              disabled={locked || holdBusy}
              onClick={() => setHeldDialogOpen(true)}
              className="h-9 shrink-0 rounded-xl bg-card px-3 text-xs font-medium"
              title="Compras en espera (F11)"
            >
              <CirclePause className="h-4 w-4 text-primary" />
              <span>{"En espera"}</span>
              {heldPurchases.length > 0 && (
                <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-muted px-1.5 text-[11px] font-semibold tabular-nums">
                  {heldPurchases.length}
                </span>
              )}
              <kbd className="hidden rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground lg:inline">
                {"F11"}
              </kbd>
            </Button>
          </div>
        )}
        <div className="purchase-header-grid">
          <Field
            label="Suplidor"
            className="purchase-field-supplier"
            error={tried && !supplier ? "Selecciona el suplidor" : undefined}
          >
            <div ref={supplierBoxRef} className="relative">
              <button
                type="button"
                role="combobox"
                aria-label="Suplidor"
                aria-expanded={supplierOpen}
                aria-haspopup="listbox"
                disabled={locked}
                onClick={() => {
                  setSupplierOpen((v) => !v);
                  setSupplierQuery("");
                  setSupplierHighlight(0);
                }}
                className={cn(
                  inputClass,
                  "flex w-full items-center justify-between gap-2 border border-input px-3 text-left text-sm shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                  !supplier && "text-muted-foreground",
                )}
              >
                <span className="truncate">{supplier ? supplier.name : "Selecciona un suplidor"}</span>
                <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
              </button>
              {supplierOpen && (
                <div className="absolute left-0 right-0 top-full z-30 mt-1.5 overflow-hidden rounded-xl border border-border bg-popover shadow-lg">
                  <div className="relative border-b border-border p-2">
                    <Search className="pointer-events-none absolute left-4 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                    <Input
                      ref={supplierSearchRef}
                      autoFocus
                      value={supplierQuery}
                      onChange={(e) => {
                        setSupplierQuery(e.target.value);
                        setSupplierHighlight(0);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "ArrowDown") {
                          e.preventDefault();
                          setSupplierHighlight((h) => Math.min(h + 1, Math.max(0, filteredSuppliers.length - 1)));
                        } else if (e.key === "ArrowUp") {
                          e.preventDefault();
                          setSupplierHighlight((h) => Math.max(h - 1, 0));
                        } else if (e.key === "Enter") {
                          e.preventDefault();
                          const picked = filteredSuppliers[supplierHighlight] ?? filteredSuppliers[0];
                          if (picked) selectSupplier(picked);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          setSupplierOpen(false);
                        }
                      }}
                      placeholder="Buscar por nombre, RNC o contacto…"
                      aria-label="Buscar suplidor"
                      className="h-9 rounded-lg bg-card pl-8 pr-8 text-sm"
                    />
                    {supplierQuery && (
                      <button
                        type="button"
                        aria-label="Limpiar búsqueda de suplidor"
                        onClick={() => { setSupplierQuery(""); setSupplierHighlight(0); supplierSearchRef.current?.focus(); }}
                        className="absolute right-4 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                  <ul role="listbox" aria-label="Suplidores" className="max-h-60 overflow-y-auto py-1">
                    {filteredSuppliers.length === 0 ? (
                      <li className="px-3 py-4 text-center text-xs text-muted-foreground">
                        Sin suplidores para “{supplierQuery}”
                      </li>
                    ) : (
                      filteredSuppliers.map((s, idx) => {
                        const selected = String(s.id) === supplierId;
                        const sub = [s.rnc && `RNC ${s.rnc}`, s.contact].filter(Boolean).join(" · ");
                        return (
                          <li key={s.id}>
                            <button
                              type="button"
                              role="option"
                              aria-label={s.name}
                              aria-selected={selected}
                              onMouseDown={(e) => e.preventDefault()}
                              onMouseEnter={() => setSupplierHighlight(idx)}
                              onClick={() => selectSupplier(s)}
                              className={cn(
                                "flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm transition-colors",
                                idx === supplierHighlight && "bg-accent",
                              )}
                            >
                              <div className="min-w-0">
                                <p className="truncate font-medium text-foreground">{s.name}</p>
                                {sub && <p className="truncate text-xs text-muted-foreground">{sub}</p>}
                              </div>
                              {selected && <Check className="h-4 w-4 shrink-0 text-primary" />}
                            </button>
                          </li>
                        );
                      })
                    )}
                  </ul>
                </div>
              )}
            </div>
          </Field>
          <Field
            label="No. Fact."
            htmlFor="purchase-invoice"
            className="purchase-field-compact"
            error={tried && runtime && !invoice.trim() ? "Escribe el número" : undefined}
          >
            <Input
              ref={invoiceInputRef}
              id="purchase-invoice" maxLength={2000}
              aria-label="No. factura del suplidor"
              value={invoice}
              onChange={(e) => setInvoice(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  invoiceDateRef.current?.focus();
                }
              }}
              placeholder="Ej. FAC-4589"
              className={inputClass}
            />
          </Field>
          <Field
            label="Fecha factura"
            htmlFor="purchase-date"
            className="purchase-field-date"
            error={tried && invalidInvoiceDate ? "Indica la fecha" : undefined}
          >
            <Input
              ref={invoiceDateRef}
              id="purchase-date"
              type="date"
              aria-label="Fecha de factura"
              value={invoiceDate}
              onChange={(e) => onInvoiceDateChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  conditionTriggerRef.current?.focus();
                }
              }}
              className={inputClass}
            />
          </Field>
          <Field label="Condición" className="purchase-field-compact">
            <Select
              disabled={locked}
              value={condition}
              onValueChange={(v) => {
                setCondition(v);
                focusAfterCondition(v);
              }}
            >
              <SelectTrigger
                ref={conditionTriggerRef}
                aria-label="Condición"
                className={inputClass}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
                    e.preventDefault();
                    focusAfterCondition(condition);
                  }
                }}
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="credito">{"A crédito"}</SelectItem>
                <SelectItem value="contado">{"Al contado"}</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          {condition === "credito" && (
            <Field
              label="Vencimiento"
              htmlFor="purchase-due-date"
              className="purchase-field-date"
              error={invalidDueDate ? "No puede ser anterior a la factura" : undefined}
            >
              <Input
                ref={dueDateRef}
                id="purchase-due-date"
                type="date"
                min={invoiceDate || undefined}
                value={dueDate}
                onChange={(e) => {
                  setDueDate(e.target.value);
                  setDueDateManual(true);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    codeRef.current?.focus();
                  }
                }}
                className={inputClass}
              />
            </Field>
          )}
        </div>
        <div className="purchase-entry-sticky space-y-3 rounded-xl bg-muted/60 px-3 py-2">
          <div className="purchase-entry-top">
            <Field label="Buscar pieza o código nuevo" className="purchase-entry-search">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  maxLength={2000} ref={codeRef} aria-label="Código"
                  data-shortcut-search="true"
                  autoComplete="off"
                  value={entry.code}
                  onFocus={() => {
                    if (productBlurTimerRef.current) {
                      window.clearTimeout(productBlurTimerRef.current);
                      productBlurTimerRef.current = null;
                    }
                    setProductMenuOpen(true);
                    setProductHighlight(0);
                    setProductSelected(false);
                  }}
                  onBlur={() => {
                    if (productBlurTimerRef.current) window.clearTimeout(productBlurTimerRef.current);
                    productBlurTimerRef.current = window.setTimeout(() => {
                      productBlurTimerRef.current = null;
                      setProductMenuOpen(false);
                    }, 150);
                  }}
                  onChange={(e) => {
                    if (e.target.value.trim()) suppressCodeEnterUntilRef.current = 0;
                    onCodeChange(e.target.value);
                    setProductMenuOpen(true);
                    setProductHighlight(0);
                    setProductSelected(false);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      if (Date.now() < suppressCodeEnterUntilRef.current || !entryCodeRef.current.trim() || !e.currentTarget.value.trim()) {
                        e.preventDefault();
                        return;
                      }
                    }
                    if (productMenuOpen && productResults.length > 0) {
                      if (e.key === "ArrowDown") {
                        e.preventDefault();
                        setProductSelected(true);
                        setProductHighlight((h) => Math.min(h + 1, productResults.length - 1));
                      } else if (e.key === "ArrowUp") {
                        e.preventDefault();
                        setProductSelected(true);
                        setProductHighlight((h) => Math.max(h - 1, 0));
                      } else if (e.key === "Enter") {
                        const exact = findProduct(entry.code);
                        const picked = productSelected
                          ? (productResults[productHighlight] || productResults[0])
                          : (exact || productResults[productHighlight] || productResults[0]);
                        if (picked) {
                          e.preventDefault();
                          pickProduct(picked);
                        } else {
                          setProductMenuOpen(false);
                        }
                      } else if (e.key === "Escape") {
                        setProductMenuOpen(false);
                      }
                    }
                  }}
                  placeholder="Código, referencia o nombre…"
                  className={cn(inputClass, "pl-9 font-mono", !runtime && "uppercase")}
                />
                {productMenuOpen && entry.code.trim() && productResults.length > 0 && !(match && productResults.length === 1 && productResults[0].id === match.id) && (
                  <div className="purchase-product-results overflow-hidden rounded-xl border border-border bg-popover shadow-lg">
                    {totalProductMatches > productResults.length && (
                      <div className="border-b border-border bg-accent/70 px-3 py-2">
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => openCatalogBrowser(entry.code.trim())}
                          className="flex w-full items-center justify-between gap-2 text-left text-xs font-semibold text-primary hover:underline"
                        >
                          <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                            <BookOpen className="h-3.5 w-3.5 shrink-0" />
                            <span className="truncate">
                              {`Ver los ${formatNumber(totalProductMatches)} artículos en el catálogo completo`}
                            </span>
                          </span>
                          <span className="shrink-0 font-mono text-[11px] font-medium text-muted-foreground">{"F2"}</span>
                        </button>
                      </div>
                    )}
                    <ul role="listbox" aria-label="Artículos encontrados" className="max-h-72 overflow-y-auto divide-y divide-border/60 py-1">
                      {productResults.map((p, idx) => (
                        <li key={p.id}>
                          <button
                            type="button"
                            role="option"
                            aria-selected={idx === productHighlight}
                            onMouseDown={(e) => e.preventDefault()}
                            onMouseEnter={() => setProductHighlight(idx)}
                            onClick={() => pickProduct(p)}
                            className={cn(
                              "flex w-full items-center justify-between gap-4 px-3 py-2 text-left text-sm transition-colors",
                              idx === productHighlight && "bg-accent",
                            )}
                          >
                            <span className="min-w-0 flex-1 space-y-0.5">
                              <span className="block whitespace-normal break-words font-medium leading-snug text-foreground">
                                {p.name}
                              </span>
                              <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                                <span className="font-mono">{p.code}</span>
                                {p.reference && (
                                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground/85">
                                    {"Ref. "}
                                    {p.reference}
                                  </span>
                                )}
                              </span>
                            </span>
                            <span className="flex shrink-0 items-center gap-3 text-right text-xs tabular-nums">
                              <span
                                className={cn(
                                  "whitespace-nowrap rounded-full px-2 py-0.5 font-semibold",
                                  p.stock <= 0
                                    ? "bg-primary/10 text-primary"
                                    : p.notifyMinStock !== false && p.stock <= p.minStock
                                      ? "bg-amber-500/15 text-amber-700 dark:text-amber-400"
                                      : "bg-muted text-foreground",
                                )}
                              >
                                {`Exist. ${formatNumber(p.stock)}`}
                              </span>
                              <span className="whitespace-nowrap text-muted-foreground">
                                {`Mín. ${formatNumber(p.minStock ?? 0)}`}
                              </span>
                              <span style={{ minWidth: 64 }} className="whitespace-nowrap font-semibold text-foreground">
                                {formatUnitMoney(p.costExact ?? p.cost)}
                              </span>
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                    {!match && !altCodeOwner && (
                      <div className="border-t border-border bg-muted/40 px-3 py-1.5">
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            setProductMenuOpen(false);
                            requestAnimationFrame(() => nameRef.current?.focus());
                          }}
                          className="flex w-full items-center justify-between gap-2 text-left text-xs font-medium text-primary hover:underline"
                        >
                          <span className="truncate">{`+ Crear artículo nuevo con código «${entry.code.trim()}»`}</span>
                          <span className="shrink-0 font-normal text-muted-foreground">{"Esc"}</span>
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </Field>
            <Field label="Referencia" className="purchase-entry-ref">
              <Input
                maxLength={2000}
                aria-label="Referencia"
                autoComplete="off"
                spellCheck={false}
                value={entry.reference}
                onChange={(e) => setEntry({ ...entry, reference: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    qtyRef.current?.focus();
                    qtyRef.current?.select();
                  }
                }}
                placeholder="Cód. compañía"
                className={cn(inputClass, "font-mono")}
              />
            </Field>
            <Button
              type="button"
              variant="outline"
              disabled={locked}
              onClick={() => openCatalogBrowser(entry.code.trim())}
              className="catalog-trigger-btn h-10 shrink-0 rounded-xl bg-card px-3 text-xs font-medium"
              title="Explorar todo el catálogo por referencia, código o existencia (F2)"
            >
              <BookOpen className="h-4 w-4 text-primary" />
              <span>{"Catálogo"}</span>
              <kbd className="hidden rounded border border-border bg-muted px-1 py-0.5 font-mono text-[10px] text-muted-foreground lg:inline">
                {"F2"}
              </kbd>
            </Button>
            {(restockCounts || restockInsights) && (
              <Button
                type="button"
                variant="outline"
                disabled={locked}
                onClick={() => setRestockDialogOpen(true)}
                className="h-10 shrink-0 rounded-xl bg-card px-3 text-xs font-medium"
                title="Ver artículos recomendados para comprar por mínimo y rotación"
              >
                <Sparkles className="h-4 w-4 text-primary" />
                <span>{"Sugeridos"}</span>
                {(restockCounts?.total ?? restockInsights?.counts?.total ?? 0) > 0 && (
                  <span className="rounded-full bg-accent px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-primary">
                    {restockCounts?.total ?? restockInsights?.counts?.total}
                  </span>
                )}
              </Button>
            )}
          </div>
          <div className="purchase-entry-metrics">
            <Field label="Cantidad" className="purchase-entry-qty">
              <Input
                ref={qtyRef}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                aria-label="Cantidad"
                value={entry.quantity}
                onChange={(e) => {
                  const raw = e.target.value;
                  setEntry((prev) => {
                    const qtyParsed = evaluatePurchaseQuantity(raw);
                    const useDirect = Boolean(
                      prev.directItbis ||
                      qtyParsed.directItbis ||
                      evaluatePurchaseMoneyExpression(prev.listPrice).directItbis,
                    );
                    const next = { ...prev, quantity: raw, directItbis: useDirect };
                    if (useDirect && String(prev.listPrice ?? "").trim()) {
                      try {
                        next.cost = purchaseCostFromList(prev.listPrice, formula, { directItbis: true });
                        next.costManual = false;
                      } catch { /* keep current cost */ }
                    }
                    return next;
                  });
                }}
                onBlur={commitEntryQuantity}
                onKeyDown={(e) => {
                  if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                    const parsed = evaluatePurchaseQuantity(e.currentTarget.value);
                    if (!parsed.error) {
                      const current = Number(parsed.value || "0");
                      if (Number.isFinite(current)) {
                        e.preventDefault();
                        const next = e.key === "ArrowUp"
                          ? Math.round((current + 1) * 100) / 100
                          : Math.max(1, Math.round((current - 1) * 100) / 100);
                        setEntry((prev) => ({ ...prev, quantity: String(next) }));
                      }
                    }
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    commitEntryQuantity();
                    minStockRef.current?.focus();
                    minStockRef.current?.select();
                  }
                }}
                placeholder="Ej. 12 o 1*144"
                className={cn(inputClass, "tabular-nums")}
              />
            </Field>
            <Field label="Mínimo" className="purchase-entry-min">
              <Input
                ref={minStockRef}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                aria-label="Existencia mínima"
                value={entry.minStock ?? ""}
                onChange={(e) =>
                  setEntry({
                    ...entry,
                    minStock: e.target.value,
                  })
                }
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    listPriceRef.current?.focus();
                    listPriceRef.current?.select();
                  }
                }}
                placeholder="0"
                className={cn(inputClass, "tabular-nums")}
              />
            </Field>
            <Field label="P/Lista" className="purchase-entry-list">
              <Input
                ref={listPriceRef}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                aria-label="Precio de lista"
                value={entry.listPrice}
                onChange={(e) => onEntryListPriceChange(e.target.value)}
                onBlur={commitEntryListPrice}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    if (!entryCodeRef.current.trim()) return;
                    commitEntryListPrice();
                    costRef.current?.focus();
                    costRef.current?.select();
                  }
                }}
                placeholder="0.00, 53*2, *100 o 1440/144"
                className={cn(inputClass, "tabular-nums")}
              />
            </Field>
            <Field
              label={formula && Number(formula.costFactor) !== 1 ? `Costo (×${formula.costFactor})` : "Costo"}
              className="purchase-entry-cost"
            >
              <Input
                ref={costRef}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                aria-label="Costo unitario"
                aria-invalid={Boolean(entryError)}
                value={entry.cost}
                onChange={(e) =>
                  setEntry({
                    ...entry,
                    cost: e.target.value,
                    costManual: true,
                    listPriceAuto: false,
                  })
                }
                onBlur={commitEntryCost}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    if (!entryCodeRef.current.trim()) {
                      codeRef.current?.focus();
                      return;
                    }
                    commitEntryCost();
                    if (!entry.name.trim() && showNewDescription) {
                      nameRef.current?.focus();
                      nameRef.current?.select();
                    } else {
                      addLine();
                    }
                  }
                }}
                placeholder="0.00, 53*2, *100 o 1440/144"
                className={cn(inputClass, "tabular-nums")}
              />
            </Field>
            <Button
              className="purchase-entry-add h-10 rounded-xl"
              onClick={addLine}
              disabled={!canAddLine}
            >
              <Plus />
              {"Agregar"}
            </Button>
            {onQuickSaveProduct && pinLockedForAutoSave && match && !entryError && (() => {
              const cleanMin = entry.minStock !== undefined && String(entry.minStock).trim() !== "" ? String(entry.minStock).trim() : "";
              const resolvedEntryCost = (() => { try { return entry.cost ? resolvePurchaseMoneyInput(entry.cost) : ""; } catch { return ""; } })();
              const savedPkg = readRememberedListPrice(runtime?.databaseId, match);
              const pkgChanged = Boolean(entryListEval.isExpression && !entryListEval.error && savedPkg?.expr !== entry.listPrice.trim().replace(/\s*\/\s*/, "/"));
              const entryDirty = Boolean(
                (cleanMin !== "" && !sameQuantityAmount(cleanMin, match.minStock ?? 0)) ||
                (resolvedEntryCost && !sameUnitAmount(resolvedEntryCost, match.costExact ?? match.cost)) ||
                (String(entry.reference ?? "").trim() !== String(match.reference ?? "").trim()) ||
                pkgChanged
              );
              return entryDirty ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={locked || Boolean(savingCatalogKey)}
                  onClick={handleQuickSaveEntry}
                  className="purchase-quick-save-btn h-10 rounded-xl border-emerald-600/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                  title={`Guardar cambios de ${match.code} ahora en el catálogo (sin subir todavía la factura)`}
                >
                  <Save className="h-4 w-4" />
                  <span>{savingCatalogKey === "entry" ? "Guardando…" : "Guardar"}</span>
                </Button>
              ) : null;
            })()}
            {onEditProduct && (editableEntryProduct || (entry.code.trim() && !searchingMatches)) && (
              <Button
                type="button"
                variant="outline"
                disabled={locked}
                onClick={() => handleEditProduct(editableEntryProduct, {
                  ...(!editableEntryProduct ? {
                    code: entry.code.trim(),
                    name: entry.name.trim(),
                    category: entry.category,
                    stock: "0",
                  } : {}),
                  reference: entry.reference,
                  minStock: entry.minStock,
                  listPrice: entry.listPrice,
                  cost: (() => { try { return entry.cost ? cleanPurchaseDecimal(resolvePurchaseMoneyInput(entry.cost)) : ""; } catch { return ""; } })(),
                  ...(!editableEntryProduct && entrySuggested ? {
                    p1: String(entrySuggested.p1 ?? ""),
                    p2: String(entrySuggested.p2 ?? ""),
                  } : {}),
                }, { fromEntry: true, previousCode: entry.code.trim() })}
                className="purchase-entry-edit h-10 rounded-xl bg-card"
                title={editableEntryProduct
                  ? `Editar producto ${editableEntryProduct.code} (código, referencia, precios…)`
                  : `Editar y guardar artículo nuevo ${entry.code.trim()} en el catálogo`}
              >
                <Pencil className="h-4 w-4 text-primary" />
                <span>{editableEntryProduct ? "Editar producto" : "Editar nuevo"}</span>
              </Button>
            )}
          </div>
          {(entryListEval.isExpression && !entryListEval.error) || (entryCostEval.isExpression && !entryCostEval.error) || (entryQtyEval.isExpression && !entryQtyEval.error) ? (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {entryQtyEval.isExpression && !entryQtyEval.error && (
                <span className="inline-flex items-center gap-1 rounded-md bg-accent px-2 py-1 font-medium text-accent-foreground tabular-nums">
                  {`Paquete: ${entryQtyEval.left} × ${entryQtyEval.right} = ${formatNumber(entryQtyEval.value)} uds.`}
                </span>
              )}
              {entryListEval.isExpression && !entryListEval.error && (() => {
                const ev = entryListEval;
                let costLabel = "";
                if (ev.directItbis) {
                  try {
                    costLabel = formatUnitMoney(purchaseCostFromList(entry.listPrice, formula, { directItbis: true }));
                  } catch {
                    costLabel = "";
                  }
                }
                if (ev.directItbis && !ev.operator) {
                  return (
                    <span className="inline-flex items-center gap-1 rounded-md bg-accent px-2 py-1 font-medium text-accent-foreground tabular-nums">
                      {`ITBIS directo ×1.18: ${formatUnitMoney(ev.exactValue)}${costLabel ? ` → Costo ${costLabel}` : ""}`}
                    </span>
                  );
                }
                if (ev.operator === "/") {
                  return (
                    <span className="inline-flex items-center gap-1 rounded-md bg-accent px-2 py-1 font-medium text-accent-foreground tabular-nums">
                      {`P/Lista c/u: ${ev.numerator} ÷ ${ev.divisor} = ${formatUnitMoney(ev.exactValue)}${ev.directItbis && costLabel ? ` · ×1.18 → Costo ${costLabel}` : ""}`}
                    </span>
                  );
                }
                return (
                  <span className="inline-flex items-center gap-1 rounded-md bg-accent px-2 py-1 font-medium text-accent-foreground tabular-nums">
                    {`P/Lista: ${ev.left} × ${ev.right} = ${formatUnitMoney(ev.exactValue)}${ev.directItbis && costLabel ? ` · ×1.18 → Costo ${costLabel}` : ""}`}
                  </span>
                );
              })()}
              {entryCostEval.isExpression && !entryCostEval.error && (() => {
                const ev = entryCostEval;
                if (ev.directItbis && !ev.operator) {
                  return (
                    <span className="inline-flex items-center gap-1 rounded-md bg-accent px-2 py-1 font-medium text-accent-foreground tabular-nums">
                      {`ITBIS directo ×1.18: ${formatUnitMoney(ev.exactValue)}`}
                    </span>
                  );
                }
                if (ev.operator === "/") {
                  return (
                    <span className="inline-flex items-center gap-1 rounded-md bg-accent px-2 py-1 font-medium text-accent-foreground tabular-nums">
                      {`Costo c/u: ${ev.numerator} ÷ ${ev.divisor} = ${formatUnitMoney(ev.exactValue)}`}
                    </span>
                  );
                }
                return (
                  <span className="inline-flex items-center gap-1 rounded-md bg-accent px-2 py-1 font-medium text-accent-foreground tabular-nums">
                    {`Costo: ${ev.left} × ${ev.right} = ${formatUnitMoney(ev.exactValue)}`}
                  </span>
                );
              })()}
            </div>
          ) : null}
          {showNewDescription && (
            <div className="grid gap-3 border-t border-border/60 pt-2.5 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
              <Field label="Nombre del artículo nuevo">
                <Input
                  ref={nameRef}
                  maxLength={2000} aria-label="Nombre" value={entry.name}
                  autoComplete="off"
                  onChange={(e) =>
                    setEntry({
                      ...entry,
                      name: e.target.value,
                    })
                  }
                  onKeyDown={(e) => e.key === "Enter" && addLine()}
                  placeholder="Nombre del artículo"
                  className={inputClass}
                />
              </Field>
              {!runtime && (
                <Field label="Categoría">
                  <Select
                    value={entry.category}
                    onValueChange={(v) =>
                      setEntry({
                        ...entry,
                        category: v,
                      })
                    }
                  >
                    <SelectTrigger className="h-10 w-[160px] rounded-xl bg-card text-sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {CATEGORIES.map((c) => (
                        <SelectItem value={c} key={c}>
                          {c}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {entry.code.trim() &&
              (match ? (
                <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-md bg-emerald-500/10 px-2.5 py-1.5 font-medium text-emerald-700 dark:text-emerald-400">
                  <CircleCheck className="h-3.5 w-3.5 shrink-0" />
                  <span className="whitespace-normal break-words">{match.name}</span>
                  {match.reference && (
                    <span className="font-mono text-[11px] opacity-90">
                      {" · Ref. "}
                      {match.reference}
                    </span>
                  )}
                  <span className="whitespace-nowrap">
                    {" · stock "}
                    {match.stock}
                    {" · P/Lista act. "}
                    {(() => {
                      const info = resolveProductListPrice(match, formula, runtime?.databaseId);
                      return info.isPackage
                        ? `${info.listPrice} (${formatUnitMoney(info.unitList)} c/u)`
                        : formatUnitMoney(info.listPrice);
                    })()}
                    {" · costo ant. "}
                    {formatUnitMoney(match.costExact ?? match.cost)}
                  </span>
                </span>
              ) : !searchingMatches ? (
                <span className="rounded-md bg-accent px-2 py-1 font-medium text-accent-foreground">
                  {"Artículo nuevo · escribe su nombre arriba"}
                </span>
              ) : null)}
            {entryDuplicateMatch && (
              <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-2.5 py-1 font-medium text-amber-700 dark:text-amber-400">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {`Ya en esta compra (${entryDuplicateMatch.count === 1 ? "1 vez" : `${entryDuplicateMatch.count} veces`} · ${formatNumber(entryDuplicateMatch.totalQuantity)} uds.)`}
                </span>
              </span>
            )}
            {entryError && (
              <span role="alert" className="font-medium text-primary">
                {entryError}
              </span>
            )}
            {entryChanged && <span role="alert" className="text-primary">
              {match ? "El artículo cambió." : "El código ya no está disponible. Selecciona un artículo vigente."}
              {match && <Button variant="outline" size="sm" className="ml-2" onClick={() => onCodeChange(entry.code)}>
                Revisar artículo
              </Button>}
            </span>}
            {entrySuggested ? (
              <span>
                {"Sugerencia suplidor:"}{" "}
                <span className="font-medium text-foreground tabular-nums">
                  {"P/Mayor "}
                  {formatUnitMoney(entrySuggested.p2)}
                  {" · Detalle "}
                  {formatUnitMoney(entrySuggested.p1)}
                </span>
              </span>
            ) : supplier && !formula ? (
              <span className="inline-flex flex-wrap items-center gap-1.5">
                {"Este suplidor aún no tiene fórmula asignada; las sugerencias de P/Mayor y Detalle se activarán al configurarla."}
                <Link
                  to={`/suplidores?buscar=${encodeURIComponent(supplier.name)}`}
                  className="font-medium text-primary underline underline-offset-2 hover:opacity-80"
                >
                  {"Configurar fórmula en Suplidores"}
                </Link>
              </span>
            ) : !supplier && lines.length > 0 ? (
              <span>
                {"Selecciona un suplidor arriba para activar las sugerencias de P/Mayor y Detalle."}
              </span>
            ) : null}
          </div>
        </div>
        {lines.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border">
            <EmptyState
              icon={PackageOpen}
              title="Sin artículos en esta compra"
              description="Escribe el código o referencia del artículo; si ya existe se completa solo."
            />
          </div>
        ) : (
          <div
            ref={linesScrollRef}
            className="purchase-lines-scroll rounded-xl border border-border"
            data-scrollable={visibleLines.length > 3 ? "true" : "false"}
          >
            <table ref={tableRef} className="purchase-lines-table text-sm">
              <thead>
                <tr className="border-b border-border bg-muted/50 text-left text-xs text-muted-foreground">
                  <th className="purchase-col-article px-3 py-2 font-medium">
                    <div className="purchase-article-header">
                      <span>{"Artículo"}</span>
                      <span
                        data-purchase-lines-badge="true"
                        className="inline-flex shrink-0 items-center rounded-full bg-accent px-2 py-0.5 text-[11px] font-semibold text-accent-foreground tabular-nums"
                      >
                        {(listFilter.trim() || onlyDuplicates)
                          ? `${visibleLines.length} de ${lines.length} ${lines.length === 1 ? "línea" : "líneas"}`
                          : `${lines.length} ${lines.length === 1 ? "línea" : "líneas"}`}
                      </span>
                      <div className="purchase-list-search">
                        <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                        <Input
                          type="text"
                          value={listFilter}
                          onChange={(e) => setListFilter(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape" && listFilter) {
                              e.preventDefault();
                              setListFilter("");
                            } else if (e.key === "ArrowDown" && visibleLines.length > 0) {
                              e.preventDefault();
                              const firstKey = visibleLines[0].key;
                              setActiveRowKey(firstKey);
                              const rowEl = tableRef.current?.querySelector(`tr[data-row-key="${firstKey}"]`);
                              if (rowEl instanceof HTMLElement) rowEl.focus();
                            }
                          }}
                          aria-label="Filtrar artículos en esta compra"
                          placeholder="Buscar en la lista…"
                          className="rounded-lg bg-card font-normal"
                        />
                        {listFilter && (
                          <button
                            type="button"
                            aria-label="Limpiar filtro de lista"
                            onClick={() => setListFilter("")}
                            className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                      {duplicateInfo.groups.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setOnlyDuplicates((v) => !v)}
                          aria-pressed={onlyDuplicates}
                          className={cn(
                            "inline-flex h-7 items-center gap-1 rounded-lg border px-2 text-[11px] font-semibold transition-colors",
                            onlyDuplicates
                              ? "border-amber-500/60 bg-amber-500/15 text-amber-700 dark:text-amber-400"
                              : "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400 hover:bg-amber-500/15",
                          )}
                        >
                          <AlertTriangle className="h-3 w-3" />
                          <span>{`Duplicados (${duplicateInfo.groups.length})`}</span>
                        </button>
                      )}
                    </div>
                  </th>
                  <th className="px-1.5 py-2.5 text-center font-medium">
                    {"Cantidad"}
                  </th>
                  <th className="px-1.5 py-2.5 text-center font-medium">
                    {"Mínimo"}
                  </th>
                  <th className="px-1.5 py-2.5 text-right font-medium">
                    {"P/Lista"}
                  </th>
                  <th className="px-1.5 py-2.5 text-right font-medium">
                    <span>{"Costo"}</span>
                    {formula && Number(formula.costFactor) !== 1 && (
                      <span className="block font-mono text-[10px] font-normal opacity-80">
                        {"×"}{formula.costFactor}
                      </span>
                    )}
                  </th>
                  <th className="px-1.5 py-2.5 text-right font-medium">
                    <span>{"P/Mayor"}</span>
                    {formula && (
                      <span className="block font-mono text-[10px] font-normal opacity-80">
                        {factorFromPercent(formula.margins.p2)}
                      </span>
                    )}
                  </th>
                  <th className="px-1.5 py-2.5 text-right font-medium">
                    <span>{"Detalle"}</span>
                    {formula && (
                      <span className="block font-mono text-[10px] font-normal opacity-80">
                        {factorFromPercent(formula.margins.p1)}
                      </span>
                    )}
                  </th>
                  <th className="px-2.5 py-2.5 text-right font-medium">
                    {"Subtotal"}
                  </th>
                  <th className="w-9 px-1.5 py-2.5" />
                </tr>
              </thead>
              <tbody>
                {visibleLines.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="px-4 py-6 text-center text-xs text-muted-foreground">
                      {"Ningún artículo en esta compra coincide con el filtro."}
                    </td>
                  </tr>
                ) : visibleLines.map((l) => {
                  const existing = l.existing;
                  const dupGroup = duplicateInfo.byLineKey.get(l.key) ?? null;
                  const isActiveRow = activeRowKey === l.key;
                  return (
                    <tr
                      tabIndex={0}
                      data-row-key={l.key}
                      data-active-row={isActiveRow ? "true" : "false"}
                      data-dup-row={dupGroup ? "true" : "false"}
                      onClick={(e) => {
                        setActiveRowKey(l.key);
                        if (!(e.target instanceof Element && e.target.closest("input, button, a, select, textarea"))) {
                          e.currentTarget.focus();
                        }
                      }}
                      onFocus={() => {
                        setActiveRowKey(l.key);
                      }}
                      onBlur={(e) => {
                        const nextTarget = e.relatedTarget;
                        if (nextTarget instanceof Node && e.currentTarget.contains(nextTarget)) return;
                        if (
                          nextTarget instanceof Element &&
                          nextTarget.closest('.purchase-quick-save-btn, [data-purchase-row-action="true"], [data-purchase-submit="true"]')
                        ) {
                          return;
                        }
                        if (!l.error && !l.changed && l.needsAutoSave && editedCatalogLineKeysRef.current.has(l.key) && canSilentAutoSaveCatalog()) {
                          scheduleAutoSaveLine(l.key, 0, { notify: false });
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return;
                        if (e.key === "ArrowDown") {
                          e.preventDefault();
                          moveRowFocus(l.key, 1, null);
                        } else if (e.key === "ArrowUp") {
                          e.preventDefault();
                          moveRowFocus(l.key, -1, null);
                        } else if (e.key === "Enter") {
                          e.preventDefault();
                          focusRowCell(l.key, "qty");
                        }
                      }}
                      className="border-b border-border last:border-0 transition-colors"
                      key={l.key}
                    >
                      <td className="purchase-col-article px-3 py-1.5">
                        <div className="flex flex-wrap items-center gap-1">
                          <p className="font-medium leading-snug">{l.name}</p>
                          {dupGroup && (
                            <span className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-400 tabular-nums">
                              <AlertTriangle className="h-3 w-3 shrink-0" />
                              <span>{`Duplicado ×${dupGroup.count} · ${formatNumber(dupGroup.totalQuantity)} uds.`}</span>
                            </span>
                          )}
                          {dupGroup && dupGroup.allSameCost && !locked && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                mergeDuplicateGroup(dupGroup);
                              }}
                              className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-1.5 py-0.5 text-[11px] font-medium text-foreground hover:bg-accent"
                              title="Unir todas las filas repetidas de este artículo en una sola línea"
                            >
                              <Merge className="h-3 w-3" />
                              <span>{"Combinar"}</span>
                            </button>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          <span className="font-mono whitespace-pre-wrap">{l.code}</span>
                          {l.reference && (
                            <>
                              {" · "}
                              <span className="font-mono">
                                {"Ref. "}
                                {l.reference}
                              </span>
                            </>
                          )}
                          {" ·"}{" "}
                          {existing ? (
                            l.appliedUnits > 0n && l.stockPendingDelta === 0n ? (
                              <span title={`${formatNumber(decimalUnits(l.appliedUnits, 2))} uds. ya sumadas al inventario y disponibles para la venta`}>
                                {"stock "}
                                <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                                  {formatNumber(decimalUnits(quantityUnits(existing.stock ?? 0, "las existencias"), 2))}
                                </span>
                                <span className="text-emerald-700/80 dark:text-emerald-400/80">
                                  {` (+${formatNumber(decimalUnits(l.appliedUnits, 2))})`}
                                </span>
                              </span>
                            ) : (
                              <span>
                                {"stock "}
                                {formatNumber(decimalUnits(l.stockBefore, 2))}
                                {" →"}{" "}
                                <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                                  {l.stockAfter !== undefined ? formatNumber(decimalUnits(l.stockAfter, 2)) : "—"}
                                </span>
                              </span>
                            )
                          ) : (
                            <span className="font-medium text-primary">
                              {"nuevo"}
                            </span>
                          )}
                        </p>
                        {l.error && (
                          <p role="alert" className="mt-1 text-xs text-primary">
                            {l.error}
                          </p>
                        )}
                        {l.changed && !locked && <div className="mt-2 space-y-1 text-xs" data-purchase-changed-line={l.code}>
                          <p role="alert" className="text-primary">{existing
                            ? `Datos actuales: ${existing.name}, costo ${formatUnitMoney(existing.costExact ?? existing.cost)}.`
                            : "El código ya no está disponible. Quita la línea y selecciona el artículo vigente."}</p>
                          {existing && <>
                            <p className="text-muted-foreground">
                              {`P/Mayor ${formatUnitMoney(existing.pricesExact?.p2 ?? existing.prices.p2)} · Detalle ${formatUnitMoney(existing.pricesExact?.p1 ?? existing.prices.p1)}`}
                            </p>
                            <p className="text-muted-foreground">
                              {l.canKeepValues
                                ? "Elige si deseas usar los datos actuales del catálogo o mantener los valores que digitaste."
                                : "Al aceptar se reemplazan la descripción, el costo y los precios de esta línea."}
                            </p>
                            <div className="flex flex-wrap gap-1.5 pt-0.5">
                              <Button variant="outline" size="sm" onClick={() => {
                                clearLineCatalogStatus(l.key);
                                updateLine(l.key, { ...catalogFields(existing), code: existing.code, reference: existing.reference ?? "", name: existing.name, category: existing.category,
                                  minStock: formatMinStockDraft(existing.minStock),
                                  listPrice: resolveProductListPrice(existing, formula, runtime?.databaseId).listPrice, listPriceAuto: true,
                                  cost: cleanPurchaseDecimal(existing.costExact ?? String(existing.cost)), costManual: false, overrides: {} }, { skipAutoSave: true });
                                setError(null);
                              }}>Usar datos actuales</Button>
                              {l.canKeepValues && (
                                <Button variant="ghost" size="sm" onClick={() => {
                                  updateLine(l.key, { ...catalogFields(existing) });
                                  setError(null);
                                }}>Mantener mis valores</Button>
                              )}
                            </div>
                          </>}
                        </div>}
                      </td>
                      <td className="px-1.5 py-1.5">
                        <Input
                          type="text"
                          inputMode="decimal"
                          autoComplete="off"
                          aria-label="Cantidad de la línea"
                          data-row-key={l.key}
                          data-row-field="qty"
                          value={l.quantity}
                          onChange={(e) => {
                            const raw = e.target.value;
                            const qtyParsed = evaluatePurchaseQuantity(raw);
                            const directItbis = Boolean(
                              l.directItbis ||
                              qtyParsed.directItbis ||
                              evaluatePurchaseMoneyExpression(l.listPrice).directItbis,
                            );
                            const patch = { quantity: raw, directItbis };
                            if (directItbis && String(l.listPrice ?? "").trim()) {
                              try {
                                patch.cost = purchaseCostFromList(l.listPrice, formula, { directItbis: true });
                                patch.costManual = false;
                              } catch { /* keep current cost */ }
                            }
                            updateLine(l.key, patch);
                          }}
                          onBlur={(e) => commitLineExpression(l.key, "qty", e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "ArrowDown") {
                              e.preventDefault();
                              commitLineExpression(l.key, "qty", e.currentTarget.value);
                              moveRowFocus(l.key, 1, "qty");
                            } else if (e.key === "ArrowUp") {
                              e.preventDefault();
                              commitLineExpression(l.key, "qty", e.currentTarget.value);
                              moveRowFocus(l.key, -1, "qty");
                            } else if (e.key === "Enter") {
                              e.preventDefault();
                              commitLineExpression(l.key, "qty", e.currentTarget.value);
                              focusRowCell(l.key, "min");
                            }
                          }}
                          className="purchase-col-qty mx-auto h-8 rounded-lg px-2 text-center tabular-nums"
                        />
                      </td>
                      <td className="px-1.5 py-1.5">
                        <Input
                          type="text"
                          inputMode="decimal"
                          autoComplete="off"
                          aria-label="Mínimo de la línea"
                          data-row-key={l.key}
                          data-row-field="min"
                          placeholder="0"
                          value={l.minStock ?? ""}
                          onChange={(e) =>
                            updateLine(l.key, {
                              minStock: e.target.value,
                            })
                          }
                          onKeyDown={(e) => {
                            if (e.key === "ArrowDown") {
                              e.preventDefault();
                              moveRowFocus(l.key, 1, "min");
                            } else if (e.key === "ArrowUp") {
                              e.preventDefault();
                              moveRowFocus(l.key, -1, "min");
                            } else if (e.key === "Enter") {
                              e.preventDefault();
                              focusRowCell(l.key, "list");
                            }
                          }}
                          className="purchase-col-min mx-auto h-8 rounded-lg px-2 text-center tabular-nums"
                        />
                      </td>
                      <td className="px-1.5 py-1.5">
                        <Input
                          type="text"
                          inputMode="decimal"
                          autoComplete="off"
                          aria-label="P/Lista de la línea"
                          data-row-key={l.key}
                          data-row-field="list"
                          placeholder="—"
                          value={l.listPrice ?? ""}
                          title={(() => {
                            const ev = evaluatePurchaseMoneyExpression(l.listPrice);
                            if (!ev.isExpression || ev.error) return undefined;
                            if (ev.directItbis && !ev.operator) {
                              return `ITBIS directo ×1.18: ${formatUnitMoney(ev.exactValue)}`;
                            }
                            if (ev.operator === "/") {
                              return `${ev.numerator} ÷ ${ev.divisor} = ${formatUnitMoney(ev.exactValue)} c/u`;
                            }
                            return `${ev.left} × ${ev.right} = ${formatUnitMoney(ev.exactValue)}`;
                          })()}
                          onChange={(e) => onLineListPriceChange(l.key, e.target.value)}
                          onBlur={(e) => commitLineExpression(l.key, "list", e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "ArrowDown") {
                              e.preventDefault();
                              commitLineExpression(l.key, "list", e.currentTarget.value);
                              moveRowFocus(l.key, 1, "list");
                            } else if (e.key === "ArrowUp") {
                              e.preventDefault();
                              commitLineExpression(l.key, "list", e.currentTarget.value);
                              moveRowFocus(l.key, -1, "list");
                            } else if (e.key === "Enter") {
                              e.preventDefault();
                              commitLineExpression(l.key, "list", e.currentTarget.value);
                              focusRowCell(l.key, "cost");
                            }
                          }}
                          className="purchase-col-money ml-auto h-8 rounded-lg px-2 text-right tabular-nums"
                        />
                      </td>
                      <td className="px-1.5 py-1.5">
                        <Input
                          type="text"
                          inputMode="decimal"
                          autoComplete="off"
                          aria-label="Costo de la línea"
                          data-row-key={l.key}
                          data-row-field="cost"
                          value={l.cost}
                          aria-invalid={Boolean(l.error)}
                          onChange={(e) =>
                            updateLine(l.key, {
                              cost: e.target.value,
                              costManual: true,
                              listPriceAuto: false,
                            })
                          }
                          onBlur={(e) => commitLineExpression(l.key, "cost", e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "ArrowDown") {
                              e.preventDefault();
                              commitLineExpression(l.key, "cost", e.currentTarget.value);
                              moveRowFocus(l.key, 1, "cost");
                            } else if (e.key === "ArrowUp") {
                              e.preventDefault();
                              commitLineExpression(l.key, "cost", e.currentTarget.value);
                              moveRowFocus(l.key, -1, "cost");
                            } else if (e.key === "Enter") {
                              e.preventDefault();
                              commitLineExpression(l.key, "cost", e.currentTarget.value);
                              focusRowCell(l.key, "p2");
                            }
                          }}
                          className="purchase-col-money ml-auto h-8 rounded-lg px-2 text-right tabular-nums"
                        />
                      </td>
                      {PURCHASE_PRICE_COLUMNS.map(({ key, label }) => {
                        const sug = l.suggested?.[key];
                        const nextField = key === "p2" ? "p1" : null;
                        return (
                          <td className="px-1.5 py-1.5" key={key}>
                            <div className="purchase-price-cell">
                              {sug !== undefined ? (
                                <button
                                  type="button"
                                  disabled={locked}
                                  onClick={() => {
                                    updateLine(l.key, {
                                      overrides: {
                                        ...l.overrides,
                                        [key]: sug,
                                      },
                                    });
                                  }}
                                  title={`Sugerencia ${label}: ${formatUnitMoney(sug)} (clic para copiar)`}
                                  aria-label={`Sugerencia ${label}: ${sug}`}
                                  className="purchase-price-suggestion"
                                >
                                  {"Sug. "}
                                  {sug}
                                </button>
                              ) : (
                                <span
                                  aria-label={`Sugerencia ${label}: sin fórmula`}
                                  title={formula ? "Indica P/Lista o Costo para calcular la sugerencia" : "Asigna una fórmula a este suplidor en Configuración → Fórmulas"}
                                  className="purchase-price-suggestion purchase-price-suggestion-empty"
                                >
                                  {"Sug. —"}
                                </span>
                              )}
                              <Input
                                type="number"
                                step="0.0001"
                                min="0"
                                aria-label={label}
                                data-row-key={l.key}
                                data-row-field={key}
                                placeholder="0.00"
                                value={l.prices[key] ?? ""}
                                onChange={(e) =>
                                  updateLine(l.key, {
                                    overrides: {
                                      ...l.overrides,
                                      [key]: e.target.value,
                                    },
                                  })
                                }
                                onKeyDown={(e) => {
                                  if (e.key === "ArrowDown") {
                                    e.preventDefault();
                                    moveRowFocus(l.key, 1, key);
                                  } else if (e.key === "ArrowUp") {
                                    e.preventDefault();
                                    moveRowFocus(l.key, -1, key);
                                  } else if (e.key === "Enter") {
                                    e.preventDefault();
                                    focusRowCell(l.key, nextField);
                                  }
                                }}
                                className={cn(
                                  "purchase-col-price ml-auto h-8 rounded-lg px-2 text-right tabular-nums",
                                  l.overrides[key] !== undefined &&
                                    "border-amber-500/60",
                                )}
                              />
                            </div>
                          </td>
                        );
                      })}
                      <td className="px-2.5 py-1.5">
                        <div className="purchase-subtotal-cell font-semibold tabular-nums">
                          {l.subtotal === undefined ? "—" : formatMoney(l.subtotal)}
                        </div>
                      </td>
                      <td className="px-1.5 py-1.5 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-0.5">
                          {!l.error && !l.changed && (savingCatalogKey === l.key || (pendingCatalogSaveKeys.has(l.key) && l.needsAutoSave)) ? (
                            <span
                              role="status"
                              data-catalog-save-state="saving"
                              className="purchase-catalog-status inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-lg border border-border bg-muted/60 px-2 text-[11px] font-medium text-muted-foreground"
                              title="Guardando existencia y cambios del producto en el catálogo…"
                            >
                              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                              <span>{"Guardando…"}</span>
                            </span>
                          ) : existing && !l.error && !l.changed && !l.needsAutoSave && (savedCatalogKeys.has(l.key) || l.appliedUnits > 0n) ? (
                            <span
                              role="status"
                              data-catalog-save-state="saved"
                              className="purchase-catalog-status inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-lg border border-emerald-600/35 bg-emerald-500/10 px-2 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400"
                              title="Existencia y cambios guardados en el catálogo; disponible para la venta"
                            >
                              <CircleCheck className="h-3.5 w-3.5 shrink-0" />
                              <span>{"Guardado"}</span>
                            </span>
                          ) : onQuickSaveProduct && !l.error && !l.changed && l.needsAutoSave && (pinLockedForAutoSave || failedCatalogKeys.has(l.key) || runtime?.connection === "unavailable") ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              disabled={locked || Boolean(savingCatalogKey)}
                              className="purchase-quick-save-btn purchase-row-icon-btn h-8 w-8 text-emerald-700 dark:text-emerald-400"
                              onClick={() => handleQuickSaveLine(l)}
                              aria-label={existing ? `Guardar cambios del artículo ${existing.code}` : `Guardar artículo nuevo ${l.code}`}
                              title={existing
                                ? (failedCatalogKeys.has(l.key)
                                  ? "Reintentar guardar existencia y cambios de este artículo en el catálogo"
                                  : "Autorizar con PIN y guardar existencia y cambios de este artículo")
                                : "Guardar artículo nuevo con su existencia en el catálogo"}
                            >
                              <Save className="h-4 w-4" />
                            </Button>
                          ) : null}
                          {onEditProduct && (existing || l.code?.trim()) && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              data-purchase-row-action="true"
                              disabled={locked}
                              className="purchase-row-icon-btn h-8 w-8 text-muted-foreground hover:bg-accent hover:text-foreground"
                              onClick={() => handleEditProduct(existing ?? null, {
                                ...(!existing ? {
                                  code: l.code ?? "",
                                  name: l.name ?? "",
                                  category: l.category ?? "",
                                  stock: "0",
                                } : {}),
                                reference: l.reference ?? "",
                                minStock: l.minStock ?? "",
                                listPrice: l.listPrice ?? "",
                                cost: (() => { try { return l.cost ? cleanPurchaseDecimal(resolvePurchaseMoneyInput(l.cost)) : ""; } catch { return ""; } })(),
                                p1: l.prices?.p1 ?? "",
                                p2: l.prices?.p2 ?? "",
                              }, { lineKey: l.key, previousCode: l.code })}
                              aria-label={existing ? `Editar producto ${existing.code}` : `Editar artículo nuevo ${l.code}`}
                              title={existing
                                ? "Editar producto (código, referencia, precios…)"
                                : "Editar artículo nuevo (nombre, código, referencia, categoría, precios…) y guardar en el catálogo"}
                            >
                              <Pencil className="h-4 w-4" />
                            </Button>
                          )}
                          {onPrintLineBarcode && l.code?.trim() && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="purchase-row-icon-btn h-8 w-8 text-muted-foreground hover:bg-accent hover:text-foreground"
                              onClick={() => onPrintLineBarcode(l)}
                              aria-label={`Etiqueta de ${l.code}`}
                              title="Imprimir etiqueta individual"
                            >
                              <Barcode className="h-4 w-4" />
                            </Button>
                          )}
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            data-purchase-row-action="true"
                            className="purchase-row-icon-btn h-8 w-8 text-muted-foreground hover:bg-accent hover:text-primary"
                            onClick={() => setLineToRemove({ key: l.key, name: l.name, code: l.code })}
                            aria-label="Quitar"
                          >
                            <Trash2 />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          {onQuickSaveProduct && pinLockedForAutoSave && dirtyExistingLines.length > 0 && !locked && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-300">
              <span>
                {dirtyExistingLines.length === 1
                  ? "1 artículo editado listo para guardar en el catálogo (requiere PIN)."
                  : `${dirtyExistingLines.length} artículos editados listos para guardar en el catálogo (requiere PIN).`}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-purchase-row-action="true"
                disabled={Boolean(savingCatalogKey)}
                onClick={handleQuickSaveAllDirty}
                className="h-7 rounded-lg border-emerald-600/40 bg-card px-2.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400"
              >
                <Save className="h-3.5 w-3.5" />
                {"Guardar cambios en catálogo"}
              </Button>
            </div>
          )}
          </div>
        )}
      </fieldset>
      <div className="purchase-summary-card rounded-2xl border border-border bg-card p-5">
        <div className="space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="text-xs text-muted-foreground">
                {"Resumen de la compra"}
              </p>
              <p className="mt-0.5 truncate font-semibold">
                {supplier?.name ?? "Sin suplidor"}
              </p>
            </div>
            {hasDraft && !locked && (
              <button
                type="button"
                disabled={revertingStock}
                onClick={() => {
                  const hasAdvanced = linesRef.current.some((l) => appliedStockUnitsOf(l) > 0n);
                  if (hasAdvanced) setClearConfirmOpen(true);
                  else restart();
                }}
                title="Descartar el borrador actual y empezar una compra nueva"
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border bg-card px-2 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
              >
                <RotateCcw className="h-3 w-3" />
                <span>{"Limpiar"}</span>
              </button>
            )}
          </div>
          <div className="space-y-2 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">{"Líneas"}</span>
              <span data-purchase-summary-lines="true" className="font-medium tabular-nums">{lines.length}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">{"Unidades"}</span>
              <span className="font-medium tabular-nums">{units === "—" ? units : formatNumber(units)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">
                {"Nuevos en catálogo"}
              </span>
              <span className="font-medium">
                {new Set(pricedLines.filter(l => !l.existing).map(l => l.code)).size}
              </span>
            </div>
          </div>
          {duplicateInfo.groups.length > 0 && (
            <div role="status" className="space-y-1.5 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-400">
              <div className="flex items-center justify-between gap-2 font-semibold">
                <span className="inline-flex items-center gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  <span>
                    {duplicateInfo.groups.length === 1
                      ? "1 artículo duplicado en la compra"
                      : `${duplicateInfo.groups.length} artículos duplicados en la compra`}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => setOnlyDuplicates((v) => !v)}
                  className="underline hover:opacity-80"
                >
                  {onlyDuplicates ? "Ver todos" : "Ver"}
                </button>
              </div>
              <p className="leading-snug text-foreground/80">
                {"Revisa las filas repetidas: pueden afectar el cuadre exacto contra la factura física."}
              </p>
              <ul className="space-y-0.5 text-[11px] tabular-nums">
                {duplicateInfo.groups.slice(0, 3).map((g) => (
                  <li key={g.idKey} className="truncate">
                    {`• ${g.name} (×${g.count} · ${formatNumber(g.totalQuantity)} uds.)`}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p className="text-xs text-muted-foreground">
            {condition === "credito"
              ? "Se creará una cuenta por pagar al suplidor."
              : "Se registra como compra al contado."}{" "}
            {"Las existencias, costos y precios se actualizan al subir."}
          </p>
        </div>
        <div className="space-y-3">
          {adjustmentCents !== 0n && linesSubtotal !== null && (
            <div className="space-y-1.5 rounded-xl border border-border bg-muted/40 px-3.5 py-2.5 text-xs tabular-nums">
              <div className="flex justify-between text-muted-foreground">
                <span>{"Subtotal artículos"}</span>
                <span>{formatMoney(linesSubtotal)}</span>
              </div>
              <div className="flex items-center justify-between gap-2 font-medium text-primary">
                <span className="truncate">
                  {invoiceAdjustmentNote.trim() ? `Ajuste (${invoiceAdjustmentNote.trim()})` : "Ajuste en factura"}
                </span>
                <div className="flex shrink-0 items-center gap-2">
                  <span>
                    {adjustmentCents < 0n
                      ? `− ${formatMoney(decimalUnits(-adjustmentCents, 2))}`
                      : `+ ${formatMoney(decimalUnits(adjustmentCents, 2))}`}
                  </span>
                  <button
                    type="button"
                    disabled={locked}
                    onClick={() => {
                      setInvoiceAdjustment("");
                      setInvoiceAdjustmentNote("");
                    }}
                    className="text-[11px] underline opacity-80 hover:opacity-100"
                  >
                    {"Quitar"}
                  </button>
                </div>
              </div>
              <Input
                type="text"
                maxLength={200}
                disabled={locked}
                aria-label="Motivo del ajuste o descuento"
                value={invoiceAdjustmentNote}
                onChange={(e) => setInvoiceAdjustmentNote(e.target.value)}
                placeholder="Motivo opcional (ej. Black Friday, flete)"
                className="mt-1 h-7 rounded-lg bg-card px-2.5 text-[11px]"
              />
            </div>
          )}
          <div className="rounded-xl bg-accent px-4 py-3.5">
            <p className="text-xs font-medium uppercase tracking-wider text-accent-foreground/80">
              {"Total compra"}
            </p>
            {total === null ? (
              <p className="text-[30px] leading-tight text-primary">{"—"}</p>
            ) : (
              <MoneyDisplay
                value={total}
                className="text-[30px] leading-tight text-primary"
                symbolClassName="text-primary/70"
                centsClassName="text-primary/50"
              />
            )}
          </div>
          {lines.length > 0 && (
            <div className="space-y-2 rounded-xl border border-border bg-muted/40 p-3">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="purchase-paper-total" className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                  <Scale className="h-3.5 w-3.5 text-muted-foreground" />
                  <span>{"Total factura en papel"}</span>
                </label>
                {paperTotal && (
                  <button
                    type="button"
                    onClick={() => setPaperTotal("")}
                    className="text-[11px] text-muted-foreground hover:text-foreground"
                  >
                    {"Limpiar"}
                  </button>
                )}
              </div>
              <Input
                id="purchase-paper-total"
                type="text"
                inputMode="decimal"
                autoComplete="off"
                disabled={locked}
                value={paperTotal}
                onChange={(e) => setPaperTotal(e.target.value)}
                placeholder="Ej. 12450.00"
                className="h-9 rounded-lg bg-card text-right font-mono text-sm tabular-nums"
              />
              {paperComparison.active && (
                paperComparison.invalid ? (
                  <p className="text-xs text-primary">{paperComparison.error}</p>
                ) : paperComparison.status === "exact" ? (
                  <p className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700 dark:text-emerald-400">
                    <CircleCheck className="h-3.5 w-3.5 shrink-0" />
                    <span>{"Cuadrada exacta con la factura en papel"}</span>
                  </p>
                ) : (
                  <div className="space-y-2 text-xs">
                    <p className={cn(
                      "font-medium tabular-nums",
                      paperComparison.status === "small-diff"
                        ? "text-amber-700 dark:text-amber-400"
                        : "text-primary",
                    )}>
                      {paperComparison.diffCents > 0n
                        ? `Faltan ${formatMoney(paperComparison.absDiffMoney)} respecto al papel`
                        : `Sobran ${formatMoney(paperComparison.absDiffMoney)} respecto al papel`}
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={locked || Boolean(adjustmentError)}
                      onClick={applyPaperInvoiceAdjustment}
                      title="Cuadra el total de esta factura con el papel sin alterar los costos del catálogo"
                      className="h-8 w-full rounded-lg bg-card text-xs font-semibold"
                    >
                      <Scale className="h-3.5 w-3.5" />
                      <span>{`Ajustar diferencia (${paperComparison.signedDiffMoney})`}</span>
                    </Button>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                      <button
                        type="button"
                        disabled={locked}
                        onClick={applyProratedCostAdjustment}
                        className="font-medium text-muted-foreground underline hover:text-foreground disabled:opacity-50"
                      >
                        {"Repartir diferencia en los costos"}
                      </button>
                      {paperComparison.status === "small-diff" && paperComparison.adjustment && (
                        <button
                          type="button"
                          disabled={locked}
                          onClick={applyPaperAdjustment}
                          className="font-medium text-muted-foreground underline hover:text-foreground disabled:opacity-50"
                        >
                          {"En 1 línea"}
                        </button>
                      )}
                    </div>
                  </div>
                )
              )}
            </div>
          )}
          {tried && lines.length === 0 && (
            <p className="text-xs font-medium text-primary">
              {"Agrega al menos un artículo."}
            </p>
          )}
          {(error || totalError) && <p role="alert" className="text-xs font-medium text-primary">{error || totalError}</p>}
          {!locked && changedLines.length > 0 && (
            <div role="alert" data-purchase-changed-summary className="space-y-2 rounded-xl border border-primary/30 bg-primary/10 p-3 text-xs">
              <p className="font-medium text-primary">
                {changedLines.length === 1
                  ? "1 artículo de esta compra cambió en el catálogo."
                  : `${changedLines.length} artículos de esta compra cambiaron en el catálogo.`}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" size="sm" onClick={focusFirstChangedLine}>
                  Revisar en la tabla
                </Button>
                {allChangedCanKeepValues && (
                  <Button type="button" variant="outline" size="sm" onClick={keepAllChangedLineValues}>
                    {changedLines.length === 1
                      ? "Conservar mis valores (1)"
                      : `Conservar mis valores (${changedLines.length})`}
                  </Button>
                )}
              </div>
            </div>
          )}
          {databaseChanged && <div role="alert" className="space-y-2 text-sm">
            <p>La base de datos cambió. Revisa esta compra antes de iniciar otra.</p>
            <Button variant="outline" onClick={restart}>Iniciar otra compra</Button>
          </div>}
          <Button
            data-purchase-submit="true"
            className="h-12 w-full rounded-xl text-[15px] font-semibold shadow-md shadow-primary/20"
            onClick={submit}
            disabled={sending || databaseChanged || (!retryInput && (hasInvalidLine || hasStuckPending || runtime?.connection === "unavailable"))}
          >
            <Upload />
            {sending ? "Confirmando compra…" : retryInput ? "Reintentar compra" : "Subir factura al inventario"}
          </Button>
        </div>
      </div>
      <CatalogBrowserDialog
        open={catalogOpen}
        onOpenChange={(next) => {
          setCatalogOpen(next);
          if (!next && !isTouchMobile()) {
            window.requestAnimationFrame(() => codeRef.current?.focus());
          }
        }}
        products={products}
        mode="purchase"
        showCosts={true}
        initialQuery={catalogSeed}
        supplierName={supplier?.name || ""}
        listPriceForProduct={formula ? (p) => purchaseListFromCost(p.costExact ?? String(p.cost), formula) : null}
        existingQuantities={existingPurchaseQuantities}
        onQuickAdd={quickAddFromCatalog}
        onSelect={pickProduct}
      />
      {isRestockDialogOpen && restockInsights && (
        <RestockRecommendationsDialog
          open={true}
          onOpenChange={(next) => {
            setRestockDialogOpen(next);
            if (!next && !isTouchMobile()) {
              window.requestAnimationFrame(() => codeRef.current?.focus());
            }
          }}
          insights={restockInsights}
          existingQuantities={existingPurchaseQuantities}
          onAddToPurchase={quickAddFromCatalog}
          onApplySuggestedMin={onApplySuggestedMin ? async (product, suggestedMin) => {
          const res = await onApplySuggestedMin(product, suggestedMin);
          const fresh = res?.state?.productos?.find((p) => p.id === product.id);
          const nextVersion = fresh?.version ?? (product.version != null ? product.version + 1 : null);
          if (nextVersion != null) {
            setLines((prev) =>
              prev.map((l) =>
                l.productId === product.id && l.productVersion === product.version
                  ? { ...l, productVersion: nextVersion, minStock: formatMinStockDraft(suggestedMin) }
                  : l,
              ),
            );
          }
          return res;
        } : null}
        />
      )}
      {saveHeldPurchase && heldDialogOpen && (
        <HeldPurchasesDialog
          open={true}
          onOpenChange={(next) => {
            setHeldDialogOpen(next);
            if (!next && !isTouchMobile()) {
              window.requestAnimationFrame(() => codeRef.current?.focus());
            }
          }}
          hasCurrentItems={lines.length > 0}
          currentItemCount={lines.length}
          currentTotal={total}
          supplierName={supplier?.name || ""}
          invoice={invoice.trim()}
          activeHoldId={activeHoldId}
          activeHoldLabel={activeHoldLabel}
          busy={holdBusy || sending}
          heldPurchases={heldPurchases}
          onHoldCurrent={holdCurrentPurchase}
          onResume={resumeHeldPurchase}
          onRename={renameHeldPurchase}
          onRemove={removeHeldPurchase}
        />
      )}
      <ConfirmDialog
        open={Boolean(lineToRemove)}
        onOpenChange={(next) => {
          if (!next && !revertingStock) setLineToRemove(null);
        }}
        title="¿Quitar artículo de la compra?"
        description={(() => {
          if (!lineToRemove) return "";
          const base = `${lineToRemove.code ? lineToRemove.code + " · " : ""}${lineToRemove.name}`;
          const live = lines.find((l) => l.key === lineToRemove.key);
          const applied = appliedStockUnitsOf(live);
          return applied > 0n
            ? `${base} · Se revertirán ${formatNumber(decimalUnits(applied, 2))} uds. adelantadas del inventario.`
            : base;
        })()}
        confirmLabel={revertingStock ? "Revirtiendo…" : "Quitar"}
        onConfirm={async () => {
          if (!lineToRemove || revertingStockRef.current) return;
          const targetKey = lineToRemove.key;
          revertingStockRef.current = true;
          setRevertingStock(true);
          try {
            const res = await revertLineAdvancedStock(targetKey, "Reversión línea retirada de compra");
            if (!res?.ok) return;
            clearLineCatalogStatus(targetKey);
            setLines((prev) => prev.filter((x) => x.key !== targetKey));
            setLineToRemove(null);
          } finally {
            revertingStockRef.current = false;
            setRevertingStock(false);
          }
        }}
      />
      <ConfirmDialog
        open={clearConfirmOpen}
        onOpenChange={(next) => {
          if (!next && !revertingStock) setClearConfirmOpen(false);
        }}
        title="¿Descartar este borrador de compra?"
        description="Los artículos con existencia adelantada volverán a su existencia anterior en el inventario antes de limpiar el borrador."
        confirmLabel={revertingStock ? "Revirtiendo…" : "Descartar y revertir"}
        onConfirm={async () => {
          if (revertingStockRef.current) return;
          revertingStockRef.current = true;
          setRevertingStock(true);
          try {
            clearAllAutoSaveTimers();
            await flushAutoSaveCatalog();
            const keysToRevert = linesRef.current
              .filter((l) => appliedStockUnitsOf(l) > 0n)
              .map((l) => l.key);
            let allReverted = true;
            for (const k of keysToRevert) {
              const res = await revertLineAdvancedStock(k, "Reversión borrador de compra descartado");
              if (!res?.ok) {
                allReverted = false;
                break;
              }
              clearLineCatalogStatus(k);
              setLines((prev) => prev.filter((x) => x.key !== k));
            }
            if (allReverted) {
              restart();
              setClearConfirmOpen(false);
            }
          } finally {
            revertingStockRef.current = false;
            setRevertingStock(false);
          }
        }}
      />
    </div>
  );
}
export { PurchaseEntryForm };
