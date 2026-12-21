const DEFAULT_BRAND = {
  slug: 'repuestos-felix',
  name: 'Repuestos Félix',
  shortName: 'Félix POS',
  logoPrefix: 'Rep.',
  logoAccent: 'Felix',
  phone: '829-782-3872',
  description: 'Ventas, inventario, compras, caja y cuentas de Repuestos Félix.',
  themeColor: '#c3131f',
};

const injected = typeof __APP_BRAND__ !== 'undefined' && __APP_BRAND__ && typeof __APP_BRAND__ === 'object'
  ? __APP_BRAND__
  : null;

export const APP_BRAND = {
  ...DEFAULT_BRAND,
  ...(injected || {}),
};

function normalizeBrandCompare(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function splitBrandTitle(name) {
  const clean = String(name || '').trim();
  if (!clean) return { logoPrefix: '', logoAccent: 'POS' };
  const parts = clean.split(/\s+/);
  if (parts.length === 1) return { logoPrefix: '', logoAccent: parts[0] };
  return {
    logoPrefix: parts.slice(0, -1).join(' ') + ' ',
    logoAccent: parts[parts.length - 1],
  };
}

export function resolveBrand(business = null) {
  const liveName = typeof business?.name === 'string' ? business.name.trim() : '';
  const livePhone = typeof business?.phone === 'string' ? business.phone.trim() : '';
  const hasCustomLiveName = Boolean(liveName) && normalizeBrandCompare(liveName) !== normalizeBrandCompare(APP_BRAND.name);
  const name = liveName || APP_BRAND.name;
  const { logoPrefix, logoAccent } = hasCustomLiveName
    ? splitBrandTitle(liveName)
    : { logoPrefix: APP_BRAND.logoPrefix, logoAccent: APP_BRAND.logoAccent };
  const shortName = hasCustomLiveName ? liveName : APP_BRAND.shortName;
  const phone = livePhone || (hasCustomLiveName ? '' : APP_BRAND.phone);
  return {
    ...APP_BRAND,
    name,
    shortName,
    logoPrefix,
    logoAccent,
    phone,
  };
}
