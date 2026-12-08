import { cents, costUnits, decimalUnits, money, quantityUnits } from '../../../src/pos/operation-fields.js';
import { saleDocumentTotals, saleLineAmounts } from '../../../src/domain/sale-pricing.js';

const quantityOf = value => quantityUnits(value, 'la cantidad', 0.01);
const levels = { p1: 'precio1', p2: 'precio2', p3: 'precio3' };

/**
 * Interpreta lo escrito en la casilla de cantidad de una línea del carrito:
 * - "+36", "+ 36", "+.5": suma a la cantidad actual (modo "add")
 * - "36+36", "1.5+0.5": suma ambos números (modo "add")
 * - "36", ".5": reemplaza por esa cantidad exacta (modo "replace")
 */
export function parseCartQuantityExpression(raw, currentValue) {
  const clean = String(raw ?? '').trim().replace(/,/g, '.');
  if (!clean) return null;
  const normalizePart = (part) => {
    const trimmed = part.trim();
    if (!trimmed || trimmed === '.') return null;
    const normalized = trimmed.startsWith('.')
      ? `0${trimmed}`
      : trimmed.endsWith('.')
        ? trimmed.slice(0, -1)
        : trimmed;
    if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;
    const num = Number(normalized);
    if (!Number.isFinite(num) || num <= 0) return null;
    return { num, hundredths: Math.round(num * 100) };
  };

  if (clean.startsWith('+')) {
    const delta = normalizePart(clean.slice(1));
    const baseNum = Number(currentValue);
    if (!delta || !Number.isFinite(baseNum) || baseNum < 0) return null;
    const nextNum = (Math.round(baseNum * 100) + delta.hundredths) / 100;
    return {
      mode: 'add',
      base: baseNum,
      delta: delta.num,
      nextValue: String(nextNum),
      numericNext: nextNum,
    };
  }

  const plusIndex = clean.indexOf('+');
  if (plusIndex > 0) {
    const left = normalizePart(clean.slice(0, plusIndex));
    const right = normalizePart(clean.slice(plusIndex + 1));
    if (!left || !right) return null;
    const nextNum = (left.hundredths + right.hundredths) / 100;
    return {
      mode: 'add',
      base: left.num,
      delta: right.num,
      nextValue: String(nextNum),
      numericNext: nextNum,
    };
  }

  const plain = normalizePart(clean);
  if (!plain) return null;
  return {
    mode: 'replace',
    nextValue: String(plain.num),
    numericNext: plain.num,
  };
}

function unitPriceOf(item) {
  if (item.customPrice !== undefined && item.customPrice !== null) return item.customPrice;
  return (item.product.pricesExact ?? item.product.prices)[item.priceLevel];
}

export function normalizeLineBatches(batches, expectedQuantity) {
  if (!Array.isArray(batches) || batches.length < 2) return undefined;
  let expected;
  try {
    expected = quantityOf(expectedQuantity);
  } catch {
    return undefined;
  }
  const clean = [];
  let total = 0n;
  for (const raw of batches) {
    let units;
    try {
      units = quantityOf(raw);
    } catch {
      return undefined;
    }
    total += units;
    clean.push(Number(decimalUnits(units, 2)));
  }
  if (total !== expected) return undefined;
  return clean;
}

