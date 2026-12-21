import { APP_BRAND } from './lib/brand.js';

export const moduleNames = {
  '/': 'Ventas', '/index.html': 'Ventas', '/panel': 'Panel', '/ventas': 'Ventas', '/inventario': 'Inventario', '/compras': 'Compras',
  '/caja': 'Caja', '/clientes': 'Clientes', '/suplidores': 'Suplidores', '/reportes': 'Reportes',
  '/cuentas-por-cobrar': 'Cuentas por cobrar', '/cuentas-por-pagar': 'Cuentas por pagar',
  '/recordatorios': 'Recordatorios', '/configuracion': 'Configuración', '/ayuda': 'Ayuda',
};

export function loadingLabel(pathname, phase = 'data') {
  const name = moduleNames[pathname] || APP_BRAND.shortName;
  if (phase === 'module') return `Abriendo ${name}…`;
  return pathname === '/ventas' || pathname === '/' || pathname === '/index.html'
    ? 'Cargando productos para la venta…'
    : `Cargando datos de ${name}…`;
}
