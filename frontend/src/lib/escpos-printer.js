// Codificador puro ESC/POS para impresoras térmicas de 80 mm / 58 mm y gaveta RJ11.
// Sin dependencias del DOM: reutilizable en navegador (WebUSB / Web Serial) y pruebas unitarias.
import { formatInvoiceMoney, formatInvoiceUnitMoney, formatMoney } from './format.js';
import { APP_BRAND } from './brand.js';

const ESC = 0x1b;
const GS = 0x1d;
const LF = 0x0a;

const CMD_INIT = [ESC, 0x40];
const CMD_CODEPAGE_CP850 = [ESC, 0x74, 0x02];
const CMD_ALIGN_LEFT = [ESC, 0x61, 0x00];
const CMD_ALIGN_CENTER = [ESC, 0x61, 0x01];
const CMD_BOLD_ON = [ESC, 0x45, 0x01];
const CMD_BOLD_OFF = [ESC, 0x45, 0x00];
const CMD_SIZE_NORMAL = [GS, 0x21, 0x00];
const CMD_SIZE_TALL = [GS, 0x21, 0x01];
const CMD_PARTIAL_CUT = [GS, 0x56, 0x42, 0x00];

const CP850_MAP = {
  á: 0xa0,
  é: 0x82,
  í: 0xa1,
  ó: 0xa2,
  ú: 0xa3,
  ñ: 0xa4,
  Ñ: 0xa5,
  Á: 0xb5,
  É: 0x90,
  Í: 0xd6,
  Ó: 0xe0,
  Ú: 0xe9,
  ü: 0x81,
  Ü: 0x9a,
  '¡': 0xad,
  '¿': 0xa8,
  º: 0xa7,
  ª: 0xa6,
  '°': 0xf8,
};

const DATE_FMT = new Intl.DateTimeFormat('es-DO', {
  timeZone: 'America/Santo_Domingo',
  dateStyle: 'short',
  timeStyle: 'short',
});

const METHOD_LABELS = {
  efectivo: 'Efectivo',
  tarjeta: 'Tarjeta',
  transferencia: 'Transferencia',
  cheque: 'Cheque',
};

/**
 * Bytes ESC/POS estándar de apertura de gaveta RJ11 (idénticos a src-tauri/src/main.rs).
 */
export function escposDrawerBytes(pin = 'both') {
  if (pin === 'pin2') return new Uint8Array([ESC, 0x70, 0x00, 0x19, 0xfa]);
  if (pin === 'pin5') return new Uint8Array([ESC, 0x70, 0x01, 0x19, 0xfa]);
  return new Uint8Array([
    ESC, 0x70, 0x00, 0x19, 0xfa,
    ESC, 0x70, 0x01, 0x19, 0xfa,
  ]);
}

export function resolveEscPosColumns(printFormat = 'Térmica 80 mm', cols80 = 42) {
  if (printFormat === 'Térmica 58 mm') return 32;
  return Number(cols80) === 48 ? 48 : 42;
}

function cleanTypography(value) {
  return String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\u00a0/g, ' ')
    .replace(/[−–—]/g, '-')
    .replace(/·/g, '-')
    .replace(/…/g, '...')
    .replace(/[“”«»]/g, '"')
    .replace(/[‘’]/g, "'")
    .trim();
}

export function encodeEscPosText(input, charset = 'cp850') {
  const clean = cleanTypography(input);
  const out = [];
  for (const ch of clean) {
    const code = ch.codePointAt(0);
    if (code >= 0x20 && code <= 0x7e) {
      out.push(code);
      continue;
    }
    if (charset !== 'ascii' && Object.hasOwn(CP850_MAP, ch)) {
      out.push(CP850_MAP[ch]);
      continue;
    }
    const stripped = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (stripped) {
      for (const sCh of stripped) {
        const sCode = sCh.codePointAt(0);
        out.push(sCode >= 0x20 && sCode <= 0x7e ? sCode : 0x3f);
      }
    } else {
      out.push(0x3f);
    }
  }
  return out;
}