export function updateSaleLine(items, product, level, value, replace = false, options = undefined) {
  const units = quantityOf(value);
  const key = product.id + '-' + level;
  const existing = items.find(item => item.key === key);
  let used = 0n;
  for (const item of items) {
    if (item.product.databaseId !== product.databaseId) throw new Error('La base cambió. Inicia una nueva venta.');
    if (item.product.id !== product.id) continue;
    if (item.product.version !== product.version) throw new Error('El producto cambió. Retíralo y agrégalo de nuevo.');
    if (!replace || item.key !== key) used += quantityOf(item.quantity);
  }
  if (used + units > quantityUnits(product.stock, 'las existencias')) {
    throw new Error('Existencias insuficientes. Hay ' + product.stock + ' unidades de ' + product.name + '.');
  }
  const quantity = Number(decimalUnits(units + (!replace && existing ? quantityOf(existing.quantity) : 0n), 2));
  let batches;
  if (!replace && existing) {
    const prevBatches = normalizeLineBatches(existing.batches, existing.quantity) ?? [existing.quantity];
    const addedNum = Number(decimalUnits(units, 2));
    batches = normalizeLineBatches([...prevBatches, addedNum], quantity);
  } else if (replace && existing && options?.stepperDelta) {
    const prevBatches = normalizeLineBatches(existing.batches, existing.quantity);
    if (prevBatches) {
      const nextBatches = [...prevBatches];
      const lastHundredths = Math.round(nextBatches[nextBatches.length - 1] * 100) + Math.round(options.stepperDelta * 100);
      if (lastHundredths > 0) {
        nextBatches[nextBatches.length - 1] = lastHundredths / 100;
        batches = normalizeLineBatches(nextBatches, quantity);
      } else if (lastHundredths === 0) {
        nextBatches.pop();
        batches = normalizeLineBatches(nextBatches, quantity);
      }
    }
  } else if (options?.batches) {
    batches = normalizeLineBatches(options.batches, quantity);
  }
  const line = {
    key,
    product,
    priceLevel: level,
    quantity,
    ...(batches ? { batches } : {}),
    ...(existing?.customPrice != null ? { customPrice: existing.customPrice, updateCatalogPrice: Boolean(existing.updateCatalogPrice) } : {}),
  };
  if (existing) {
    if (replace || options?.keepOrder) return items.map(item => item.key === key ? line : item);
    return [line, ...items.filter(item => item.key !== key)];
  }
  if (items.length >= 1000) throw new Error('La factura admite hasta 1000 líneas.');
  if (options?.append) return [...items, line];
  return [line, ...items];
}

/**
 * Quita un bloque sumado individual (por índice) de una línea con múltiples bloques.
 * Devuelve { items, removed, nextQuantity } o null si la línea no tiene ese bloque.
 */
export function removeSaleLineBatch(items, key, batchIndex) {
  const target = items.find(item => item.key === key);
  if (!target) return null;
  const batches = normalizeLineBatches(target.batches, target.quantity);
  if (!batches || !Number.isInteger(batchIndex) || batchIndex < 0 || batchIndex >= batches.length) return null;
  const removed = batches[batchIndex];
  const remaining = batches.filter((_, index) => index !== batchIndex);
  let totalUnits = 0n;
  for (const qty of remaining) totalUnits += quantityOf(qty);
  if (totalUnits <= 0n) {
    return { items: items.filter(item => item.key !== key), removed, nextQuantity: 0 };
  }
  const nextQuantity = Number(decimalUnits(totalUnits, 2));
  const nextBatches = normalizeLineBatches(remaining, nextQuantity);
  const updated = items.map(item => {
    if (item.key !== key) return item;
    const { batches: _old, ...rest } = item;
    return {
      ...rest,
      quantity: nextQuantity,
      ...(nextBatches ? { batches: nextBatches } : {}),
    };
  });
  return { items: updated, removed, nextQuantity };
}

/**
 * Cambia el nivel de precio de TODAS las líneas actuales del detalle al nuevo nivel elegido,
 * fusionando líneas del mismo artículo si existieran en niveles distintos.
 */
export function repriceSaleLines(items, nextLevel) {
  if (!['p1', 'p2', 'p3'].includes(nextLevel)) return items;
  if (!Array.isArray(items) || !items.length) return items;
  const merged = [];
  const byProductId = new Map();
  for (const item of items) {
    const existing = byProductId.get(item.product.id);
    if (existing) {
      const prevBatches = normalizeLineBatches(existing.batches, existing.quantity) ?? [existing.quantity];
      const addBatches = normalizeLineBatches(item.batches, item.quantity) ?? [item.quantity];
      const combined = quantityOf(existing.quantity) + quantityOf(item.quantity);
      existing.quantity = Number(decimalUnits(combined, 2));
      const mergedBatches = normalizeLineBatches([...prevBatches, ...addBatches], existing.quantity);
      if (mergedBatches) existing.batches = mergedBatches;
      else delete existing.batches;
    } else {
      const keepBatches = normalizeLineBatches(item.batches, item.quantity);
      const nextItem = {
        key: `${item.product.id}-${nextLevel}`,
        product: item.product,
        priceLevel: nextLevel,
        quantity: item.quantity,
        ...(keepBatches ? { batches: keepBatches } : {}),
      };
      byProductId.set(item.product.id, nextItem);
      merged.push(nextItem);
    }
  }
  return merged;
}

