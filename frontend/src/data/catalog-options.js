// Categorías de la referencia de Polymet usada en las pruebas visuales.
export const CATEGORIES = [
  "Motor",
  "Frenos",
  "Transmisión",
  "Eléctrico",
  "Lubricantes",
  "Llantas",
  "Accesorios",
];

const categoryCollator = new Intl.Collator('es', { sensitivity: 'base' });

export function catalogCategories(state) {
  const used = new Set();
  for (const product of state?.productos ?? []) {
    const clean = typeof product.categoria === 'string' ? product.categoria.trim() : '';
    if (clean) used.add(clean);
  }
  return [...used].sort((a, b) => categoryCollator.compare(a, b));
}
