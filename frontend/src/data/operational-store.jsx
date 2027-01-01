import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { PosStoreContext } from './pos-context.jsx';
import { catalogCategories } from './catalog-options.js';
import { purchaseOperation } from './operational-purchases.js';
import { compareFormulas, compareSuppliers } from '../lib/suppliers.js';
import { isOwner, normalizeRole } from '../../../src/pos/roles.js';

const adaptedProductCache = new WeakMap();
function productFromSnapshot(p, databaseId) {
  let cached = adaptedProductCache.get(p);
  if (cached && cached.databaseId === databaseId) return cached;
  cached = {
    id: p.id, version: p.version, databaseId, code: p.codigo, reference: p.referencia ?? '', altCodes: p.codigosAlternativos ?? [],
    name: p.nombre, brand: p.marca, category: p.categoria, location: p.ubicacion, minStock: p.stockMinimo,
    taxable: p.gravado, notifyMinStock: p.notificarMinimo ?? true,
    cost: p.costo, costExact: p.costoExacto ?? p.costo.toFixed(4), stock: p.stock,
    pricesExact: p.preciosExactos,
    prices: { p1: p.precio1, p2: p.precio2, p3: p.precio3 },
  };
  adaptedProductCache.set(p, cached);
  return cached;
}

const businessFields = { name: 'empresa', rnc: 'rnc', phone: 'tel', email: 'correo', address: 'direccion' };
const billingFields = { itbisRate: 'itbisPorcentaje', rounding: 'redondeo', defaultPriceLevel: 'nivelPrecioPredeterminado',
  printer: 'formatoImpresion', ticketFooter: 'pieTicket', allowNegativeStock: 'permitirStockNegativo', dailyGoal: 'metaDiaria' };
const contactFields = { name: 'nombre', rnc: 'rnc', phone: 'tel', email: 'correo' };
const customerFields = { ...contactFields, address: 'direccion', creditLimit: 'limiteCredito' };
const customerWriteFields = { ...customerFields, allowsCredit: 'permiteCredito' };
const supplierFields = { ...contactFields, contact: 'contacto', creditDays: 'diasCredito', formulaId: 'formulaId' };
const localId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function readFields(row, fields) {
  return Object.fromEntries(Object.entries(fields).map(([key, api]) => [key, row?.[api] ?? null]));
}
function writeFields(dto, fields) {
  return Object.fromEntries(Object.entries(fields).filter(([key]) => Object.hasOwn(dto, key))
    .map(([key, api]) => [api, dto[key]]));
}
import { formatSaleNumber } from './operational-sales.js';
const recordIdentity = (row, databaseId) => ({ id: row.id, version: row.version, databaseId });
const formatPurchaseNumber = id => 'C-' + String(id).padStart(6, '0');
const compareIsoDesc = (a, b) => {
  const sa = String(a ?? '');
  const sb = String(b ?? '');
  return sb > sa ? 1 : sb < sa ? -1 : 0;
};
const newestFirst = (a, b) => compareIsoDesc(a.date, b.date) || b.id - a.id;
const documentLine = row => ({ id: row.id, productId: row.productoId, code: row.codigo, name: row.nombre,
  quantity: row.cant, subtotal: row.subtotal });

function groupAbonosByDoc(abonos) {
  const paymentsBySale = new Map();
  const paymentsByPurchase = new Map();
  for (let i = 0; i < abonos.length; i++) {
    const a = abonos[i];
    const adj = Number(a.ajusteCentavos ?? 0) || 0;
    const payment = {
      id: a.id,
      date: a.creadoEn,
      amount: a.monto,
      centsAdjustment: adj,
      cashAmount: a.metodoPago === 'efectivo' ? Math.round(((Number(a.monto) || 0) + adj) * 100) / 100 : null,
      batchId: a.loteId || '',
      method: a.metodoPago,
      reference: a.referencia,
      note: a.nota,
      cashSessionId: a.cajaId,
    };
    if (a.ventaId != null) {
      let list = paymentsBySale.get(a.ventaId);
      if (!list) { list = []; paymentsBySale.set(a.ventaId, list); }
      list.push(payment);
    }
    if (a.compraId != null) {
      let list = paymentsByPurchase.get(a.compraId);
      if (!list) { list = []; paymentsByPurchase.set(a.compraId, list); }
      list.push(payment);
    }
  }
  return { paymentsBySale, paymentsByPurchase };
}

