// Control unificado de gaveta registradora física (RJ11) e impresión térmica directa:
// - En Windows (app de escritorio): spooler nativo (OpenPrinterW / WritePrinter).
// - En Web / PWA / Chromebook: WebUSB y Web Serial (ESC/POS directo).
import {
  buildPaymentReceiptEscPos,
  buildSaleReceiptEscPos,
  buildTestTicketEscPos,
} from '../lib/escpos-printer.js';
import {
  formatWebPrinterLabel,
  isWebPrinterConfigured,
  loadWebPrinterConfig,
  openWebCashDrawer,
  sendWebEscPos,
  webHardwareCapabilities,
} from './web-printer.js';

let cachedConfig = null;

export function isDesktopHardware() {
  return typeof window !== 'undefined' && Boolean(window.__FELIX_DESKTOP__);
}

export function canUsePhysicalDrawer() {
  return typeof window !== 'undefined';
}

export function isWebDirectPrintActive(printFormat = 'Térmica 80 mm') {
  if (isDesktopHardware()) return false;
  if (printFormat === 'Carta (8.5 x 11)') return false;
  const cfg = loadWebPrinterConfig();
  return isWebPrinterConfigured(cfg) && cfg.directPrintReceipts !== false;
}

export function getActiveWebPrinterLabel() {
  if (isDesktopHardware()) return '';
  return formatWebPrinterLabel();
}

/**
 * Abre el diálogo de impresión del navegador asegurando que la clase de respaldo
 * `pos-printing-receipt` esté activa en `html` y `body` (para navegadores sin `:has()`).
 */
export function printBrowserDocument() {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve();
  }
  const root = document.documentElement;
  const body = document.body;
  root.classList.add('pos-printing-receipt');
  body?.classList.add('pos-printing-receipt');
  return new Promise((resolve) => {
    let cleaned = false;
    let printPipelineStarted = false;
    let postPrintTimer = null;
    const mql = typeof window.matchMedia === 'function' ? window.matchMedia('print') : null;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (postPrintTimer !== null) window.clearTimeout(postPrintTimer);
      root.classList.remove('pos-printing-receipt');
      body?.classList.remove('pos-printing-receipt');
      window.removeEventListener('beforeprint', onBeforePrint);
      window.removeEventListener('afterprint', cleanup);
      mql?.removeEventListener?.('change', onMediaChange);
      resolve();
    };
    const onBeforePrint = () => {
      printPipelineStarted = true;
      if (postPrintTimer !== null) {
        window.clearTimeout(postPrintTimer);
        postPrintTimer = null;
      }
    };
    const onMediaChange = (event) => {
      if (event.matches) {
        onBeforePrint();
      } else if (printPipelineStarted) {
        cleanup();
      }
    };
    window.addEventListener('beforeprint', onBeforePrint);
    window.addEventListener('afterprint', cleanup, { once: true });
    mql?.addEventListener?.('change', onMediaChange);
    try {
      window.print();
    } finally {
      // Si el navegador entró al flujo real de impresión (disparó beforeprint o print media),
      // esperamos estrictamente a afterprint/salida de media print para nunca desmontar el ticket antes de tiempo.
      // Si window.print está simulado en pruebas o el motor no emite beforeprint, resolvemos tras un breve respiro.
      if (!printPipelineStarted && !mql?.matches) {
        postPrintTimer = window.setTimeout(() => {
          if (!printPipelineStarted && !mql?.matches) cleanup();
        }, 120);
      }
    }
  });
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
  if (isDesktopHardware()) {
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

  const cfg = loadWebPrinterConfig();
  if (isWebPrinterConfigured(cfg)) {
    try {
      return await openWebCashDrawer(override?.pin);
    } catch (err) {
      return { ok: false, error: err?.message || 'No se pudo abrir la gaveta desde el navegador.' };
    }
  }

  return {
    ok: false,
    needsSetup: true,
    unsupported: false,
    error: 'Activa RawBT, Puente Windows o USB en Configuración para abrir la gaveta (F12) desde la web.',
  };
}

export async function maybeAutoOpenDrawer() {
  if (isDesktopHardware()) {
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
    return;
  }

  const cfg = loadWebPrinterConfig();
  if (!isWebPrinterConfigured(cfg) || cfg.autoOpenOnCash === false) return;
  try {
    await openWebCashDrawer(cfg.pin);
  } catch {
    // Nunca interrumpir el recibo ni la confirmación si la térmica USB está apagada/desconectada.
  }
}

export async function printSaleReceipt({
  sale,
  business,
  footer = '¡Gracias por su compra!',
  printFormat = 'Térmica 80 mm',
  isQuote = false,
  isReprint = false,
  forceBrowser = false,
} = {}) {
  if (!forceBrowser && isWebDirectPrintActive(printFormat)) {
    const cfg = loadWebPrinterConfig();
    try {
      const bytes = buildSaleReceiptEscPos({
        sale,
        business,
        footer,
        printFormat,
        cols80: cfg.cols80,
        charset: cfg.charset,
        cut: cfg.autoCut !== false,
        openDrawer: false,
        drawerPin: cfg.pin,
        isQuote,
        isReprint,
      });
      const res = await sendWebEscPos(bytes);
      return { ok: true, mode: 'direct', printer: res.printer };
    } catch (err) {
      return { ok: false, mode: 'direct', error: err?.message || 'No se pudo imprimir en la impresora térmica.' };
    }
  }
  await printBrowserDocument();
  return { ok: true, mode: 'browser' };
}

export async function printPaymentReceipt({
  receipt,
  business,
  footer = '¡Gracias por su pago!',
  printFormat = 'Térmica 80 mm',
  forceBrowser = false,
} = {}) {
  if (!forceBrowser && isWebDirectPrintActive(printFormat)) {
    const cfg = loadWebPrinterConfig();
    try {
      const bytes = buildPaymentReceiptEscPos({
        receipt,
        business,
        footer,
        printFormat,
        cols80: cfg.cols80,
        charset: cfg.charset,
        cut: cfg.autoCut !== false,
      });
      const res = await sendWebEscPos(bytes);
      return { ok: true, mode: 'direct', printer: res.printer };
    } catch (err) {
      return { ok: false, mode: 'direct', error: err?.message || 'No se pudo imprimir el recibo en la impresora térmica.' };
    }
  }
  await printBrowserDocument();
  return { ok: true, mode: 'browser' };
}

export async function printWebTestTicket({
  business,
  printFormat = 'Térmica 80 mm',
  footer = '¡Gracias por su compra!',
} = {}) {
  const cfg = loadWebPrinterConfig();
  const bytes = buildTestTicketEscPos({
    business,
    printFormat,
    footer,
    cols80: cfg.cols80,
    charset: cfg.charset,
    cut: cfg.autoCut !== false,
  });
  return sendWebEscPos(bytes);
}

export const maybeAutoOpenDrawerOnCashSale = maybeAutoOpenDrawer;