/**
 * Edita o restaura el precio unitario de una línea específica del carrito.
 * - priceValue === null: restaura el precio original del nivel del catálogo.
 * - priceValue válido > 0: guarda el precio exacto (4 decimales) y la marca opcional de actualizar catálogo.
 */
export function setSaleLinePrice(items, key, priceValue, updateCatalogPrice = false) {
  const target = items.find(item => item.key === key);
  if (!target) return items;
  if (priceValue === null || priceValue === undefined || priceValue === '') {
    return items.map(item => {
      if (item.key !== key) return item;
      const { customPrice: _c, updateCatalogPrice: _u, ...rest } = item;
      return rest;
    });
  }
  const parsed = costUnits(priceValue, 'el precio unitario');
  if (parsed <= 0n) throw new Error('El precio unitario debe ser mayor que cero.');
  const catalogRaw = (target.product.pricesExact ?? target.product.prices)[target.priceLevel];
  const catalogUnits = costUnits(catalogRaw, 'el precio');
  if (parsed === catalogUnits) {
    return items.map(item => {
      if (item.key !== key) return item;
      const { customPrice: _c, updateCatalogPrice: _u, ...rest } = item;
      return rest;
    });
  }
  const exact = decimalUnits(parsed, 4);
  return items.map(item =>
    item.key === key
      ? { ...item, customPrice: exact, updateCatalogPrice: Boolean(updateCatalogPrice) }
      : item,
  );
}

function normalizeDiscount(discount) {
  if (discount && typeof discount === 'object') {
    const mode = discount.mode === 'amount' || discount.mode === 'target' ? discount.mode : 'percent';
    const raw = discount.value === undefined || discount.value === null ? '' : String(discount.value).trim();
    return { mode, raw };
  }
  const raw = discount === undefined || discount === null || discount === 0 || discount === '' ? '' : String(discount).trim();
  return { mode: 'percent', raw };
}

function grossTotalForItems(items, percent) {
  const rate = costUnits(percent, 'la tasa de ITBIS');
  let grossTotalCents = 0n;
  for (const item of items) {
    const unitPrice = unitPriceOf(item);
    const quantity = quantityOf(item.quantity);
    const amounts = saleLineAmounts(costUnits(unitPrice, 'el precio'), quantity, item.product.taxable ? rate : 0n);
    grossTotalCents += amounts.total;
  }
  return grossTotalCents;
}