function presentSalesAndReceivables(facturas, paymentsBySale, databaseId) {
  if (!Array.isArray(facturas) || !facturas.length) return { sales: [], receivables: [] };
  const sales = facturas.map(s => ({
    id: s.id, version: s.version ?? 1, databaseId, customerId: s.clienteId, customerName: s.cliente, customerRnc: s.clienteRnc,
    number: formatSaleNumber(s.id), date: s.fechaISO, createdAt: s.creadoEn ?? null, dueDate: s.vencimiento ?? null,
    ncf: s.ncf, comprobante: s.tipoComprobante, condition: s.condicion === 'Credito' ? 'credito' : 'contado',
    method: s.metodoPago, paymentMethod: s.metodoPago, paymentReference: s.referenciaPago ?? '', cashSessionId: s.cajaId,
    status: s.estado === 'anulada' ? 'anulada' : s.condicion === 'Credito' ? (Math.round(((s.pagado ?? 0) + (s.devueltoCredito ?? 0)) * 100) >= Math.round((s.total ?? 0) * 100) ? 'pagada' : 'pendiente') : 'pagada',
    voidedAt: s.anuladaEn ?? null, voidedBy: s.anuladaPor ?? null, voidReason: s.motivoAnulacion ?? null,
    discountPercent: s.descuentoPorcentaje ?? 0, discount: s.descuento ?? 0,
    subtotal: s.base, netBase: s.base, itbis: s.itbis, total: s.total, paid: s.pagado ?? 0,
    returned: s.devuelto ?? 0, returnedCredit: s.devueltoCredito ?? 0, returns: s.devoluciones ?? [],
    payments: paymentsBySale.get(s.id) ?? [],
    lines: s.items.map(line => ({
      ...documentLine(line),
      returned: line.devuelto ?? 0,
      price: line.precio,
      priceExact: line.precioExacto,
      costUnit: line.costoUnitarioExacto ?? (line.costoUnitario !== null && line.costoUnitario !== undefined ? String(line.costoUnitario) : null),
      base: line.base,
      itbis: line.itbis,
    })),
  })).sort(newestFirst);
  const receivables = [];
  for (let i = 0; i < sales.length; i++) {
    const s = sales[i];
    if (s.condition !== 'credito' || s.status === 'anulada') continue;
    receivables.push({
      id: s.id, version: s.version, databaseId, document: s.ncf || s.number, number: s.number, ncf: s.ncf,
      partyId: s.customerId, partyName: s.customerName, customerRnc: s.customerRnc, date: s.date, dueDate: s.dueDate,
      discount: s.discount ?? 0,
      amount: s.total, paid: s.paid, returned: s.returned ?? 0, returnedCredit: s.returnedCredit ?? 0,
      returns: s.returns ?? [], payments: s.payments,
      hasReturnableItems: s.lines.some(line => (line.quantity - (line.returned ?? 0)) > 0),
    });
  }
  return { sales, receivables };
}

function presentPurchasesAndPayables(compras, paymentsByPurchase, databaseId, products = []) {
  if (!Array.isArray(compras) || !compras.length) return { purchases: [], payables: [] };
  const refById = new Map();
  const refByCode = new Map();
  if (Array.isArray(products)) {
    for (let i = 0; i < products.length; i++) {
      const p = products[i];
      if (!p?.reference) continue;
      if (p.id != null) refById.set(p.id, p.reference);
      if (p.code) refByCode.set(String(p.code).toLowerCase(), p.reference);
    }
  }
  const purchases = compras.map(c => ({
    id: c.id, version: c.version ?? 1, databaseId, supplierId: c.suplidorId, supplierName: c.suplidor,
    number: formatPurchaseNumber(c.id), supplierInvoice: c.numero, date: c.fechaISO,
    condition: c.condicion === 'Credito' ? 'credito' : 'contado', dueDate: c.vencimiento ?? null,
    status: c.estado === 'anulada' ? 'anulada' : c.condicion === 'Credito' ? (Math.round(((c.pagado ?? 0) + (c.devueltoCredito ?? 0)) * 100) >= Math.round((c.total ?? 0) * 100) ? 'pagada' : 'pendiente') : 'pagada',
    voidedAt: c.anuladaEn ?? null, voidedBy: c.anuladaPor ?? null, voidReason: c.motivoAnulacion ?? null,
    subtotal: c.subtotal ?? c.total, adjustment: c.ajuste ?? 0, adjustmentNote: c.notaAjuste ?? '',
    total: c.total, paid: c.pagado ?? 0, returned: c.devuelto ?? 0, returnedCredit: c.devueltoCredito ?? 0,
    returns: c.devoluciones ?? [], payments: paymentsByPurchase.get(c.id) ?? [],
    lines: c.items.map(line => ({ ...documentLine(line),
      reference: line.referencia || refById.get(line.productoId) || refByCode.get(String(line.codigo || '').toLowerCase()) || '',
      returned: line.devuelto ?? 0,
      cost: line.costo, costExact: line.costoExacto ?? line.costo.toFixed(4),
      pricesExact: line.preciosExactos, prices: { p1: line.p1, p2: line.p2, p3: line.p3 } })),
  })).sort(newestFirst);
  const payables = [];
  for (let i = 0; i < purchases.length; i++) {
    const c = purchases[i];
    if (c.condition !== 'credito' || c.status === 'anulada') continue;
    payables.push({
      id: c.id, version: c.version, databaseId, document: c.supplierInvoice, number: c.number,
      partyId: c.supplierId, partyName: c.supplierName, date: c.date, dueDate: c.dueDate,
      subtotal: c.subtotal ?? c.total, adjustment: c.adjustment ?? 0, adjustmentNote: c.adjustmentNote ?? '',
      amount: c.total, paid: c.paid, returned: c.returned ?? 0, returnedCredit: c.returnedCredit ?? 0,
      returns: c.returns ?? [], payments: c.payments,
      hasReturnableItems: c.lines.some(line => (line.quantity - (line.returned ?? 0)) > 0),
    });
  }
  return { purchases, payables };
}

