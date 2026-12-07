import { compactSearchText, normalizeSearchText } from "../data/product-search.js";

const productLookupCache = new WeakMap();
const saleSearchCache = new WeakMap();

/**
 * Indexa referencia y códigos alternativos por `productId` para poder encontrar facturas
 * buscando por código principal, código alternativo, referencia o nombre del repuesto.
 * Memoizado por referencia del catálogo (WeakMap).
 */
export function buildSalesProductLookup(products = []) {
  if (!Array.isArray(products) || products.length === 0) return new Map();
  let map = productLookupCache.get(products);
  if (map) return map;
  map = new Map();
  for (let i = 0; i < products.length; i += 1) {
    const p = products[i];
    if (!p || p.id == null) continue;
    const refNorm = p.reference ? normalizeSearchText(p.reference) : "";
    const refCompact = refNorm ? compactSearchText(refNorm) : "";
    const altCodes = Array.isArray(p.altCodes) ? p.altCodes : [];
    let altsNorm = null;
    let altsCompact = null;
    if (altCodes.length > 0) {
      altsNorm = [];
      altsCompact = [];
      for (let j = 0; j < altCodes.length; j += 1) {
        const norm = normalizeSearchText(altCodes[j]);
        if (!norm) continue;
        altsNorm.push(norm);
        const comp = compactSearchText(norm);
        if (comp) altsCompact.push(comp);
      }
    }
    map.set(p.id, { refNorm, refCompact, altsNorm, altsCompact });
  }
  productLookupCache.set(products, map);
  return map;
}

export function parseSaleQuery(rawQuery) {
  const qNorm = normalizeSearchText(rawQuery || "").trim();
  if (!qNorm) return { qNorm: "", qCompact: "", tokens: [] };
  const qCompact = compactSearchText(qNorm);
  const tokens = qNorm.split(/\s+/).filter(Boolean);
  return { qNorm, qCompact, tokens };
}

function getIndexedSale(sale) {
  let entry = saleSearchCache.get(sale);
  if (entry) return entry;
  const numNorm = normalizeSearchText(sale.number || "");
  const ncfNorm = normalizeSearchText(sale.ncf || "");
  const custNorm = normalizeSearchText(sale.customerName || "");
  const rawLines = sale.lines ?? [];
  const lines = new Array(rawLines.length);
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    const codeNorm = line ? normalizeSearchText(line.code || "") : "";
    const nameNorm = line ? normalizeSearchText(line.name || "") : "";
    lines[i] = {
      line,
      productId: line?.productId ?? null,
      codeNorm,
      codeCompact: codeNorm ? compactSearchText(codeNorm) : "",
      nameNorm,
    };
  }
  entry = {
    numNorm,
    numCompact: numNorm ? compactSearchText(numNorm) : "",
    ncfNorm,
    ncfCompact: ncfNorm ? compactSearchText(ncfNorm) : "",
    custNorm,
    lines,
  };
  saleSearchCache.set(sale, entry);
  return entry;
}

function indexedLineMatchesQuery(item, qNorm, qCompact, tokens, productLookup) {
  if (!item.line) return false;
  if (item.codeNorm && (item.codeNorm.includes(qNorm) || (qCompact && item.codeCompact.includes(qCompact)))) {
    return true;
  }
  const prodMeta = item.productId != null && productLookup ? productLookup.get(item.productId) : null;
  if (prodMeta) {
    if (prodMeta.refNorm && (prodMeta.refNorm.includes(qNorm) || (qCompact && prodMeta.refCompact.includes(qCompact)))) {
      return true;
    }
    const altsNorm = prodMeta.altsNorm;
    if (altsNorm) {
      for (let i = 0; i < altsNorm.length; i += 1) {
        if (altsNorm[i].includes(qNorm)) return true;
      }
    }
    const altsCompact = prodMeta.altsCompact;
    if (qCompact && altsCompact) {
      for (let i = 0; i < altsCompact.length; i += 1) {
        if (altsCompact[i].includes(qCompact)) return true;
      }
    }
  }
  if (item.nameNorm) {
    if (tokens.length <= 1) {
      if (item.nameNorm.includes(qNorm)) return true;
    } else {
      const hay = `${item.codeNorm} ${prodMeta?.refNorm ?? ""} ${item.nameNorm}`;
      let allMatch = true;
      for (let i = 0; i < tokens.length; i += 1) {
        if (!hay.includes(tokens[i])) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) return true;
    }
  }
  return false;
}