export function quoteSale(items, percent, discount = 0) {
  const rate = costUnits(percent, 'la tasa de ITBIS');
  let count = 0n;
  const computed = [];
  const lines = items.map(item => {
    const catalogPrice = (item.product.pricesExact ?? item.product.prices)[item.priceLevel];
    const unitPrice = unitPriceOf(item);
    const quantity = quantityOf(item.quantity);
    const amounts = saleLineAmounts(costUnits(unitPrice, 'el precio'), quantity, item.product.taxable ? rate : 0n);
    count += quantity;
    computed.push({ ...amounts, taxable: item.product.taxable });
    return {
      ...item,
      catalogPrice,
      unitPrice,
      priceEdited: item.customPrice !== undefined && item.customPrice !== null,
      updateCatalogPrice: Boolean(item.updateCatalogPrice),
      subtotal: Number(money(amounts.total)),
      itbis: Number(money(amounts.tax)),
    };
  });
  const grossTotalCents = computed.reduce((sum, line) => sum + line.total, 0n);
  const { mode, raw } = normalizeDiscount(discount);
  let discountBps = 0n;
  let discountAmountCents = null;
  let discountError = null;
  if (raw !== '') {
    try {
      const units = cents(
        raw,
        mode === 'target' ? 'el total acordado' : mode === 'amount' ? 'el monto de descuento' : 'el porcentaje de descuento',
      );
      if (mode === 'percent') {
        if (units > 10000n) discountError = 'El descuento no puede superar el 100 %.';
        else discountBps = units;
      } else if (mode === 'target') {
        if (grossTotalCents > 0n) {
          if (units > grossTotalCents) {
            discountError = 'El monto en «Dejar en» no puede superar el total actual.';
          } else if (units < grossTotalCents) {
            discountAmountCents = grossTotalCents - units;
          }
        }
      } else {
        if (grossTotalCents > 0n && units > grossTotalCents) {
          discountError = 'El descuento no puede superar el total de la venta.';
        } else if (grossTotalCents > 0n) {
          discountAmountCents = units;
        }
      }
    } catch {
      discountError = mode === 'target'
        ? 'Indica un total acordado válido (hasta dos decimales).'
        : mode === 'amount'
          ? 'Indica un monto de descuento válido (hasta dos decimales).'
          : 'Indica un porcentaje entre 0 % y 100 % (hasta dos decimales).';
    }
  }
  const doc = saleDocumentTotals(computed, discountBps, rate, discountAmountCents);
  return {
    lines,
    discountError,
    totals: {
      items: Number(decimalUnits(count, 2)),
      subtotal: Number(money(doc.base)),
      grossTotal: Number(money(doc.grossTotal)),
      discount: Number(money(doc.discount)),
      discountPercent: Number(money(doc.discountBps)),
      itbis: Number(money(doc.tax)),
      total: Number(money(doc.total)),
      roundingAdjustment: Number(decimalUnits(doc.roundingAdjustment ?? 0n, 2)),
    },
  };
}

export function saleRequest(items, settings, customerId, condition, comprobante, cashSession, paymentMethod, discount = 0, dueDate = null, hold = null, initialPayment = null, authPin = null, paymentReference = '') {
  if (!items.length || items.some(item => item.product.databaseId !== settings.databaseId)) {
    throw new Error('Revisa la base y los artículos de la venta.');
  }
  if (cashSession && (!cashSession.open || !Number.isSafeInteger(cashSession.id))) {
    throw new Error('La caja está cerrada. Ábrela para facturar.');
  }
  const { mode, raw } = normalizeDiscount(discount);
  let discountField = {};
  if (raw !== '') {
    const units = cents(
      raw,
      mode === 'target' ? 'el total acordado' : mode === 'amount' ? 'el monto de descuento' : 'el porcentaje de descuento',
    );
    if (mode === 'target') {
      const grossTotalCents = grossTotalForItems(items, settings.itbisRate);
      if (units > grossTotalCents) throw new Error('El monto en «Dejar en» no puede superar el total actual.');
      const delta = grossTotalCents - units;
      if (delta > 0n) discountField = { descuentoMonto: Number(money(delta)) };
    } else if (units > 0n) {
      if (mode === 'amount') discountField = { descuentoMonto: Number(money(units)) };
      else {
        if (units > 10000n) throw new Error('El descuento no puede superar el 100 %.');
        discountField = { descuentoPorcentaje: Number(money(units)) };
      }
    }
  }
  const holdFields = hold && Number.isSafeInteger(hold.id) && hold.id > 0 && Number.isSafeInteger(hold.version) && hold.version > 0
    ? { esperaId: hold.id, versionEspera: hold.version }
    : {};
  const initialPaymentFields = condition === 'credito' && initialPayment && Number(initialPayment.amount) > 0
    ? { abonoInicial: String(initialPayment.amount), metodoAbono: initialPayment.method }
    : {};
  const cleanPaymentReference = typeof paymentReference === 'string' ? paymentReference.trim() : '';
  return { databaseId: settings.databaseId, clienteId: customerId,
    ...(cashSession ? { cajaId: cashSession.id, metodoPago: condition === 'credito' ? 'credito' : paymentMethod } : {}),
    ...(condition !== 'credito' && cleanPaymentReference ? { referenciaPago: cleanPaymentReference } : {}),
    condicion: condition === 'credito' ? 'Credito' : 'Contado', tipoComprobante: comprobante,
    ...discountField,
    ...initialPaymentFields,
    ...(authPin ? { pinAutorizacion: authPin } : {}),
    ...holdFields,
    ...(condition === 'credito' && dueDate ? { vencimiento: dueDate } : {}),
    versionConfiguracion: settings.version,
    items: items.map(({ product, priceLevel, quantity, customPrice, updateCatalogPrice }) => ({
      productoId: product.id,
      versionProducto: product.version,
      nivelPrecio: levels[priceLevel],
      cantidad: decimalUnits(quantityOf(quantity), 2),
      ...(customPrice !== undefined && customPrice !== null ? { precioUnitario: customPrice } : {}),
      ...(customPrice !== undefined && customPrice !== null && updateCatalogPrice === true ? { actualizarPrecioCatalogo: true } : {}),
    })) };
}

