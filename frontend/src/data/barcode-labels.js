import { renderCode128Svg, sanitizeBarcodeText } from '../lib/barcode-code128.js';
import { formatUnitMoney } from '../lib/format.js';
import { APP_BRAND } from '../lib/brand.js';

const STORAGE_KEY = 'felix-barcode-label-settings-v1';

export const BARCODE_LABEL_PRESETS = [
  {
    id: 'roll-50x25',
    label: 'Rollo térmico 50 × 25 mm (estándar)',
    mode: 'roll',
    widthMm: 50,
    heightMm: 25,
    columns: 1,
    gapXMm: 0,
    gapYMm: 0,
    marginTopMm: 0,
    marginLeftMm: 0,
  },
  {
    id: 'roll-40x30',
    label: 'Rollo térmico 40 × 30 mm',
    mode: 'roll',
    widthMm: 40,
    heightMm: 30,
    columns: 1,
    gapXMm: 0,
    gapYMm: 0,
    marginTopMm: 0,
    marginLeftMm: 0,
  },
  {
    id: 'roll-58x40',
    label: 'Rollo térmico 58 × 40 mm',
    mode: 'roll',
    widthMm: 58,
    heightMm: 40,
    columns: 1,
    gapXMm: 0,
    gapYMm: 0,
    marginTopMm: 0,
    marginLeftMm: 0,
  },
  {
    id: 'receipt-80',
    label: 'Térmica de recibos 80 mm (etiquetas en tira)',
    mode: 'roll',
    widthMm: 72,
    heightMm: 28,
    columns: 1,
    gapXMm: 0,
    gapYMm: 0,
    marginTopMm: 0,
    marginLeftMm: 0,
  },
  {
    id: 'sheet-letter-30',
    label: 'Hoja Carta · 3 × 10 etiquetas (66 × 25.4 mm)',
    mode: 'sheet',
    widthMm: 66.6,
    heightMm: 25.4,
    columns: 3,
    gapXMm: 3.2,
    gapYMm: 0,
    marginTopMm: 12.7,
    marginLeftMm: 4.8,
  },
  {
    id: 'custom',
    label: 'Medida personalizada (mm)',
    mode: 'roll',
    widthMm: 50,
    heightMm: 25,
    columns: 1,
    gapXMm: 0,
    gapYMm: 0,
    marginTopMm: 0,
    marginLeftMm: 0,
  },
];

export function defaultBarcodeLabelSettings() {
  const first = BARCODE_LABEL_PRESETS[0];
  return {
    preset: first.id,
    mode: first.mode,
    widthMm: first.widthMm,
    heightMm: first.heightMm,
    columns: first.columns,
    gapXMm: first.gapXMm,
    gapYMm: first.gapYMm,
    marginTopMm: first.marginTopMm,
    marginLeftMm: first.marginLeftMm,
    showCodeText: true,
    showName: false,
    showPrice: false,
    showReference: false,
    showBusiness: false,
  };
}

function clampNum(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num * 10) / 10));
}

export function normalizeBarcodeLabelSettings(raw) {
  const base = defaultBarcodeLabelSettings();
  if (!raw || typeof raw !== 'object') return base;
  const presetObj = BARCODE_LABEL_PRESETS.find((p) => p.id === raw.preset) ?? BARCODE_LABEL_PRESETS[0];
  const isCustom = presetObj.id === 'custom';
  const mode = isCustom ? (raw.mode === 'sheet' ? 'sheet' : 'roll') : presetObj.mode;
  return {
    preset: presetObj.id,
    mode,
    widthMm: isCustom ? clampNum(raw.widthMm, 20, 120, 50) : presetObj.widthMm,
    heightMm: isCustom ? clampNum(raw.heightMm, 12, 100, 25) : presetObj.heightMm,
    columns: isCustom ? (mode === 'sheet' ? Math.round(clampNum(raw.columns, 1, 6, 3)) : 1) : presetObj.columns,
    gapXMm: isCustom ? (mode === 'sheet' ? clampNum(raw.gapXMm, 0, 15, 3) : 0) : presetObj.gapXMm,
    gapYMm: isCustom ? (mode === 'sheet' ? clampNum(raw.gapYMm, 0, 15, 0) : 0) : presetObj.gapYMm,
    marginTopMm: isCustom ? (mode === 'sheet' ? clampNum(raw.marginTopMm, 0, 30, 10) : 0) : presetObj.marginTopMm,
    marginLeftMm: isCustom ? (mode === 'sheet' ? clampNum(raw.marginLeftMm, 0, 30, 5) : 0) : presetObj.marginLeftMm,
    showCodeText: raw.showCodeText !== false,
    showName: Boolean(raw.showName),
    showPrice: Boolean(raw.showPrice),
    showReference: Boolean(raw.showReference),
    showBusiness: Boolean(raw.showBusiness),
  };
}

