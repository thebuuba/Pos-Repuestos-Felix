// Control de gaveta registradora física (RJ11 vía impresora térmica Windows).
// En web/PWA informa con claridad sin fallar silenciosamente.

let cachedConfig = null;

export function isDesktopHardware() {
  return typeof window !== 'undefined' && Boolean(window.__FELIX_DESKTOP__);
}

export async function fetchDrawerSettings() {
  if (!isDesktopHardware()) {
    return { available: false, printers: [], defaultPrinter: null, config: { printer: '', pin: 'both', autoOpenOnCash: true } };
  }
  const response = await fetch('/api/desktop/printers', { credentials: 'same-origin', cache: 'no-store' });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || 'No se pudo consultar la lista de impresoras.');
  cachedConfig = body.config ?? { printer: '', pin: 'both', autoOpenOnCash: true };
  return body;
}

export async function saveDrawerSettings(config) {
  if (!isDesktopHardware()) throw new Error('Esta configuración solo está disponible en Windows.');
  const response = await fetch('/api/desktop/printers', {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || 'No se pudo guardar la configuración de la gaveta.');
  cachedConfig = body.config ?? config;
  return cachedConfig;
}

export async function openPhysicalCashDrawer(override = {}) {
  if (!isDesktopHardware()) {
    return { ok: false, unsupported: true, error: 'La apertura física de gaveta (F12) funciona en la app de Windows.' };
  }
  const response = await fetch('/api/desktop/drawer/open', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(override && typeof override === 'object' ? override : {}),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    return { ok: false, error: body.error || 'No se pudo abrir la gaveta registradora.' };
  }
  return { ok: true, printer: body.printer || '' };
}

export async function maybeAutoOpenDrawer() {
  if (!isDesktopHardware()) return;
  try {
    if (!cachedConfig) {
      const info = await fetchDrawerSettings();
      cachedConfig = info.config;
    }
    if (cachedConfig?.autoOpenOnCash === false) return;
    await openPhysicalCashDrawer();
  } catch {
    // Nunca interrumpir el recibo ni la confirmación si la impresora está apagada.
  }
}

export const maybeAutoOpenDrawerOnCashSale = maybeAutoOpenDrawer;