export function quoteWorkshopItems(items, percent, discount = 0) {
  const rate = costUnits(percent, 'la tasa de ITBIS');
  let count = 0n;
  const computed = [];
  const lines = items.map(item => {
    const netQty = quantityUnits(item.netQuantity ?? 0, 'la cantidad neta');
    if (netQty <= 0n) {
      return { ...item, subtotal: 0, itbis: 0, base: 0 };
    }
    const unitPrice = item.priceExact ?? item.price;
    const amounts = saleLineAmounts(costUnits(unitPrice, 'el precio'), netQty, item.taxable ? rate : 0n);
    count += netQty;
    computed.push({ ...amounts, taxable: Boolean(item.taxable) });
    return {
      ...item,
      subtotal: Number(money(amounts.total)),
      itbis: Number(money(amounts.tax)),
      base: Number(money(amounts.base)),
    };
  });
  const grossTotalCents = computed.reduce((sum, line) => sum + line.total, 0n);
  const { mode, raw } = normalizeDiscount(discount);
  let discountBps = 0n;
  let discountAmountCents = null;
  let discountError = null;
  if (raw !== '') {
    try {
      const units = cents(
        raw,
        mode === 'target' ? 'el total acordado' : mode === 'amount' ? 'el monto de descuento' : 'el porcentaje de descuento',
      );
      if (mode === 'percent') {
        if (units > 10000n) discountError = 'El descuento no puede superar el 100 %.';
        else discountBps = units;
      } else if (mode === 'target') {
        if (grossTotalCents > 0n) {
          if (units > grossTotalCents) {
            discountError = 'El monto en «Dejar en» no puede superar el total actual.';
          } else if (units < grossTotalCents) {
            discountAmountCents = grossTotalCents - units;
          }
        }
      } else {
        if (grossTotalCents > 0n && units > grossTotalCents) {
          discountError = 'El descuento no puede superar el total de la cuenta.';
        } else if (grossTotalCents > 0n) {
          discountAmountCents = units;
        }
      }
    } catch {
      discountError = mode === 'target'
        ? 'Indica un total acordado válido (hasta dos decimales).'
        : mode === 'amount'
          ? 'Indica un monto de descuento válido (hasta dos decimales).'
          : 'Indica un porcentaje entre 0 % y 100 % (hasta dos decimales).';
    }
  }
  const doc = saleDocumentTotals(computed, discountBps, rate, discountAmountCents);
  return {
    lines,
    discountError,
    totals: {
      items: Number(decimalUnits(count, 2)),
      subtotal: Number(money(doc.base)),
      grossTotal: Number(money(doc.grossTotal)),
      discount: Number(money(doc.discount)),
      discountPercent: Number(money(doc.discountBps)),
      itbis: Number(money(doc.tax)),
      total: Number(money(doc.total)),
      roundingAdjustment: Number(decimalUnits(doc.roundingAdjustment ?? 0n, 2)),
    },
  };
}

