const PURCHASE_DRAFT_PREFIX = 'felix-compra-borrador:';

export function hasPurchaseDraftContent(draft) {
  if (!draft || typeof draft !== 'object') return false;
  if (Number.isSafeInteger(draft.activeHoldId) && draft.activeHoldId > 0) return true;
  if (Array.isArray(draft.lines) && draft.lines.length > 0) return true;
  if (typeof draft.supplierId === 'string' && draft.supplierId.trim() !== '') return true;
  if (typeof draft.invoice === 'string' && draft.invoice.trim() !== '') return true;
  if (typeof draft.paperTotal === 'string' && draft.paperTotal.trim() !== '') return true;
  if (typeof draft.invoiceAdjustment === 'string' && draft.invoiceAdjustment.trim() !== '') return true;
  if (typeof draft.invoiceAdjustmentNote === 'string' && draft.invoiceAdjustmentNote.trim() !== '') return true;
  if (draft.entry && typeof draft.entry === 'object') {
    if (typeof draft.entry.code === 'string' && draft.entry.code.trim() !== '') return true;
    if (typeof draft.entry.name === 'string' && draft.entry.name.trim() !== '') return true;
    if (typeof draft.entry.reference === 'string' && draft.entry.reference.trim() !== '') return true;
  }
  return false;
}

function sanitizeSnapshot(snap) {
  if (!snap || typeof snap !== 'object' || Array.isArray(snap)) return null;
  if (typeof snap.code !== 'string' || typeof snap.name !== 'string') return null;
  return {
    code: snap.code,
    reference: typeof snap.reference === 'string' ? snap.reference : '',
    name: snap.name,
    cost: typeof snap.cost === 'string' ? snap.cost : '',
    p1: typeof snap.p1 === 'string' ? snap.p1 : '',
    p2: typeof snap.p2 === 'string' ? snap.p2 : '',
    p3: typeof snap.p3 === 'string' ? snap.p3 : '',
    minStock: typeof snap.minStock === 'string' ? snap.minStock : '',
  };
}

function sanitizeLine(line) {
  if (!line || typeof line !== 'object' || typeof line.key !== 'string') return null;
  const catalogSnapshot = sanitizeSnapshot(line.catalogSnapshot);
  return {
    key: line.key,
    productId: Number.isSafeInteger(line.productId) ? line.productId : null,
    productVersion: Number.isSafeInteger(line.productVersion) ? line.productVersion : null,
    catalogPrices: line.catalogPrices && typeof line.catalogPrices === 'object' ? line.catalogPrices : undefined,
    ...(catalogSnapshot ? { catalogSnapshot } : {}),
    code: typeof line.code === 'string' ? line.code : '',
    reference: typeof line.reference === 'string' ? line.reference : '',
    name: typeof line.name === 'string' ? line.name : '',
    category: typeof line.category === 'string' ? line.category : 'Motor',
    quantity: typeof line.quantity === 'string' ? line.quantity : String(line.quantity ?? '1'),
    appliedStockQty: typeof line.appliedStockQty === 'string' ? line.appliedStockQty : (Number(line.appliedStockQty) > 0 ? String(line.appliedStockQty) : '0'),
    minStock: typeof line.minStock === 'string' ? line.minStock : (line.minStock != null ? String(line.minStock) : ''),
    listPrice: typeof line.listPrice === 'string' ? line.listPrice : '',
    listPriceAuto: Boolean(line.listPriceAuto),
    cost: typeof line.cost === 'string' ? line.cost : String(line.cost ?? ''),
    costManual: Boolean(line.costManual),
    overrides: line.overrides && typeof line.overrides === 'object' && !Array.isArray(line.overrides)
      ? line.overrides
      : {},
  };
}