export function readBarcodeLabelSettings(storage = globalThis.localStorage) {
  if (!storage) return defaultBarcodeLabelSettings();
  try {
    const raw = storage.getItem(STORAGE_KEY);
    return raw ? normalizeBarcodeLabelSettings(JSON.parse(raw)) : defaultBarcodeLabelSettings();
  } catch {
    return defaultBarcodeLabelSettings();
  }
}

export function writeBarcodeLabelSettings(next, storage = globalThis.localStorage) {
  const normalized = normalizeBarcodeLabelSettings(next);
  if (storage) {
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      /* ignore quota / private mode */
    }
  }
  return normalized;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderSingleLabelHtml(item, cfg, businessName) {
  const code = sanitizeBarcodeText(item.code);
  if (!code) return '';
  const svg = renderCode128Svg(code, { height: 48, quietZone: 10, className: 'label-svg' });
  const topBits = [];
  if (cfg.showBusiness && businessName) {
    topBits.push(`<div class="label-biz">${escapeHtml(businessName)}</div>`);
  }
  if (cfg.showName && item.name) {
    topBits.push(`<div class="label-name">${escapeHtml(item.name)}</div>`);
  }
  const bottomBits = [];
  if (cfg.showCodeText) {
    bottomBits.push(`<span class="label-code">${escapeHtml(code)}</span>`);
  }
  if (cfg.showReference && item.reference) {
    bottomBits.push(`<span class="label-ref">Ref: ${escapeHtml(item.reference)}</span>`);
  }
  if (cfg.showPrice && item.price != null && Number(item.price) > 0) {
    bottomBits.push(`<span class="label-price">${escapeHtml(formatUnitMoney(item.price))}</span>`);
  }
  return `<div class="label-cell">
    ${topBits.length ? `<div class="label-top">${topBits.join('')}</div>` : ''}
    <div class="label-bars">${svg}</div>
    ${bottomBits.length ? `<div class="label-foot">${bottomBits.join('')}</div>` : ''}
  </div>`;
}

/**
 * Construye el documento HTML autocontenido con @page exacto en mm listo para impresora de etiquetas o Carta.
 */
export function buildBarcodePrintHtml({ entries = [], config = null, businessName = APP_BRAND.name } = {}) {
  const cfg = normalizeBarcodeLabelSettings(config);
  const expanded = [];
  for (const entry of entries) {
    const copies = Math.max(0, Math.min(500, Math.floor(Number(entry.copies) || 0)));
    if (!copies || !sanitizeBarcodeText(entry.code)) continue;
    for (let c = 0; c < copies; c += 1) {
      expanded.push(entry);
      if (expanded.length >= 1000) break;
    }
    if (expanded.length >= 1000) break;
  }

  const labelsHtml = expanded.map((item) => renderSingleLabelHtml(item, cfg, businessName)).join('');
  const isSheet = cfg.mode === 'sheet';
  const pageRule = isSheet
    ? `@page { size: letter portrait; margin: ${cfg.marginTopMm}mm ${cfg.marginLeftMm}mm; }`
    : `@page { size: ${cfg.widthMm}mm ${cfg.heightMm}mm; margin: 0; }`;

  const containerCss = isSheet
    ? `.labels-grid {
        display: grid;
        grid-template-columns: repeat(${cfg.columns}, ${cfg.widthMm}mm);
        column-gap: ${cfg.gapXMm}mm;
        row-gap: ${cfg.gapYMm}mm;
        justify-content: start;
      }
      .label-cell {
        width: ${cfg.widthMm}mm;
        height: ${cfg.heightMm}mm;
        break-inside: avoid;
        page-break-inside: avoid;
      }`
    : `.labels-grid {
        display: block;
      }
      .label-cell {
        width: ${cfg.widthMm}mm;
        height: ${cfg.heightMm}mm;
        page-break-after: always;
        break-after: page;
      }
      .label-cell:last-child {
        page-break-after: auto;
        break-after: auto;
      }`;

  return `<!doctype html>
<html lang="es">
<head>
<meta charset="utf-8" />
<title>Etiquetas de código de barras — ${escapeHtml(businessName || APP_BRAND.name)}</title>
<style>
  ${pageRule}
  * { box-sizing: border-box; margin: 0; padding: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  html, body { background: #ffffff; color: #000000; font-family: Arial, Helvetica, sans-serif; }
  ${containerCss}
  .label-cell {
    display: flex;
    flex-direction: column;
    justify-content: center;
    align-items: stretch;
    padding: 1.5mm 2mm;
    overflow: hidden;
    background: #ffffff;
  }
  .label-top {
    text-align: center;
    margin-bottom: 0.8mm;
  }
  .label-biz {
    font-size: 6.5pt;
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    line-height: 1.1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .label-name {
    font-size: 7pt;
    font-weight: 600;
    line-height: 1.15;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .label-bars {
    flex: 1 1 auto;
    min-height: 8mm;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .label-svg {
    width: 100%;
    height: 100%;
    max-height: ${Math.max(10, Math.round(cfg.heightMm * 0.68))}mm;
    display: block;
  }
  .label-foot {
    display: flex;
    align-items: baseline;
    justify-content: center;
    gap: 2mm;
    margin-top: 0.7mm;
    line-height: 1.1;
  }
  .label-code {
    font-family: "Courier New", Consolas, monospace;
    font-size: 8.5pt;
    font-weight: 700;
    letter-spacing: 0.06em;
  }
  .label-ref {
    font-size: 6.5pt;
    font-weight: 600;
  }
  .label-price {
    font-size: 8pt;
    font-weight: 700;
  }
</style>
</head>
<body>
  <div class="labels-grid">${labelsHtml}</div>
</body>
</html>`;
}