export function workshopBillRequest(account, settings, customerId, condition, comprobante, cashSession, paymentMethod, discount = 0, dueDate = null) {
  if (!account || account.databaseId !== settings.databaseId) {
    throw new Error('La base cambió. Actualiza antes de cobrar la cuenta.');
  }
  if (!cashSession?.open || !Number.isSafeInteger(cashSession.id)) {
    throw new Error('La caja está cerrada. Ábrela para cobrar esta cuenta.');
  }
  const { mode, raw } = normalizeDiscount(discount);
  let discountField = {};
  if (raw !== '') {
    const units = cents(
      raw,
      mode === 'target' ? 'el total acordado' : mode === 'amount' ? 'el monto de descuento' : 'el porcentaje de descuento',
    );
    if (mode === 'target') {
      const rate = costUnits(settings.itbisRate, 'la tasa de ITBIS');
      let grossTotalCents = 0n;
      for (const item of account.items ?? []) {
        const netQty = quantityUnits(item.netQuantity ?? 0, 'la cantidad neta');
        if (netQty <= 0n) continue;
        const unitPrice = item.priceExact ?? item.price;
        grossTotalCents += saleLineAmounts(costUnits(unitPrice, 'el precio'), netQty, item.taxable ? rate : 0n).total;
      }
      if (units > grossTotalCents) throw new Error('El monto en «Dejar en» no puede superar el total actual.');
      const delta = grossTotalCents - units;
      if (delta > 0n) discountField = { descuentoMonto: Number(money(delta)) };
    } else if (units > 0n) {
      if (mode === 'amount') discountField = { descuentoMonto: Number(money(units)) };
      else {
        if (units > 10000n) throw new Error('El descuento no puede superar el 100 %.');
        discountField = { descuentoPorcentaje: Number(money(units)) };
      }
    }
  }
  return {
    databaseId: settings.databaseId,
    accountId: account.id,
    version: account.version,
    clienteId: customerId,
    cajaId: cashSession.id,
    condicion: condition === 'credito' ? 'Credito' : 'Contado',
    tipoComprobante: comprobante,
    metodoPago: condition === 'credito' ? 'credito' : paymentMethod,
    ...discountField,
    ...(condition === 'credito' && dueDate ? { vencimiento: dueDate } : {}),
    versionConfiguracion: settings.version,
  };
}

export function formatSaleNumber(saleId) {
  return 'F-' + String(saleId).padStart(6, '0');
}

export function receiptFromConfirmation(snapshot) {
  const saleId = snapshot.result?.ventaId ?? snapshot.result?.id;
  const doc = snapshot.state.facturas.find(row => row.id === saleId);
  if (!doc) throw new Error('Falta la factura en la confirmación del servidor.');
  const localReference = typeof snapshot.localReceipt === 'string' ? snapshot.localReceipt : null;
  const parsedCreatedAt = typeof doc.creadoEn === 'string' && doc.creadoEn.includes('T') ? new Date(doc.creadoEn) : null;
  const validCreatedAt = parsedCreatedAt && !Number.isNaN(parsedCreatedAt.getTime()) ? parsedCreatedAt : null;
  const initialAbono = doc.condicion === 'Credito'
    ? (snapshot.state.abonos ?? []).find(a =>
        (snapshot.result?.initialPaymentId && a.id === snapshot.result.initialPaymentId) ||
        (a.tipo === 'cobro' && a.ventaId === doc.id),
      )
    : null;
  const initialPayment = initialAbono && Number(initialAbono.monto) > 0
    ? {
        amount: Number(initialAbono.monto),
        method: initialAbono.metodoPago,
        methodLabel: STORED_PAYMENT_LABELS[initialAbono.metodoPago] ?? initialAbono.metodoPago,
        remaining: Math.max(0, Math.round((doc.total - Number(initialAbono.monto)) * 100) / 100),
      }
    : null;
  return { invoiceNumber: formatSaleNumber(doc.id),
    ...(localReference ? { localReference } : {}),
    ...(validCreatedAt ? { date: validCreatedAt } : { dateOnly: doc.fechaISO }),
    useExactUnitMoney: true,
    dueDate: doc.vencimiento ?? null,
    ...(initialPayment ? { initialPayment } : {}),
    customerName: doc.cliente, customerRnc: doc.clienteRnc, ncf: localReference ? null : doc.ncf,
    comprobante: doc.tipoComprobante, itbisRate: null,
    conditionLabel: doc.condicion === 'Credito' ? 'Crédito' : 'Contado',
    paymentLabel: STORED_PAYMENT_LABELS[doc.metodoPago],
    paymentReference: doc.referenciaPago || '',
    totals: {
      subtotal: doc.base,
      ...((doc.descuento ?? 0) > 0 ? { grossTotal: Math.round((doc.total + doc.descuento) * 100) / 100 } : {}),
      discount: doc.descuento ?? 0,
      discountPercent: doc.descuentoPorcentaje ?? 0,
      itbis: doc.itbis,
      total: doc.total,
    },
    lines: doc.items.map(row => ({ key: row.id, product: { name: row.nombre }, quantity: row.cant,
      unitPrice: row.precioExacto ?? row.precio, subtotal: row.subtotal })) };
}

