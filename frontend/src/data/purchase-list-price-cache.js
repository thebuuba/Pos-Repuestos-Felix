import { evaluatePurchaseDivision, purchaseCostFromList, purchaseListFromCost } from './operational-purchases.js';

const CACHE_PREFIX = 'felix-compra-plista:';
const MAX_ENTRIES = 1200;
const memoryCache = new Map();

function readStore(databaseId) {
  if (!databaseId || typeof localStorage === 'undefined') return { byId: {}, byCode: {} };
  try {
    const serialized = localStorage.getItem(CACHE_PREFIX + databaseId) || '';
    const cached = memoryCache.get(databaseId);
    if (cached && cached.serialized === serialized) return cached.store;
    if (!serialized) {
      const empty = { byId: {}, byCode: {} };
      memoryCache.set(databaseId, { serialized: '', store: empty });
      return empty;
    }
    const raw = JSON.parse(serialized);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { byId: {}, byCode: {} };
    const store = {
      byId: raw.byId && typeof raw.byId === 'object' && !Array.isArray(raw.byId) ? raw.byId : {},
      byCode: raw.byCode && typeof raw.byCode === 'object' && !Array.isArray(raw.byCode) ? raw.byCode : {},
    };
    memoryCache.set(databaseId, { serialized, store });
    return store;
  } catch {
    return { byId: {}, byCode: {} };
  }
}

function pruneMap(map) {
  const keys = Object.keys(map);
  if (keys.length <= MAX_ENTRIES) return map;
  keys.sort((a, b) => (map[b]?.updatedAt || 0) - (map[a]?.updatedAt || 0));
  const kept = {};
  for (let i = 0; i < MAX_ENTRIES; i++) kept[keys[i]] = map[keys[i]];
  return kept;
}

function writeStore(databaseId, store) {
  if (!databaseId || typeof localStorage === 'undefined') return;
  try {
    const cleanStore = {
      byId: pruneMap(store.byId),
      byCode: pruneMap(store.byCode),
    };
    const serialized = JSON.stringify(cleanStore);
    localStorage.setItem(CACHE_PREFIX + databaseId, serialized);
    memoryCache.set(databaseId, { serialized, store: cleanStore });
  } catch {
    /* Optional local storage. */
  }
}

function codeKey(code) {
  return String(code ?? '').trim().toLowerCase();
}

export function rememberProductListPrice(databaseId, { productId = null, code = '' }, rawListPrice, resolvedCost = '') {
  if (!databaseId) return;
  const trimmed = String(rawListPrice ?? '').trim();
  const idKey = productId != null && Number.isFinite(Number(productId)) ? String(productId) : '';
  const cKey = codeKey(code);
  if (!idKey && !cKey) return;

  const store = readStore(databaseId);
  const parsed = evaluatePurchaseDivision(trimmed);
  if (parsed.isExpression && !parsed.error) {
    const entry = {
      expr: trimmed,
      unitList: parsed.value,
      exactUnitList: parsed.exactValue,
      cost: String(resolvedCost ?? '').trim(),
      updatedAt: Date.now(),
    };
    if (idKey) store.byId[idKey] = entry;
    if (cKey) store.byCode[cKey] = entry;
    writeStore(databaseId, store);
    return;
  }

  // Si el usuario guardó explícitamente un P/Lista unitario normal (sin "/"), limpiar el paquete viejo.
  if (trimmed && !parsed.isExpression) {
    let changed = false;
    if (idKey && store.byId[idKey]) {
      delete store.byId[idKey];
      changed = true;
    }
    if (cKey && store.byCode[cKey]) {
      delete store.byCode[cKey];
      changed = true;
    }
    if (changed) writeStore(databaseId, store);
  }
}

export function readRememberedListPrice(databaseId, product) {
  if (!databaseId || !product) return null;
  const store = readStore(databaseId);
  const idKey = product.id != null ? String(product.id) : '';
  const cKey = codeKey(product.code);
  return (idKey && store.byId[idKey]) || (cKey && store.byCode[cKey]) || null;
}

/**
 * Devuelve el P/Lista inicial de un producto al cargarlo en Compras.
 * Si el artículo tiene una expresión de paquete guardada (ej. "157.70/12") cuyo costo
 * unitario sigue coincidiendo con el costo actual del producto, la devuelve tal cual
 * para que el dueño vea de inmediato el precio de caja/docena anterior sin tener que volver a dividir.
 */
export function resolveProductListPrice(product, formula, databaseId) {
  if (!product) return { listPrice: '', isPackage: false, unitList: '' };
  const currentCostRaw = product.costExact ?? String(product.cost ?? '');
  const currentCostNum = Number(currentCostRaw);
  const fallbackList = purchaseListFromCost(currentCostRaw, formula);

  const cached = readRememberedListPrice(databaseId, product);
  if (cached?.expr) {
    const parsed = evaluatePurchaseDivision(cached.expr);
    if (parsed.isExpression && !parsed.error) {
      let matchesCurrentCost = false;
      if (Number.isFinite(currentCostNum) && currentCostNum > 0) {
        try {
          const expectedCost = Number(purchaseCostFromList(parsed.exactValue, formula));
          if (Number.isFinite(expectedCost) && Math.abs(expectedCost - currentCostNum) <= 0.05) {
            matchesCurrentCost = true;
          }
        } catch {
          /* Ignore and fall back to cached cost match. */
        }
        if (!matchesCurrentCost && cached.cost) {
          const cachedCostNum = Number(cached.cost);
          if (Number.isFinite(cachedCostNum) && Math.abs(cachedCostNum - currentCostNum) <= 0.02) {
            matchesCurrentCost = true;
          }
        }
      }
      if (matchesCurrentCost) {
        return {
          listPrice: cached.expr,
          isPackage: true,
          unitList: parsed.value,
          exactUnitList: parsed.exactValue,
        };
      }
    }
  }

  return { listPrice: fallbackList, isPackage: false, unitList: fallbackList };
}