function presentCashState(caja, abonos, sales, purchases) {
  const cashAbonos = [];
  const neededSaleIds = new Set();
  const neededPurchaseIds = new Set();
  for (let i = 0; i < abonos.length; i++) {
    const a = abonos[i];
    if (a.cajaId != null && a.metodoPago === 'efectivo') {
      cashAbonos.push(a);
      if (a.tipo === 'cobro' && a.ventaId != null) neededSaleIds.add(a.ventaId);
      else if (a.compraId != null) neededPurchaseIds.add(a.compraId);
    }
  }
  const saleLabels = new Map();
  if (neededSaleIds.size > 0) {
    for (let i = 0; i < sales.length; i++) {
      const s = sales[i];
      if (neededSaleIds.has(s.id)) {
        saleLabels.set(s.id, `${s.ncf || s.number} · ${s.customerName}`);
        if (saleLabels.size === neededSaleIds.size) break;
      }
    }
  }
  const purchaseLabels = new Map();
  if (neededPurchaseIds.size > 0) {
    for (let i = 0; i < purchases.length; i++) {
      const c = purchases[i];
      if (neededPurchaseIds.has(c.id)) {
        purchaseLabels.set(c.id, `${c.supplierInvoice || c.number} · ${c.supplierName}`);
        if (purchaseLabels.size === neededPurchaseIds.size) break;
      }
    }
  }
  const cashAbonoMoves = cashAbonos.map(a => {
    const target = a.tipo === 'cobro'
      ? (saleLabels.get(a.ventaId) ?? `Factura #${a.ventaId}`)
      : (purchaseLabels.get(a.compraId) ?? `Compra #${a.compraId}`);
    const adj = Number(a.ajusteCentavos ?? 0) || 0;
    const cashAmount = Math.round(((Number(a.monto) || 0) + adj) * 100) / 100;
    const adjNote = adj !== 0 ? `ajuste ${adj > 0 ? '+' : '−'}${Math.abs(adj).toFixed(2)}` : '';
    const detail = [a.referencia, a.nota, adjNote].filter(Boolean).join(' · ');
    return {
      id: 'abono-' + a.id,
      sessionId: a.cajaId,
      type: a.tipo,
      amount: cashAmount,
      appliedAmount: a.monto,
      centsAdjustment: adj,
      description: detail ? `${target} (${detail})` : target,
      date: a.creadoEn,
    };
  });
  const baseMovements = caja?.movements ?? [];
  const cashMovements = cashAbonoMoves.length
    ? [...baseMovements, ...cashAbonoMoves].sort((a, b) => compareIsoDesc(a.date, b.date))
    : [...baseMovements].sort((a, b) => compareIsoDesc(a.date, b.date));
  return {
    cashSession: caja?.session ?? { open: false, id: null, version: null, openedAt: '', cashier: '' },
    cashSummary: caja?.summary ?? {},
    cashMovements,
    closures: caja?.closures ?? [],
  };
}

function productPayload(p) {
  const prices = p.pricesExact ?? p.prices;
  const hasDelta = p.deltaStock !== undefined && p.deltaStock !== null && p.deltaStock !== '';
  return { codigo: p.code, nombre: p.name, marca: p.brand, categoria: p.category, ubicacion: p.location,
    stockMinimo: p.minStock, gravado: p.taxable, costo: p.cost,
    ...(hasDelta ? { deltaStock: String(p.deltaStock) } : { stock: p.stock }),
    ...(p.purchaseAdvance === true ? { adelantoCompra: true } : {}),
    ...(Object.hasOwn(p, 'reference') ? { referencia: p.reference ?? '' } : {}),
    ...(Object.hasOwn(p, 'notifyMinStock') ? { notificarMinimo: p.notifyMinStock } : {}),
    ...(Object.hasOwn(p, 'altCodes') ? { codigosAlternativos: p.altCodes } : {}),
    ...(p.adjustmentReason ? { motivoAjuste: p.adjustmentReason } : {}),
    ...(p.authPin ? { pinAutorizacion: p.authPin } : {}),
    precio1: prices.p1, precio2: prices.p2, precio3: prices.p3 };
}
function recordOperation(resource, dto, toPayload) {
  const existing = Number.isSafeInteger(dto.id) && dto.id > 0;
  if (!existing && (!toPayload || typeof dto.id !== 'string' || !localId.test(dto.id))) {
    throw new Error('El identificador del registro no es válido.');
  }
  const path = '/api/' + resource + (existing ? '/' + dto.id : '');
  const payload = toPayload ? toPayload(dto) : (resource === 'productos' && dto.authPin ? { pinAutorizacion: dto.authPin } : {});
  if (existing) payload.version = dto.version;
  return { databaseId: dto.databaseId, path, method: !toPayload ? 'DELETE' : existing ? 'PUT' : 'POST', payload };
}
function settingsOperation(dto) {
  if (Object.keys(dto).some(key => !['databaseId','version','business','pinEdicion','pinEdicionActual','billetesAperturaOpcionales','colorTema'].includes(key) && !Object.hasOwn(billingFields, key)) ||
      (Object.hasOwn(dto, 'business') && (!dto.business || typeof dto.business !== 'object' || Array.isArray(dto.business) ||
        Object.keys(dto.business).some(key => !Object.hasOwn(businessFields, key))))) {
    throw new Error('Los campos de configuración no son válidos.');
  }
  return { databaseId: dto.databaseId, path: '/api/configuracion', method: 'PUT',
    payload: {
      version: dto.version,
      ...writeFields(dto.business ?? {}, businessFields),
      ...writeFields(dto, billingFields),
      ...(Object.hasOwn(dto, 'pinEdicion') ? { pinEdicion: dto.pinEdicion } : {}),
      ...(dto.pinEdicionActual ? { pinEdicionActual: dto.pinEdicionActual } : {}),
      ...(Object.hasOwn(dto, 'billetesAperturaOpcionales') ? { billetesAperturaOpcionales: dto.billetesAperturaOpcionales } : {}),
      ...(Object.hasOwn(dto, 'colorTema') ? { colorTema: dto.colorTema } : {}),
    } };
}