const STORED_PAYMENT_LABELS = {
  efectivo: 'Efectivo',
  tarjeta: 'Tarjeta',
  transferencia: 'Transferencia',
  cheque: 'Cheque',
  credito: 'Crédito',
};

export function receiptFromStoredSale(sale) {
  if (!sale) return null;
  const rawTimestamp = typeof sale.createdAt === 'string' && sale.createdAt.includes('T')
    ? sale.createdAt
    : (typeof sale.date === 'string' ? sale.date : '');
  const hasTime = rawTimestamp.includes('T');
  const parsedDate = hasTime ? new Date(rawTimestamp) : null;
  const validDate = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : null;
  const rawDate = typeof sale.date === 'string' ? sale.date : rawTimestamp;
  const discount = Number(sale.discount ?? 0) || 0;
  const total = Number(sale.total ?? 0) || 0;
  const subtotal = Number(sale.subtotal ?? sale.netBase ?? 0) || 0;
  const itbis = Number(sale.itbis ?? 0) || 0;
  const methodKey = sale.condition === 'credito' ? 'credito' : (sale.paymentMethod ?? sale.method);
  const paymentLabel = STORED_PAYMENT_LABELS[methodKey] ?? (sale.condition === 'credito' ? 'Crédito' : null);
  return {
    invoiceNumber: sale.number || formatSaleNumber(sale.id),
    ...(validDate ? { date: validDate } : { dateOnly: rawDate.slice(0, 10) }),
    useExactUnitMoney: true,
    dueDate: sale.dueDate ?? null,
    customerName: sale.customerName || 'Cliente Contado',
    customerRnc: sale.customerRnc || null,
    ncf: sale.ncf || null,
    comprobante: sale.comprobante || 'B02',
    itbisRate: null,
    conditionLabel: sale.condition === 'credito' ? 'Crédito' : 'Contado',
    paymentLabel,
    paymentReference: sale.paymentReference || '',
    voided: sale.status === 'anulada',
    voidReason: sale.voidReason || null,
    voidedAt: sale.voidedAt || null,
    totals: {
      subtotal,
      ...(discount > 0 ? { grossTotal: Math.round((total + discount) * 100) / 100 } : {}),
      discount,
      discountPercent: Number(sale.discountPercent ?? 0) || 0,
      itbis,
      total,
    },
    lines: (sale.lines ?? []).map((line, index) => ({
      key: line.id ?? `${line.productId ?? index}-${index}`,
      product: { name: line.name, code: line.code },
      quantity: line.quantity,
      unitPrice: line.priceExact ?? line.price ?? line.unitPrice ?? 0,
      subtotal: line.subtotal,
    })),
  };
}