const BARCODE_PRINT_FRAME_ID = 'felix-barcode-print-frame';

function isIosSafariLike() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /iP(hone|ad|od)/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

/**
 * Envía el documento de etiquetas al diálogo de impresión del sistema:
 * - En escritorio / ChromeOS / Android: iframe fuera de pantalla con dimensiones reales y limpieza tras `afterprint`.
 * - En iOS / iPadOS (donde `iframe.contentWindow.print()` suele imprimir la página padre): pestaña dedicada si el navegador lo permite.
 */
export function printBarcodeLabels({ entries = [], config = null, businessName = APP_BRAND.name } = {}) {
  const html = buildBarcodePrintHtml({ entries, config, businessName });
  if (typeof document === 'undefined' || typeof window === 'undefined') return html;

  if (isIosSafariLike()) {
    const popup = window.open('', '_blank', 'noopener');
    if (popup && popup.document) {
      popup.document.open();
      popup.document.write(html);
      popup.document.close();
      popup.focus();
      window.setTimeout(() => {
        try { popup.print(); } catch { /* noop */ }
      }, 150);
      return html;
    }
  }

  const stale = document.getElementById(BARCODE_PRINT_FRAME_ID);
  if (stale?.parentNode) stale.parentNode.removeChild(stale);

  const iframe = document.createElement('iframe');
  iframe.id = BARCODE_PRINT_FRAME_ID;
  iframe.setAttribute('aria-hidden', 'true');
  iframe.style.position = 'fixed';
  iframe.style.left = '-10000px';
  iframe.style.top = '0';
  iframe.style.width = '210mm';
  iframe.style.height = '297mm';
  iframe.style.border = '0';
  iframe.style.pointerEvents = 'none';
  document.body.appendChild(iframe);

  let cleaned = false;
  let fallbackTimer = null;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
    try { iframe.contentWindow?.removeEventListener('afterprint', cleanup); } catch { /* noop */ }
    if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
  };

  const doc = iframe.contentDocument || iframe.contentWindow?.document;
  if (!doc || !iframe.contentWindow) {
    cleanup();
    throw new Error('No se pudo preparar la vista de impresión de etiquetas.');
  }
  doc.open();
  doc.write(html);
  doc.close();

  const triggerPrint = () => {
    try {
      iframe.contentWindow?.addEventListener('afterprint', cleanup, { once: true });
    } catch { /* noop */ }
    fallbackTimer = window.setTimeout(cleanup, 60000);
    try {
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
    } catch (err) {
      cleanup();
      throw err;
    }
  };

  if (typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(() => triggerPrint());
  } else {
    window.setTimeout(triggerPrint, 50);
  }

  return html;
}