export function wrapText(input, width) {
  const clean = cleanTypography(input);
  if (!clean) return [''];
  const max = Math.max(8, Math.floor(width));
  const words = clean.split(/\s+/);
  const lines = [];
  let current = '';
  for (const word of words) {
    if (!current) {
      if (word.length <= max) {
        current = word;
      } else {
        for (let i = 0; i < word.length; i += max) {
          lines.push(word.slice(i, i + max));
        }
      }
      continue;
    }
    if (current.length + 1 + word.length <= max) {
      current += ' ' + word;
    } else {
      lines.push(current);
      if (word.length <= max) {
        current = word;
      } else {
        for (let i = 0; i < word.length; i += max) {
          const chunk = word.slice(i, i + max);
          if (i + max < word.length) lines.push(chunk);
          else current = chunk;
        }
      }
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [''];
}

export function twoColLine(left, right, width) {
  const max = Math.max(12, Math.floor(width));
  const l = cleanTypography(left);
  const r = cleanTypography(right);
  if (l.length + 1 + r.length <= max) {
    return l + ' '.repeat(max - l.length - r.length) + r;
  }
  const availLeft = Math.max(4, max - r.length - 1);
  const trimmedLeft = l.length > availLeft ? l.slice(0, availLeft) : l;
  const gap = Math.max(1, max - trimmedLeft.length - r.length);
  return trimmedLeft + ' '.repeat(gap) + r;
}

class EscPosBuilder {
  constructor(cols = 42, charset = 'cp850') {
    this.cols = cols;
    this.charset = charset === 'ascii' ? 'ascii' : 'cp850';
    this.bytes = [...CMD_INIT];
    if (this.charset === 'cp850') this.bytes.push(...CMD_CODEPAGE_CP850);
  }

  raw(arr) {
    for (let i = 0; i < arr.length; i += 1) this.bytes.push(arr[i]);
    return this;
  }

  line(text = '') {
    this.raw(encodeEscPosText(text, this.charset));
    this.bytes.push(LF);
    return this;
  }

  wrapped(text, align = 'left') {
    this.raw(align === 'center' ? CMD_ALIGN_CENTER : CMD_ALIGN_LEFT);
    for (const row of wrapText(text, this.cols)) this.line(row);
    return this;
  }

  rule(char = '-') {
    this.raw(CMD_ALIGN_LEFT);
    this.line(char.repeat(this.cols));
    return this;
  }

  kv(label, value) {
    this.raw(CMD_ALIGN_LEFT);
    const l = cleanTypography(label);
    const v = cleanTypography(value);
    if (l.length + 1 + v.length <= this.cols) {
      this.line(twoColLine(l, v, this.cols));
      return this;
    }
    this.line(l + ':');
    for (const row of wrapText(v, this.cols)) this.line('  ' + row);
    return this;
  }

  pair(left, right) {
    this.raw(CMD_ALIGN_LEFT);
    this.line(twoColLine(left, right, this.cols));
    return this;
  }

  header(business = {}) {
    this.raw(CMD_ALIGN_CENTER);
    this.raw(CMD_BOLD_ON);
    this.raw(CMD_SIZE_TALL);
    for (const row of wrapText((business?.name || APP_BRAND.name).toUpperCase(), this.cols)) {
      this.line(row);
    }
    this.raw(CMD_SIZE_NORMAL);
    this.raw(CMD_BOLD_OFF);
    if (business?.rnc) this.wrapped(`RNC ${business.rnc}`, 'center');
    if (business?.address) this.wrapped(business.address, 'center');
    if (business?.phone) this.wrapped(`Tel. ${business.phone}`, 'center');
    this.raw(CMD_ALIGN_LEFT);
    return this;
  }

  finish({ cut = true, openDrawer = false, drawerPin = 'both' } = {}) {
    this.raw(CMD_ALIGN_LEFT);
    this.raw(CMD_BOLD_OFF);
    this.raw(CMD_SIZE_NORMAL);
    this.raw([ESC, 0x64, 0x04]); // avanzar 4 líneas antes del corte
    if (cut) this.raw(CMD_PARTIAL_CUT);
    if (openDrawer) this.raw(escposDrawerBytes(drawerPin));
    return new Uint8Array(this.bytes);
  }
}

function formatSaleDate(sale) {
  if (sale?.dateOnly) return String(sale.dateOnly).split('-').reverse().join('/');
  if (!sale?.date) return '-';
  const d = sale.date instanceof Date ? sale.date : new Date(sale.date);
  return Number.isNaN(d.getTime()) ? String(sale.date) : DATE_FMT.format(d);
}

function formatIsoDateTime(value) {
  if (!value) return '-';
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : DATE_FMT.format(d);
}

export function buildSaleReceiptEscPos({
  sale,
  business = {},
  footer = '¡Gracias por su compra!',
  printFormat = 'Térmica 80 mm',
  cols80 = 42,
  charset = 'cp850',
  cut = true,
  openDrawer = false,
  drawerPin = 'both',
  isQuote = false,
  isReprint = false,
} = {}) {
  const cols = resolveEscPosColumns(printFormat, cols80);
  const b = new EscPosBuilder(cols, charset);
  b.header(business);

  if (sale?.voided) {
    b.raw(CMD_ALIGN_CENTER).raw(CMD_BOLD_ON).line('*** FACTURA ANULADA ***').raw(CMD_BOLD_OFF).raw(CMD_ALIGN_LEFT);
  } else if (isQuote) {
    b.raw(CMD_ALIGN_CENTER).raw(CMD_BOLD_ON).line('--- COTIZACION ---').raw(CMD_BOLD_OFF).raw(CMD_ALIGN_LEFT);
  } else if (isReprint) {
    b.raw(CMD_ALIGN_CENTER).line('--- COPIA / REIMPRESION ---').raw(CMD_ALIGN_LEFT);
  }

  b.rule();
  b.kv('Factura', sale?.invoiceNumber || '-');
  b.kv('Fecha', formatSaleDate(sale));
  b.kv('Cliente', sale?.customerName || 'Cliente Contado');
  if (sale?.customerRnc) b.kv('RNC', sale.customerRnc);
  if (sale?.mechanic) b.kv('Mecánico', sale.mechanic);
  if (sale?.vehicle) b.kv('Vehículo', sale.vehicle);
  if (sale?.comprobante || sale?.conditionLabel) {
    const comp = [sale?.comprobante, sale?.conditionLabel].filter(Boolean).join(' - ');
    b.kv('Comprobante', comp);
  }
  if (sale?.ncf) {
    b.raw(CMD_BOLD_ON).kv('NCF', sale.ncf).raw(CMD_BOLD_OFF);
  } else if (!isQuote) {
    b.line('Sin emisión de NCF');
  }

  b.rule();
  const useExact = Boolean(sale?.dateOnly || sale?.useExactUnitMoney);
  for (const line of sale?.lines || []) {
    b.wrapped(line?.product?.name || line?.name || 'Artículo', 'left');
    const unit = useExact ? formatInvoiceUnitMoney(line.unitPrice) : formatMoney(line.unitPrice, false);
    const leftDetail = `${line.quantity} x ${unit}`;
    const rightSub = formatMoney(line.subtotal, false);
    b.pair(leftDetail, rightSub);
  }

  b.rule();
  const totals = sale?.totals || {};
  if (totals.discount > 0 && totals.grossTotal > 0) {
    b.pair('Subtotal bruto', formatInvoiceMoney(totals.grossTotal));
    b.pair('Descuento', `- ${formatInvoiceMoney(totals.discount)}`);
    b.pair('Base imponible', formatInvoiceMoney(totals.subtotal));
  } else {
    b.pair('Subtotal', formatInvoiceMoney(totals.subtotal ?? 0));
    if (totals.discount > 0) b.pair('Descuento', `- ${formatInvoiceMoney(totals.discount)}`);
  }
  const itbisLabel = totals.itbis !== undefined && sale?.itbisRate !== null
    ? `ITBIS ${sale?.itbisRate ?? 18}%`
    : 'ITBIS';
  b.pair(itbisLabel, formatInvoiceMoney(totals.itbis ?? 0));

  b.raw(CMD_BOLD_ON).raw(CMD_SIZE_TALL);
  b.pair('TOTAL', formatInvoiceMoney(totals.total ?? 0));
  b.raw(CMD_SIZE_NORMAL).raw(CMD_BOLD_OFF);

  if (sale?.paymentLabel && !isQuote) {
    b.kv('Forma de pago', sale.paymentLabel);
  }
  if (sale?.paymentReference && !isQuote) {
    b.kv('Ref. / Cheque', sale.paymentReference);
  }
  if (isQuote && sale?.paymentLabel) {
    b.wrapped(sale.paymentLabel, 'center');
  }
  if (!isQuote && !isReprint && sale?.received !== undefined) {
    const change = Math.max(0, Math.round((sale.received - (totals.total ?? 0)) * 100) / 100);
    b.pair('Recibido', formatInvoiceMoney(sale.received));
    b.raw(CMD_BOLD_ON).pair('Devuelta', formatInvoiceMoney(change)).raw(CMD_BOLD_OFF);
  }
  if (!isQuote && sale?.initialPayment) {
    const methodSuffix = sale.initialPayment.methodLabel ? ` (${sale.initialPayment.methodLabel})` : '';
    b.pair(`Abono inicial${methodSuffix}`, formatInvoiceMoney(sale.initialPayment.amount));
    b.raw(CMD_BOLD_ON).pair('Saldo pendiente', formatInvoiceMoney(sale.initialPayment.remaining)).raw(CMD_BOLD_OFF);
  }

  if (footer) {
    b.line('');
    b.wrapped(footer, 'center');
  }
  return b.finish({ cut, openDrawer, drawerPin });
}

export function buildPaymentReceiptEscPos({
  receipt,
  business = {},
  footer = '¡Gracias por su pago!',
  printFormat = 'Térmica 80 mm',
  cols80 = 42,
  charset = 'cp850',
  cut = true,
} = {}) {
  const cols = resolveEscPosColumns(printFormat, cols80);
  const b = new EscPosBuilder(cols, charset);
  b.header(business);

  const isReceivable = receipt?.verb === 'Cobrar';
  const isBatch = Array.isArray(receipt?.items) && receipt.items.length > 1;
  const banner = isReceivable
    ? (isBatch ? '--- RECIBO DE COBRO MULTIPLE ---' : '--- RECIBO DE ABONO ---')
    : (isBatch ? '--- COMPROBANTE PAGO MULTIPLE ---' : '--- COMPROBANTE DE PAGO ---');
  b.raw(CMD_ALIGN_CENTER).raw(CMD_BOLD_ON).line(banner).raw(CMD_BOLD_OFF).raw(CMD_ALIGN_LEFT);

  b.rule();
  if (receipt?.paymentId != null) {
    b.kv('Recibo', `AB-${String(receipt.paymentId).padStart(6, '0')}`);
  }
  if (!isBatch) {
    b.kv('Documento', receipt?.document || '-');
  } else {
    b.kv('Facturas', `${receipt.items.length} documentos`);
  }
  b.kv('Fecha', formatIsoDateTime(receipt?.date));
  b.kv(receipt?.partyLabel || 'Cliente', receipt?.partyName || '-');
  b.kv('Forma de pago', METHOD_LABELS[receipt?.method] ?? receipt?.method ?? '-');
  if (receipt?.reference) b.kv(receipt?.method === 'cheque' ? 'No. cheque' : 'Referencia', receipt.reference);
  if (receipt?.note) b.kv('Concepto', receipt.note);

  if (isBatch) {
    b.rule();
    for (const item of receipt.items) {
      b.pair(item.document || '-', formatInvoiceMoney(item.amount ?? 0));
    }
  }

  b.rule();
  if (!isBatch) {
    b.pair('Total factura', formatInvoiceMoney(receipt?.docAmount ?? 0));
  }
  b.pair('Balance anterior', formatInvoiceMoney(receipt?.previousBalance ?? 0));
  b.raw(CMD_BOLD_ON).raw(CMD_SIZE_TALL);
  b.pair(isBatch ? 'TOTAL APLICADO' : 'MONTO ABONADO', formatInvoiceMoney(receipt?.amount ?? 0));
  b.raw(CMD_SIZE_NORMAL);
  const centsAdj = Number(receipt?.centsAdjustment ?? 0) || 0;
  if (receipt?.method === 'efectivo' && centsAdj !== 0) {
    const cashPaid = Math.round(((Number(receipt?.amount) || 0) + centsAdj) * 100) / 100;
    b.raw(CMD_BOLD_OFF);
    b.pair('Ajuste centavos', `${centsAdj > 0 ? '+' : '-'}${formatInvoiceMoney(Math.abs(centsAdj))}`);
    b.raw(CMD_BOLD_ON).pair(isReceivable ? 'Efectivo recibido' : 'Efectivo pagado', formatInvoiceMoney(cashPaid));
  }
  b.pair('Balance pendiente', formatInvoiceMoney(receipt?.remainingAfter ?? 0));
  b.raw(CMD_BOLD_OFF);

  if (footer) {
    b.line('');
    b.wrapped(footer, 'center');
  }
  return b.finish({ cut });
}

export function buildTestTicketEscPos({
  business = {},
  printFormat = 'Térmica 80 mm',
  footer = '¡Gracias por su compra!',
  cols80 = 42,
  charset = 'cp850',
  cut = true,
} = {}) {
  const cols = resolveEscPosColumns(printFormat, cols80);
  const b = new EscPosBuilder(cols, charset);
  b.header(business);
  b.raw(CMD_ALIGN_CENTER).raw(CMD_BOLD_ON).line('--- PRUEBA TERMICA WEB ---').raw(CMD_BOLD_OFF).raw(CMD_ALIGN_LEFT);
  b.rule();
  b.kv('Formato', `${printFormat} (${cols} col.)`);
  b.kv('Fecha', DATE_FMT.format(new Date()));
  b.kv('Codificación', charset === 'ascii' ? 'ASCII' : 'Español CP850');
  b.rule();
  b.wrapped('BASE FAROL DIRC TRAS MASOTTI', 'left');
  b.pair('2 x 120.00', '240.00');
  b.rule();
  b.raw(CMD_BOLD_ON).raw(CMD_SIZE_TALL).pair('TOTAL', '$240.00').raw(CMD_SIZE_NORMAL).raw(CMD_BOLD_OFF);
  if (footer) {
    b.line('');
    b.wrapped(footer, 'center');
  }
  return b.finish({ cut });
}
