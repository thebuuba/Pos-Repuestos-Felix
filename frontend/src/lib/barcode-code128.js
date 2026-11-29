// Generador vectorial ISO/IEC 15417 Code 128 (B + optimización automática C para pares numéricos).
// 100 % offline, sin dependencias externas ni fuentes de barras: apto para Web, PWA y Windows.

const CODE128_PATTERNS = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112',
];

const CODE_C_SWITCH = 99;
const CODE_B_SWITCH = 100;
const START_B = 104;
const START_C = 105;
const STOP_CODE = 106;

/**
 * Normaliza un código para Code 128 (ASCII imprimible 32..126, eliminando tildes).
 */
export function sanitizeBarcodeText(raw) {
  const clean = String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7E]/g, '')
    .trim();
  return clean;
}

function countLeadingDigits(str, index) {
  let count = 0;
  while (index + count < str.length) {
    const code = str.charCodeAt(index + count);
    if (code < 48 || code > 57) break;
    count += 1;
  }
  return count;
}

/**
 * Codifica una cadena ASCII imprimible en la secuencia de módulos binarios ('1' = barra, '0' = espacio)
 * de Code 128, incluyendo Start, checksum módulo 103 y Stop.
 */
export function encodeCode128(rawText) {
  const text = sanitizeBarcodeText(rawText);
  if (!text) return null;

  const values = [];
  let i = 0;
  const initialDigits = countLeadingDigits(text, 0);
  let mode = (initialDigits >= 4 || (initialDigits === text.length && initialDigits >= 2 && initialDigits % 2 === 0))
    ? 'C'
    : 'B';
  values.push(mode === 'C' ? START_C : START_B);

  while (i < text.length) {
    const digits = countLeadingDigits(text, i);
    if (mode === 'C') {
      if (digits >= 2) {
        values.push(Number(text.slice(i, i + 2)));
        i += 2;
      } else {
        values.push(CODE_B_SWITCH);
        mode = 'B';
      }
    } else {
      const remaining = text.length - i;
      if ((digits >= 4 && digits % 2 === 0) || (digits >= 6) || (digits === remaining && digits >= 4 && digits % 2 === 0)) {
        if (digits % 2 === 1) {
          values.push(text.charCodeAt(i) - 32);
          i += 1;
        }
        values.push(CODE_C_SWITCH);
        mode = 'C';
      } else {
        values.push(text.charCodeAt(i) - 32);
        i += 1;
      }
    }
  }

  let checksum = values[0];
  for (let idx = 1; idx < values.length; idx += 1) {
    checksum += values[idx] * idx;
  }
  values.push(checksum % 103);
  values.push(STOP_CODE);

  const runs = [];
  let totalModules = 0;
  for (let vIdx = 0; vIdx < values.length; vIdx += 1) {
    const pattern = CODE128_PATTERNS[values[vIdx]];
    for (let p = 0; p < pattern.length; p += 1) {
      const width = Number(pattern[p]);
      const isBar = p % 2 === 0;
      runs.push({ isBar, width, x: totalModules });
      totalModules += width;
    }
  }

  return { text, values, runs, totalModules };
}

/**
 * Genera un SVG vectorial nítido (con zona silenciosa reglamentaria de 10 módulos a cada lado).
 */
export function renderCode128Svg(rawText, { height = 40, quietZone = 10, className = '' } = {}) {
  const encoded = encodeCode128(rawText);
  if (!encoded) return '';
  const totalWidth = encoded.totalModules + quietZone * 2;
  const rects = [];
  for (const run of encoded.runs) {
    if (!run.isBar) continue;
    rects.push(`<rect x="${run.x + quietZone}" y="0" width="${run.width}" height="${height}" />`);
  }
  const classAttr = className ? ` class="${className}"` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalWidth} ${height}" preserveAspectRatio="none" shape-rendering="crispEdges" role="img" aria-label="Código de barras ${escapeXml(encoded.text)}"${classAttr}><rect x="0" y="0" width="${totalWidth}" height="${height}" fill="#ffffff" /><g fill="#000000">${rects.join('')}</g></svg>`;
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