/**
 * Evalúa si una factura coincide por encabezado (número, NCF, cliente) o por alguno de sus artículos vendidos.
 * Acepta texto crudo o consulta ya parseada por `parseSaleQuery` para evitar normalizar por cada factura.
 */
export function matchSaleByQuery(sale, rawOrParsedQuery, productLookup = null) {
  const parsed = typeof rawOrParsedQuery === "string"
    ? parseSaleQuery(rawOrParsedQuery)
    : (rawOrParsedQuery && typeof rawOrParsedQuery === "object" ? rawOrParsedQuery : parseSaleQuery(""));
  const { qNorm, qCompact, tokens } = parsed;
  if (!qNorm) return { matched: true, headerMatch: false, matchedLines: [] };
  if (!sale || typeof sale !== "object") return { matched: false, headerMatch: false, matchedLines: [] };

  const idx = getIndexedSale(sale);
  let custMatch = false;
  if (idx.custNorm) {
    if (tokens.length <= 1) {
      custMatch = idx.custNorm.includes(qNorm);
    } else {
      custMatch = true;
      for (let i = 0; i < tokens.length; i += 1) {
        if (!idx.custNorm.includes(tokens[i])) {
          custMatch = false;
          break;
        }
      }
    }
  }
  const headerMatch =
    (Boolean(idx.numNorm) && (idx.numNorm.includes(qNorm) || (qCompact && idx.numCompact.includes(qCompact)))) ||
    (Boolean(idx.ncfNorm) && (idx.ncfNorm.includes(qNorm) || (qCompact && idx.ncfCompact.includes(qCompact)))) ||
    custMatch;

  const matchedLines = [];
  const lines = idx.lines;
  for (let i = 0; i < lines.length; i += 1) {
    if (indexedLineMatchesQuery(lines[i], qNorm, qCompact, tokens, productLookup)) {
      matchedLines.push(lines[i].line);
    }
  }

  return {
    matched: headerMatch || matchedLines.length > 0,
    headerMatch,
    matchedLines,
  };
}

/**
 * Resume facturas y unidades/montos netos vendidos para las líneas que coincidieron con la búsqueda por artículo.
 */
export function summarizeMatchedSaleLines(entries = []) {
  let matchedLineInvoices = 0;
  let activeInvoices = 0;
  let netUnitsHundredths = 0;
  let netTotalCents = 0;

  for (let i = 0; i < entries.length; i += 1) {
    const { sale, matchedLines } = entries[i];
    if (!matchedLines || matchedLines.length === 0) continue;
    matchedLineInvoices += 1;
    if (sale.status === "anulada") continue;
    activeInvoices += 1;
    for (let j = 0; j < matchedLines.length; j += 1) {
      const line = matchedLines[j];
      const qty = Number(line.quantity) || 0;
      const returned = Number(line.returned) || 0;
      const netQty = Math.max(0, qty - returned);
      if (netQty <= 0) continue;
      netUnitsHundredths += Math.round(netQty * 100);
      const lineSub = Number(line.subtotal) || 0;
      const netSub = qty > 0 ? lineSub * (netQty / qty) : 0;
      netTotalCents += Math.round(netSub * 100);
    }
  }

  return {
    hasLineMatches: matchedLineInvoices > 0,
    invoiceCount: entries.length,
    matchedLineInvoices,
    activeInvoices,
    netUnits: Math.round(netUnitsHundredths) / 100,
    netTotal: Math.round(netTotalCents) / 100,
  };
}
