import { compactSearchText, normalizeSearchText } from "../data/product-search.js";

/**
 * Indexa referencia y códigos alternativos por `productId` para poder encontrar facturas
 * buscando por código principal, código alternativo, referencia o nombre del repuesto.
 */
export function buildSalesProductLookup(products = []) {
  const map = new Map();
  if (!Array.isArray(products)) return map;
  for (let i = 0; i < products.length; i += 1) {
    const p = products[i];
    if (!p || p.id == null) continue;
    const refNorm = p.reference ? normalizeSearchText(p.reference) : "";
    const refCompact = refNorm ? compactSearchText(refNorm) : "";
    const altCodes = Array.isArray(p.altCodes) ? p.altCodes : [];
    const altsNorm = altCodes.map((c) => normalizeSearchText(c)).filter(Boolean);
    const altsCompact = altsNorm.map((c) => compactSearchText(c)).filter(Boolean);
    map.set(p.id, { refNorm, refCompact, altsNorm, altsCompact });
  }
  return map;
}

function lineMatchesQuery(line, qNorm, qCompact, tokens, productLookup) {
  if (!line) return false;
  const codeNorm = normalizeSearchText(line.code || "");
  if (codeNorm && (codeNorm.includes(qNorm) || (qCompact && compactSearchText(codeNorm).includes(qCompact)))) {
    return true;
  }
  const prodMeta = line.productId != null && productLookup ? productLookup.get(line.productId) : null;
  if (prodMeta) {
    if (prodMeta.refNorm && (prodMeta.refNorm.includes(qNorm) || (qCompact && prodMeta.refCompact.includes(qCompact)))) {
      return true;
    }
    for (let i = 0; i < prodMeta.altsNorm.length; i += 1) {
      if (prodMeta.altsNorm[i].includes(qNorm)) return true;
    }
    if (qCompact) {
      for (let i = 0; i < prodMeta.altsCompact.length; i += 1) {
        if (prodMeta.altsCompact[i].includes(qCompact)) return true;
      }
    }
  }
  const nameNorm = normalizeSearchText(line.name || "");
  if (nameNorm) {
    if (tokens.length <= 1) {
      if (nameNorm.includes(qNorm)) return true;
    } else {
      const hay = `${codeNorm} ${prodMeta?.refNorm ?? ""} ${nameNorm}`;
      if (tokens.every((t) => hay.includes(t))) return true;
    }
  }
  return false;
}

/**
 * Evalúa si una factura coincide por encabezado (número, NCF, cliente) o por alguno de sus artículos vendidos.
 */
export function matchSaleByQuery(sale, rawQuery, productLookup = null) {
  const qNorm = normalizeSearchText(rawQuery || "").trim();
  if (!qNorm) return { matched: true, headerMatch: false, matchedLines: [] };
  const qCompact = compactSearchText(qNorm);
  const tokens = qNorm.split(/\s+/).filter(Boolean);

  const numNorm = normalizeSearchText(sale?.number || "");
  const ncfNorm = normalizeSearchText(sale?.ncf || "");
  const custNorm = normalizeSearchText(sale?.customerName || "");
  const headerMatch =
    (Boolean(numNorm) && (numNorm.includes(qNorm) || (qCompact && compactSearchText(numNorm).includes(qCompact)))) ||
    (Boolean(ncfNorm) && (ncfNorm.includes(qNorm) || (qCompact && compactSearchText(ncfNorm).includes(qCompact)))) ||
    (Boolean(custNorm) && (tokens.length <= 1 ? custNorm.includes(qNorm) : tokens.every((t) => custNorm.includes(t))));

  const matchedLines = [];
  const lines = sale?.lines ?? [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lineMatchesQuery(lines[i], qNorm, qCompact, tokens, productLookup)) {
      matchedLines.push(lines[i]);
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
