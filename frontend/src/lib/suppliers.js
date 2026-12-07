const LEADING_SUPPLIER_NUMBER = /^\s*(\d+)(?:$|[\s\-.)/:]+)/;
const LEADING_FORMULA_PREFIX = /^\s*f[oó]rmula\s+/i;
const ORPHAN_NUMBERED_FORMULA = /^\s*f[oó]rmula\s+\d+(?:$|[\s\-.)/:]+)/i;
const supplierCollator = new Intl.Collator('es', { numeric: true, sensitivity: 'base' });

function normalizeSearchText(value) {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export function stripFormulaPrefix(name) {
  return String(name ?? '').replace(LEADING_FORMULA_PREFIX, '').trim();
}

export function leadingSupplierNumber(name) {
  if (typeof name !== 'string') return null;
  const match = LEADING_SUPPLIER_NUMBER.exec(name);
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * Ordena suplidores por su prefijo numérico inicial (00, 01, 02, ..., 06, ..., 10, ...)
 * de menor a mayor; los que no tienen número al inicio quedan al final en orden alfabético.
 */
export function compareSuppliers(a, b) {
  const nameA = (a?.name ?? a?.nombre ?? '').trim();
  const nameB = (b?.name ?? b?.nombre ?? '').trim();
  const numA = leadingSupplierNumber(nameA);
  const numB = leadingSupplierNumber(nameB);
  if (numA !== null && numB !== null) {
    if (numA !== numB) return numA - numB;
  } else if (numA !== null) {
    return -1;
  } else if (numB !== null) {
    return 1;
  }
  const byName = supplierCollator.compare(nameA, nameB);
  if (byName !== 0) return byName;
  return (Number(a?.id) || 0) - (Number(b?.id) || 0);
}

/**
 * Ordena fórmulas de precio usando el mismo criterio numérico que Suplidores/Compras,
 * ignorando el prefijo opcional "Fórmula ".
 */
export function compareFormulas(a, b) {
  return compareSuppliers(
    { name: stripFormulaPrefix(a?.sortName ?? a?.name ?? a?.nombre ?? ''), id: a?.id },
    { name: stripFormulaPrefix(b?.sortName ?? b?.name ?? b?.nombre ?? ''), id: b?.id },
  );
}

/**
 * Construye la lista ordenada de opciones de fórmula de precio sincronizada con los
 * nombres y números actuales de Suplidores (igual que en Compras).
 * - Si un suplidor fue renombrado (p. ej. 00 -> 33), usa su nombre actual y lo ordena en 33.
 * - Si un suplidor numerado fue eliminado dejando su fórmula vieja "Fórmula 00 ..." huérfana,
 *   la omite cuando existen fórmulas enlazadas a suplidores activos.
 * - Conserva fórmulas generales o de prueba sin suplidor asignado.
 */
export function buildFormulaOptions(formulas = [], suppliers = [], formatSummary = null) {
  const activeFormulas = Array.isArray(formulas) ? formulas : [];
  const activeSuppliers = Array.isArray(suppliers) ? [...suppliers].sort(compareSuppliers) : [];
  const formulaById = new Map(activeFormulas.map((f) => [String(f.id), f]));
  const linkedFormulaIds = new Set();
  const options = [];

  for (const supplier of activeSuppliers) {
    if (supplier?.formulaId == null) continue;
    const formula = formulaById.get(String(supplier.formulaId));
    if (!formula) continue;
    linkedFormulaIds.add(String(formula.id));
    const summary = typeof formatSummary === 'function' ? formatSummary(formula) : '';
    options.push({
      key: `supplier:${supplier.id}:formula:${formula.id}`,
      formulaId: String(formula.id),
      supplierId: String(supplier.id),
      label: String(supplier.name ?? '').trim() || stripFormulaPrefix(formula.name),
      formulaName: String(formula.name ?? ''),
      summary,
      rnc: supplier.rnc ?? '',
      contact: supplier.contact ?? '',
      formula,
      linked: true,
    });
  }

  const hasLinkedSuppliers = linkedFormulaIds.size > 0;
  for (const formula of activeFormulas) {
    if (linkedFormulaIds.has(String(formula.id))) continue;
    const rawName = String(formula.name ?? '').trim();
    if (hasLinkedSuppliers && ORPHAN_NUMBERED_FORMULA.test(rawName)) continue;
    const summary = typeof formatSummary === 'function' ? formatSummary(formula) : '';
    options.push({
      key: `formula:${formula.id}`,
      formulaId: String(formula.id),
      supplierId: null,
      label: rawName || `Fórmula ${formula.id}`,
      formulaName: rawName,
      summary,
      rnc: '',
      contact: '',
      formula,
      linked: false,
    });
  }

  options.sort((a, b) => compareSuppliers(
    { name: stripFormulaPrefix(a.label), id: a.formula?.id },
    { name: stripFormulaPrefix(b.label), id: b.formula?.id },
  ));

  return options;
}

/**
 * Filtra opciones de fórmula por número de compañía, nombre, RNC, contacto o resumen.
 * Prioriza coincidencia exacta del prefijo numérico cuando el usuario escribe solo dígitos (p. ej. "6" o "06").
 */
export function filterFormulaOptions(options = [], query = '') {
  const clean = normalizeSearchText(query);
  if (!clean) return options;
  const tokens = clean.split(/\s+/).filter(Boolean);
  const digitsOnly = /^\d+$/.test(clean) ? Number.parseInt(clean, 10) : null;

  const matched = [];
  for (let i = 0; i < options.length; i++) {
    const opt = options[i];
    const haystack = normalizeSearchText([
      opt.label,
      opt.formulaName,
      opt.rnc,
      opt.contact,
      opt.summary,
    ].filter(Boolean).join(' '));
    const num = leadingSupplierNumber(stripFormulaPrefix(opt.label));
    const numExact = digitsOnly !== null && num === digitsOnly;
    const matchesTokens = tokens.every((tok) => haystack.includes(tok));
    if (!matchesTokens && !numExact) continue;

    let rank = 2;
    if (numExact) rank = 0;
    else if (normalizeSearchText(opt.label).startsWith(clean)) rank = 1;
    matched.push({ opt, rank, index: i });
  }

  matched.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return matched.map((item) => item.opt);
}