function durableAction(client, operation) {
  const retries = new WeakMap();
  return async dto => {
    const retry = retries.get(dto);
    try {
      const result = await (retry ? retry() : client.writeOperation(operation(dto)));
      retries.delete(dto);
      return result;
    } catch (error) {
      if (error.definitive) retries.delete(dto);
      else if (error.retry) retries.set(dto, error.retry);
      throw error;
    }
  };
}
function actions(client) {
  const record = (resource, fields) => durableAction(client, dto => recordOperation(resource, dto, fields));
  const cash = action => durableAction(client, ({ databaseId, ...payload }) => ({ databaseId, method: 'POST', path: '/api/caja/' + action, payload }));
  return {
    openCash: cash('abrir'), closeCash: cash('cerrar'), addCashMovement: cash('movimiento'),
    registerSale: durableAction(client, ({ databaseId, ...payload }) => ({ databaseId, method: 'POST', path: '/api/ventas', payload })),
    voidSale: durableAction(client, ({ databaseId, saleId, version, reason }) => ({
      databaseId, method: 'POST', path: '/api/ventas/' + saleId + '/anular', payload: { version, motivo: reason },
    })),
    returnSale: durableAction(client, ({ databaseId, saleId, version, reason, refundMethod, cashSessionId, items }) => ({
      databaseId, method: 'POST', path: '/api/ventas/' + saleId + '/devolver',
      payload: {
        version,
        motivo: reason,
        metodoReembolso: refundMethod,
        ...(refundMethod === 'efectivo' ? { cajaId: cashSessionId } : {}),
        items: items.map(i => ({ ventaDetalleId: i.detailId, cantidad: i.quantity })),
      },
    })),
    recordReceivablePayment: durableAction(client, ({ databaseId, saleId, version, amount, documents, method, cashSessionId, centsAdjustment = 0, batchId = '', reference = '', note = '' }) => ({
      databaseId, method: 'POST', path: '/api/cuentas/cobros',
      payload: {
        ...(Array.isArray(documents) && documents.length
          ? { documentos: documents.map(d => ({ ventaId: d.saleId, version: d.version, monto: d.amount })) }
          : { ventaId: saleId, version, monto: amount }),
        metodoPago: method,
        ...(method === 'efectivo' ? { cajaId: cashSessionId } : {}),
        ...(method === 'efectivo' && Number(centsAdjustment) !== 0 ? { ajusteCentavos: Number(Number(centsAdjustment).toFixed(2)) } : {}),
        ...(batchId ? { loteId: batchId } : {}),
        referencia: reference,
        nota: note,
      },
    })),
    recordPayablePayment: durableAction(client, ({ databaseId, purchaseId, version, amount, documents, method, cashSessionId, centsAdjustment = 0, batchId = '', reference = '', note = '' }) => ({
      databaseId, method: 'POST', path: '/api/cuentas/pagos',
      payload: {
        ...(Array.isArray(documents) && documents.length
          ? { documentos: documents.map(d => ({ compraId: d.purchaseId, version: d.version, monto: d.amount })) }
          : { compraId: purchaseId, version, monto: amount }),
        metodoPago: method,
        ...(method === 'efectivo' ? { cajaId: cashSessionId } : {}),
        ...(method === 'efectivo' && Number(centsAdjustment) !== 0 ? { ajusteCentavos: Number(Number(centsAdjustment).toFixed(2)) } : {}),
        ...(batchId ? { loteId: batchId } : {}),
        referencia: reference,
        nota: note,
      },
    })),
    saveNcfSequence: durableAction(client, ({ databaseId, type, start, end, current, expiresAt, active, version }) => ({
      databaseId, method: 'PUT', path: '/api/ncf',
      payload: { tipo: type, inicio: Number(start), fin: Number(end), actual: Number(current), vencimiento: expiresAt, activa: Boolean(active), ...(version ? { version } : {}) },
    })),
    registerPurchase: durableAction(client, purchaseOperation),
    voidPurchase: durableAction(client, ({ databaseId, purchaseId, version, reason }) => ({
      databaseId, method: 'POST', path: '/api/compras/' + purchaseId + '/anular', payload: { version, motivo: reason },
    })),
    returnPurchase: durableAction(client, ({ databaseId, purchaseId, version, reason, refundMethod, cashSessionId, items }) => ({
      databaseId, method: 'POST', path: '/api/compras/' + purchaseId + '/devolver',
      payload: {
        version,
        motivo: reason,
        metodoReembolso: refundMethod,
        ...(refundMethod === 'efectivo' ? { cajaId: cashSessionId } : {}),
        items: items.map(i => ({ compraDetalleId: i.detailId, cantidad: i.quantity })),
      },
    })),
    saveProduct: record('productos', productPayload), deleteProduct: record('productos'),
    fetchTrash: async () => {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 15000);
      try {
        const response = await fetch('/api/papelera', {
          cache: 'no-store',
          signal: controller.signal,
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body.error || 'No se pudo cargar la papelera.');
        return body;
      } catch (err) {
        if (err?.name === 'AbortError') throw new Error('Tiempo de espera agotado al consultar la papelera.');
        if (err instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(String(err?.message || ''))) {
          throw new Error('Sin conexión al servidor. No se pudo cargar la papelera.');
        }
        throw err;
      } finally {
        window.clearTimeout(timer);
      }
    },
    restoreDeleted: durableAction(client, ({ resource, id, version, databaseId }) => ({
      databaseId,
      method: 'POST',
      path: '/api/' + resource + '/' + id + '/restaurar',
      payload: { version },
    })),
    fetchAuditLog: async (filters = {}) => {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 15000);
      try {
        const params = new URLSearchParams();
        if (filters.limit) params.set('limit', String(filters.limit));
        if (filters.offset) params.set('offset', String(filters.offset));
        if (filters.module && filters.module !== 'all') params.set('modulo', filters.module);
        if (filters.user && filters.user !== 'all') params.set('usuario', filters.user);
        if (filters.severity && filters.severity !== 'all') params.set('severidad', filters.severity);
        if (filters.query && filters.query.trim()) params.set('q', filters.query.trim());
        const qs = params.toString();
        const response = await fetch('/api/bitacora' + (qs ? `?${qs}` : ''), {
          cache: 'no-store',
          signal: controller.signal,
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body.error || 'No se pudo cargar la bitácora de actividad.');
        return body;
      } catch (err) {
        if (err?.name === 'AbortError') throw new Error('Tiempo de espera agotado al consultar la bitácora.');
        if (err instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(String(err?.message || ''))) {
          throw new Error('Sin conexión al servidor. No se pudo cargar la bitácora.');
        }
        throw err;
      } finally {
        window.clearTimeout(timer);
      }
    },
    fetchCashClosureDetail: async (closureId) => {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 15000);
      try {
        const response = await fetch('/api/caja/cierres/' + encodeURIComponent(String(closureId)), {
          cache: 'no-store',
          signal: controller.signal,
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body.error || 'No se pudo cargar el detalle del cierre de caja.');
        return body;
      } catch (err) {
        if (err?.name === 'AbortError') throw new Error('Tiempo de espera agotado al consultar el cierre de caja.');
        if (err instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(String(err?.message || ''))) {
          throw new Error('Sin conexión al servidor. No se pudo cargar el detalle del cierre.');
        }
        throw err;
      } finally {
        window.clearTimeout(timer);
      }
    },
    fetchProductMovements: async (productId) => {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 15000);
      try {
        const response = await fetch('/api/productos/' + encodeURIComponent(String(productId)) + '/movimientos', {
          cache: 'no-store',
          signal: controller.signal,
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body.error || 'No se pudo cargar el historial del artículo.');
        return body;
      } catch (err) {
        if (err?.name === 'AbortError') throw new Error('Tiempo de espera agotado al consultar el historial del artículo.');
        if (err instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(String(err?.message || ''))) {
          throw new Error('Sin conexión al servidor. No se pudo cargar el historial del artículo.');
        }
        throw err;
      } finally {
        window.clearTimeout(timer);
      }
    },
    saveCustomer: record('clientes', c => writeFields(c, customerWriteFields)), deleteCustomer: record('clientes'),
    saveSupplier: record('suplidores', s => writeFields(s, supplierFields)), deleteSupplier: record('suplidores'),
    saveFormula: record('formulas', f => ({ nombre: f.name, factorCosto: f.costFactor,
      recargo1: f.margins.p1, recargo2: f.margins.p2, recargo3: f.margins.p3 })), deleteFormula: record('formulas'),
    saveReminder: record('recordatorios', r => ({
      titulo: r.title,
      nota: r.note ?? '',
      fechaLimite: r.dueDate || null,
      horaLimite: r.dueDate ? (r.dueTime || '') : '',
      prioridad: r.priority || 'media',
      estado: r.status || 'pendiente',
      clienteId: r.customerId ?? null,
      suplidorId: r.supplierId ?? null,
      productoId: r.productId ?? null,
    })),
    deleteReminder: record('recordatorios'),
    saveHeldSale: record('espera', h => {
      const payload = {};
      if (Object.hasOwn(h, 'label')) payload.etiqueta = h.label;
      if (Object.hasOwn(h, 'customerId')) payload.clienteId = h.customerId ?? null;
      if (Object.hasOwn(h, 'comprobante')) payload.comprobante = h.comprobante;
      if (Object.hasOwn(h, 'condition')) payload.condicion = h.condition;
      if (Object.hasOwn(h, 'paymentMethod')) payload.metodoPago = h.paymentMethod;
      if (Object.hasOwn(h, 'discountMode')) payload.descuentoModo = h.discountMode;
      if (Object.hasOwn(h, 'discountValue')) payload.descuentoValor = h.discountValue ?? '';
      if (Object.hasOwn(h, 'items')) {
        payload.items = h.items.map(item => ({
          productoId: item.productId,
          nivelPrecio: item.priceLevel || 'p1',
          cantidad: Number(Number(item.quantity).toFixed(2)),
        }));
      }
      return payload;
    }),
    deleteHeldSale: record('espera'),
    saveHeldPurchase: record('compras-espera', h => {
      const payload = {};
      if (Object.hasOwn(h, 'label')) payload.etiqueta = h.label;
      if (Object.hasOwn(h, 'supplierId')) payload.suplidorId = h.supplierId ?? null;
      if (Object.hasOwn(h, 'invoice')) payload.numeroFactura = h.invoice ?? '';
      if (Object.hasOwn(h, 'invoiceDate')) payload.fechaFactura = h.invoiceDate || null;
      if (Object.hasOwn(h, 'condition')) payload.condicion = h.condition || 'credito';
      if (Object.hasOwn(h, 'dueDate')) payload.vencimiento = h.dueDate || null;
      if (Object.hasOwn(h, 'paperTotal')) payload.totalPapel = h.paperTotal ?? '';
      if (Object.hasOwn(h, 'invoiceAdjustment')) payload.ajuste = h.invoiceAdjustment ?? '';
      if (Object.hasOwn(h, 'invoiceAdjustmentNote')) payload.notaAjuste = h.invoiceAdjustmentNote ?? '';
      if (Object.hasOwn(h, 'items')) {
        payload.items = h.items.map(item => ({
          productoId: item.productId ?? null,
          codigo: item.code ?? '',
          referencia: item.reference ?? '',
          nombre: item.name ?? '',
          categoria: item.category ?? '',
          cantidad: Number(Number(item.quantity).toFixed(2)),
          ...(Number(item.appliedStockQty) > 0 ? { stockAdelantado: Number(Number(item.appliedStockQty).toFixed(2)) } : {}),
          precioLista: item.listPrice ?? '',
          precioListaAuto: Boolean(item.listPriceAuto),
          costo: item.cost ?? '',
          costoManual: Boolean(item.costManual),
          precio1: item.price1 ?? '',
          precio2: item.price2 ?? '',
          precio3: item.price3 ?? '',
        }));
      }
      return payload;
    }),
    deleteHeldPurchase: record('compras-espera'),
    updateSettings: durableAction(client, settingsOperation),
    openWorkshopAccount: durableAction(client, ({ databaseId, ...payload }) => ({
      databaseId, method: 'POST', path: '/api/taller', payload,
    })),
    dispatchWorkshopItems: durableAction(client, ({ databaseId, accountId, ...payload }) => ({
      databaseId, method: 'POST', path: '/api/taller/' + accountId + '/despachar', payload,
    })),
    returnWorkshopItem: durableAction(client, ({ databaseId, accountId, ...payload }) => ({
      databaseId, method: 'POST', path: '/api/taller/' + accountId + '/devolver', payload,
    })),
    cancelWorkshopAccount: durableAction(client, ({ databaseId, accountId, ...payload }) => ({
      databaseId, method: 'POST', path: '/api/taller/' + accountId + '/cancelar', payload,
    })),
    billWorkshopAccount: durableAction(client, ({ databaseId, accountId, ...payload }) => ({
      databaseId, method: 'POST', path: '/api/taller/' + accountId + '/facturar', payload,
    })),
  };
}

