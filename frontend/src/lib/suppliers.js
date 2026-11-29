const LEADING_SUPPLIER_NUMBER = /^\s*(\d+)(?:$|[\s\-.)/:]+)/;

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
  const byName = nameA.localeCompare(nameB, 'es', { numeric: true, sensitivity: 'base' });
  if (byName !== 0) return byName;
  return (Number(a?.id) || 0) - (Number(b?.id) || 0);
}