function sanitizeEntry(entry, emptyEntry) {
  if (!entry || typeof entry !== 'object') return emptyEntry;
  const catalogSnapshot = sanitizeSnapshot(entry.catalogSnapshot);
  return {
    ...emptyEntry,
    ...(Number.isSafeInteger(entry.productId) ? { productId: entry.productId } : {}),
    ...(Number.isSafeInteger(entry.productVersion) ? { productVersion: entry.productVersion } : {}),
    ...(entry.catalogPrices && typeof entry.catalogPrices === 'object' ? { catalogPrices: entry.catalogPrices } : {}),
    ...(catalogSnapshot ? { catalogSnapshot } : {}),
    code: typeof entry.code === 'string' ? entry.code : '',
    reference: typeof entry.reference === 'string' ? entry.reference : '',
    name: typeof entry.name === 'string' ? entry.name : '',
    category: typeof entry.category === 'string' ? entry.category : emptyEntry.category,
    quantity: typeof entry.quantity === 'string' ? entry.quantity : emptyEntry.quantity,
    minStock: typeof entry.minStock === 'string' ? entry.minStock : (entry.minStock != null ? String(entry.minStock) : ''),
    listPrice: typeof entry.listPrice === 'string' ? entry.listPrice : '',
    listPriceAuto: Boolean(entry.listPriceAuto),
    cost: typeof entry.cost === 'string' ? entry.cost : '',
    costManual: Boolean(entry.costManual),
  };
}

export function readPurchaseDraft(databaseId, emptyEntry) {
  if (!databaseId) return null;
  const key = PURCHASE_DRAFT_PREFIX + databaseId;
  let stored = null;
  try {
    if (typeof localStorage !== 'undefined') {
      stored = localStorage.getItem(key);
    }
    if (!stored && typeof sessionStorage !== 'undefined') {
      stored = sessionStorage.getItem(key);
      if (stored && typeof localStorage !== 'undefined') {
        localStorage.setItem(key, stored);
        sessionStorage.removeItem(key);
      }
    }
  } catch {
    return null;
  }
  if (!stored) return null;
  try {
    const raw = JSON.parse(stored);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const isoDate = (value) => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null);
    const draft = {
      supplierId: typeof raw.supplierId === 'string' ? raw.supplierId : '',
      invoice: typeof raw.invoice === 'string' ? raw.invoice : '',
      invoiceDate: isoDate(raw.invoiceDate),
      condition: raw.condition === 'contado' ? 'contado' : 'credito',
      dueDate: isoDate(raw.dueDate),
      dueDateManual: Boolean(raw.dueDateManual),
      entry: sanitizeEntry(raw.entry, emptyEntry),
      lines: Array.isArray(raw.lines) ? raw.lines.map(sanitizeLine).filter(Boolean) : [],
      paperTotal: typeof raw.paperTotal === 'string' ? raw.paperTotal : '',
      invoiceAdjustment: typeof raw.invoiceAdjustment === 'string' ? raw.invoiceAdjustment : '',
      invoiceAdjustmentNote: typeof raw.invoiceAdjustmentNote === 'string' ? raw.invoiceAdjustmentNote : '',
      activeHoldId: Number.isSafeInteger(raw.activeHoldId) && raw.activeHoldId > 0 ? raw.activeHoldId : null,
      activeHoldVersion: Number.isSafeInteger(raw.activeHoldVersion) && raw.activeHoldVersion > 0 ? raw.activeHoldVersion : null,
      activeHoldLabel: typeof raw.activeHoldLabel === 'string' ? raw.activeHoldLabel : '',
    };
    return hasPurchaseDraftContent(draft) ? draft : null;
  } catch {
    return null;
  }
}

export function writePurchaseDraft(databaseId, draft) {
  if (!databaseId) return;
  const key = PURCHASE_DRAFT_PREFIX + databaseId;
  try {
    if (!hasPurchaseDraftContent(draft)) {
      if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
      if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(key);
    } else if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, JSON.stringify(draft));
    } else if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(key, JSON.stringify(draft));
    }
  } catch {
    /* Optional local storage. */
  }
}

export function clearPurchaseDraft(databaseId) {
  if (!databaseId) return;
  const key = PURCHASE_DRAFT_PREFIX + databaseId;
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(key);
    if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(key);
  } catch {
    /* Optional local storage. */
  }
}