export function OperationalStoreProvider({ client, children }) {
  const state = useSyncExternalStore(client.subscribe, client.getState);
  const writes = useMemo(() => actions(client), [client]);
  const [account, setAccount] = useState({ id: null, username: '', role: 'cajero', resolved: false });
  useEffect(() => {
    const reload = () => { client.reload({ background: !!client.getState().snapshot, recover: true, resumeRecovery: true }).catch(() => {}); };
    const refreshVisible = event => {
      if (document.hidden) return;
      const current = client.getState();
      if (current.inFlightOperationId || (!event && current.busy)) return;
      client.reload({ background: true, recover: true, resumeRecovery: !!event }).catch(() => {});
    };
    reload();
    const timer = window.setInterval(refreshVisible, 5_000);
    window.addEventListener('focus', refreshVisible);
    document.addEventListener('visibilitychange', refreshVisible);
    window.addEventListener('online', reload);
    window.addEventListener('offline', reload);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshVisible);
      document.removeEventListener('visibilitychange', refreshVisible);
      window.removeEventListener('online', reload);
      window.removeEventListener('offline', reload);
    };
  }, [client]);
  useEffect(() => {
    if (!state.snapshot || state.authenticationRequired) return;
    let active = true;
    let retryTimer = null;
    let attempts = 0;
    const loadAccount = () => {
      fetch('/api/account', { credentials: 'same-origin', cache: 'no-store' })
        .then(res => res.ok ? res.json() : null)
        .then(info => {
          if (!active) return;
          if (info && typeof info.username === 'string') {
            setAccount({ id: info.id ?? null, username: info.username, role: normalizeRole(info.role), resolved: true });
            return;
          }
          if (++attempts < 3) retryTimer = window.setTimeout(loadAccount, 2500);
        })
        .catch(() => {
          if (active && ++attempts < 3) retryTimer = window.setTimeout(loadAccount, 2500);
        });
    };
    loadAccount();
    return () => { active = false; if (retryTimer) window.clearTimeout(retryTimer); };
  }, [state.snapshot?.databaseId, state.authenticationRequired, state.connection]);
  const { snapshot } = state;
  const rawState = snapshot?.state;
  const databaseId = snapshot?.databaseId ?? null;
  const products = useMemo(
    () => rawState?.productos.map(p => productFromSnapshot(p, databaseId)) ?? [],
    [rawState?.productos, databaseId],
  );
  const categories = useMemo(() => catalogCategories(rawState), [rawState?.catalogo, rawState?.productos]);
  const customers = useMemo(
    () => rawState?.clientes.map(c => ({ ...recordIdentity(c, databaseId), ...readFields(c, customerFields),
      isCashCustomer: c.esContado,
      allowsCredit: c.esContado ? false : (c.permiteCredito !== false),
      balance: c.deuda })) ?? [],
    [rawState?.clientes, databaseId],
  );
  const suppliers = useMemo(
    () => rawState?.suplidores
      .map(s => ({ ...recordIdentity(s, databaseId), ...readFields(s, supplierFields), balance: s.deuda ?? 0 }))
      .sort(compareSuppliers) ?? [],
    [rawState?.suplidores, databaseId],
  );
  const formulas = useMemo(() => {
    const supplierNameByFormulaId = new Map();
    for (const s of suppliers) {
      if (s.formulaId != null && !supplierNameByFormulaId.has(String(s.formulaId))) {
        supplierNameByFormulaId.set(String(s.formulaId), s.name);
      }
    }
    return (rawState?.formulas ?? [])
      .map(f => ({
        ...recordIdentity(f, databaseId),
        name: f.nombre,
        costFactor: f.factorCosto,
        margins: { p1: f.recargo1, p2: f.recargo2, p3: f.recargo3 },
      }))
      .sort((a, b) => compareFormulas(
        { ...a, sortName: supplierNameByFormulaId.get(String(a.id)) ?? a.name },
        { ...b, sortName: supplierNameByFormulaId.get(String(b.id)) ?? b.name },
      ));
  }, [rawState?.formulas, suppliers, databaseId]);
  const settings = useMemo(() => {
    const config = rawState?.configuracion;
    return {
      databaseId, version: config?.version ?? null, business: readFields(config, businessFields),
      ...readFields(config, billingFields), allowNegativeStock: false,
      pinEditActive: Boolean(config?.pinEdicionActivo),
      openingOptionalBills: Array.isArray(config?.billetesAperturaOpcionales) ? config.billetesAperturaOpcionales : [],
      themeColor: typeof config?.colorTema === 'string' ? config.colorTema : '',
      ncf: (rawState?.secuenciasNcf ?? []).map(n => ({ id: n.id, type: n.tipo, prefix: n.prefijo,
        start: n.inicio, end: n.fin, current: n.actual, expiresAt: n.vencimiento, active: n.activa, version: n.version })),
    };
  }, [rawState?.configuracion, rawState?.secuenciasNcf, databaseId]);
  const rawAbonos = rawState?.abonos;
  const { paymentsBySale, paymentsByPurchase } = useMemo(
    () => groupAbonosByDoc(rawAbonos ?? []),
    [rawAbonos],
  );
  const { sales, receivables } = useMemo(
    () => presentSalesAndReceivables(rawState?.facturas, paymentsBySale, databaseId),
    [rawState?.facturas, paymentsBySale, databaseId],
  );
  const { purchases, payables } = useMemo(
    () => presentPurchasesAndPayables(rawState?.compras, paymentsByPurchase, databaseId, products),
    [rawState?.compras, paymentsByPurchase, databaseId, products],
  );
  const cashData = useMemo(
    () => presentCashState(rawState?.caja, rawAbonos ?? [], sales, purchases),
    [rawState?.caja, rawAbonos, sales, purchases],
  );
  const workshopAccounts = useMemo(() => {
    const order = { abierta: 0, facturada: 1, cancelada: 2 };
    return (rawState?.cuentasTaller ?? []).map(a => ({
      id: a.id,
      version: a.version,
      databaseId,
      customerId: a.clienteId,
      customerName: a.cliente,
      mechanic: a.mecanico ?? '',
      vehicle: a.vehiculo ?? '',
      note: a.nota ?? '',
      status: a.estado,
      saleId: a.ventaId ?? null,
      openedBy: a.abiertaPor,
      openedAt: a.abiertaEn,
      closedAt: a.cerradaEn ?? null,
      items: (a.items ?? []).map(item => ({
        id: item.id,
        productId: item.productoId,
        code: item.codigo,
        name: item.nombre,
        taxable: item.gravado,
        priceLevel: item.nivelPrecio,
        price: item.precio,
        priceExact: item.precioExacto ?? item.precio.toFixed(4),
        quantity: item.cantidad,
        returnedQuantity: item.cantidadDevuelta,
        netQuantity: item.cantidadNeta,
        dispatchedBy: item.despachadoPor,
        withdrawnBy: item.retiradoPor ?? '',
        createdAt: item.creadoEn,
      })),
    })).sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || b.id - a.id);
  }, [rawState?.cuentasTaller, databaseId]);
  const reminders = useMemo(
    () => (rawState?.recordatorios ?? []).map(r => ({
      ...recordIdentity(r, databaseId),
      title: r.titulo,
      note: r.nota ?? '',
      dueDate: r.fechaLimite ?? null,
      dueTime: r.horaLimite ?? '',
      priority: r.prioridad,
      status: r.estado,
      customerId: r.clienteId ?? null,
      supplierId: r.suplidorId ?? null,
      productId: r.productoId ?? null,
      createdBy: r.creadoPor ?? '',
      completedBy: r.completadoPor ?? null,
      completedAt: r.completadoEn ?? null,
      createdAt: r.creadoEn ?? null,
      updatedAt: r.actualizadoEn ?? null,
    })),
    [rawState?.recordatorios, databaseId],
  );
  const heldSales = useMemo(
    () => (rawState?.ventasEspera ?? [])
      .map(h => ({
        ...recordIdentity(h, databaseId),
        label: h.etiqueta,
        customerId: h.clienteId ?? null,
        customerName: h.clienteNombre || 'Cliente Contado',
        comprobante: h.comprobante || 'B02',
        condition: h.condicion || 'contado',
        paymentMethod: h.metodoPago || 'efectivo',
        discountMode: h.descuentoModo || 'percent',
        discountValue: h.descuentoValor ?? '',
        createdBy: h.creadoPor ?? '',
        createdAt: h.creadoEn ?? null,
        updatedAt: h.actualizadoEn ?? h.creadoEn ?? null,
        items: (h.items ?? []).map(item => ({
          id: item.id,
          productId: item.productoId,
          priceLevel: item.nivelPrecio || 'p1',
          quantity: item.cantidad,
        })),
      }))
      .sort((a, b) => compareIsoDesc(a.updatedAt, b.updatedAt) || b.id - a.id),
    [rawState?.ventasEspera, databaseId],
  );
  const heldPurchases = useMemo(
    () => (rawState?.comprasEspera ?? [])
      .map(h => ({
        ...recordIdentity(h, databaseId),
        label: h.etiqueta,
        supplierId: h.suplidorId ?? null,
        supplierName: h.suplidorNombre ?? '',
        invoice: h.numeroFactura ?? '',
        invoiceDate: h.fechaFactura ?? null,
        condition: h.condicion || 'credito',
        dueDate: h.vencimiento ?? null,
        paperTotal: h.totalPapel ?? '',
        invoiceAdjustment: h.ajuste ?? '',
        invoiceAdjustmentNote: h.notaAjuste ?? '',
        createdBy: h.creadoPor ?? '',
        createdAt: h.creadoEn ?? null,
        updatedAt: h.actualizadoEn ?? h.creadoEn ?? null,
        items: (h.items ?? []).map(item => ({
          id: item.id,
          productId: item.productoId ?? null,
          code: item.codigo ?? '',
          reference: item.referencia ?? '',
          name: item.nombre ?? '',
          category: item.categoria ?? 'Motor',
          quantity: item.cantidad,
          appliedStockQty: Number(item.stockAdelantado ?? 0) || 0,
          listPrice: item.precioLista ?? '',
          listPriceAuto: Boolean(item.precioListaAuto),
          cost: item.costo ?? '',
          costManual: Boolean(item.costoManual),
          price1: item.precio1 ?? '',
          price2: item.precio2 ?? '',
          price3: item.precio3 ?? '',
        })),
      }))
      .sort((a, b) => compareIsoDesc(a.updatedAt, b.updatedAt) || b.id - a.id),
    [rawState?.comprasEspera, databaseId],
  );
  const rawRole = account.resolved ? account.role : (state.viewerRole ?? 'dueno');
  const role = normalizeRole(rawRole);
  const desktopMode = typeof window !== 'undefined' && Boolean(window.__FELIX_DESKTOP__);
  const runtime = useMemo(() => ({
    ...state, mode: desktopMode ? 'desktop' : 'online', databaseId, revision: snapshot?.revision ?? null,
    role, isOwner: isOwner(role), account,
    accountDetailsAvailable: true, reload: client.reload, checkLicense: client.checkLicense, retryPending: client.retryPending,
    readArchives: client.readArchives, archivePending: client.archivePending, logout: client.logout,
  }), [state, desktopMode, databaseId, snapshot?.revision, role, account, client]);
  const auditLog = useMemo(() => rawState?.bitacora ?? [], [rawState?.bitacora]);
  const value = useMemo(() => ({
    runtime, products, categories, customers, suppliers, formulas, settings, workshopAccounts, reminders, heldSales, heldPurchases, auditLog,
    sales, receivables, purchases, payables, ...cashData, ...writes,
  }), [runtime, products, categories, customers, suppliers, formulas, settings, workshopAccounts, reminders, heldSales, heldPurchases, auditLog, sales, receivables, purchases, payables, cashData, writes]);
  return <PosStoreContext.Provider value={value}>
    {children}
  </PosStoreContext.Provider>;
}
