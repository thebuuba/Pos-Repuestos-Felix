import { createHash, randomUUID } from 'node:crypto';
import { saleDocumentTotals, saleLineAmounts } from '../domain/sale-pricing.js';
import { validateState } from './legacy-state.js';
import { OperationError, fail, text, productCode, id, money, cents, signedCents, wholePesos, quantityUnits, signedQuantityUnits, costUnits, decimalUnits } from './operation-fields.js';
import {
  contactOperation,
  parseCustomerCreditFromDetalle,
  parseThemeColorFromDetalle,
  readCustomerAllowsCredit,
  restoreContactOperation,
  settingsOperation,
} from './contact-operations.js';
import { backupLayout, exportBackup, rows, tables } from './relational-backup.js';
import { readSchemaCapabilities } from './schema-capabilities.js';
import {
  breakdownToRows,
  cashOperation,
  cashPresentation,
  cashTurnTotals,
  lockCash,
  parseCashBreakdownFromDetalle,
  parseOptionalOpeningBillsFromDetalle,
  validateCashRestore,
} from './cash-operations.js';
import { isOwner, MAX_CASHIER_DISCOUNT_BPS, redactSnapshotForRole } from './roles.js';
import {
  accountPayment,
  addDaysIso,
  addMonthsIso,
  hasAccountV18Columns,
  hasPurchaseReturnsTables,
  hasSalePaymentReferenceColumn,
  ncfSequenceOperation,
  nextNcfIfActive,
  returnPurchaseItems,
  returnSaleItems,
  voidPurchase,
  voidSale,
} from './account-operations.js';
import {
  billWorkshopAccount, cancelWorkshopAccount, dispatchWorkshopItems,
  openWorkshopAccount, presentWorkshopAccount, returnWorkshopItem,
} from './workshop-operations.js';
import { presentReminder, reminderOperation } from './reminder-operations.js';
import { heldSaleOperation, presentHeldSale } from './held-sale-operations.js';
import { hasHeldPurchaseTables, heldPurchaseOperation, presentHeldPurchase } from './held-purchase-operations.js';
import {
  buildAuditForOperation,
  diffProductChanges,
  extractInlineStockPin,
  hasAuditTable,
  hasPinColumn,
  presentAuditRow,
  readAuditLog,
  readConfiguredPinHash,
  recordAuditEvent,
  recordAuditFailureStandalone,
  requireEditPinIfActive,
} from './audit-pin.js';
export { fail } from './operation-fields.js';
export { readAuditLog } from './audit-pin.js';

export const maintenanceLock = 74198232;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function prices(body, cost = costUnits(body.costo, 'el costo')) {
  return [decimalUnits(cost, 4), ...['precio1', 'precio2', 'precio3'].map(key => decimalUnits(costUnits(body[key], key), 4))];
}
const exactPrices = row => ({ p1: row.precio1, p2: row.precio2, p3: row.precio3 });
const quantityText = value => decimalUnits(value, 2);
const lineCents = (price, quantity, divisor) => (price * quantity + divisor / 2n) / divisor;
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  return JSON.stringify(value);
}
const number = value => {
  const result = Number(value);
  if (!Number.isFinite(result) || (typeof value === 'string' && /^\d+$/.test(value) && !Number.isSafeInteger(result))) fail('Identificador fuera del límite admitido.', 503);
  return result;
};
const date = value => String(value).slice(0, 10);
const displayDate = value => { const [year, month, day] = date(value).split('-'); return `${Number(day)}/${Number(month)}/${year}`; };
const iso = value => value instanceof Date ? value.toISOString() : (typeof value === 'string' && value ? new Date(value).toISOString() : value);
const normalizeCashRows = (data) => ({
  turnos_caja: data.turnos_caja.map(r => ({ ...r, abierto_en: iso(r.abierto_en), cerrado_en: r.cerrado_en ? iso(r.cerrado_en) : null })),
  movimientos_caja: data.movimientos_caja.map(r => ({ ...r, creado_en: iso(r.creado_en) })),
  abonos_cuentas: (data.abonos_cuentas || []).map(r => ({ ...r, creado_en: iso(r.creado_en) })),
  ventas: data.ventas,
});

function presentCustomerRow(row, fallbackPolicy = null) {
  const { creditoDetalle, ...rest } = row;
  const parsed = parseCustomerCreditFromDetalle(creditoDetalle);
  const fallback = fallbackPolicy && typeof fallbackPolicy === 'object' ? fallbackPolicy[String(rest.id)] : undefined;
  const allowsCredit = typeof parsed === 'boolean' ? parsed : (typeof fallback === 'boolean' ? fallback : true);
  return {
    ...rest,
    permiteCredito: rest.esContado ? false : allowsCredit,
  };
}
function presentConfig(config, billetesAperturaOpcionales = [], colorTema = '') {
  return {
    empresa: config.empresa,
    itbisRate: Number(config.tasa_itbis),
    configuracionVersion: number(config.version),
    configuracion: {
      version: number(config.version), empresa: config.empresa, rnc: config.rnc, tel: config.tel,
      correo: config.correo, direccion: config.direccion, itbisPorcentaje: Number((Number(config.tasa_itbis) * 100).toFixed(4)),
      redondeo: config.redondeo, nivelPrecioPredeterminado: config.nivel_precio_predeterminado, formatoImpresion: config.formato_impresion,
      pieTicket: config.pie_ticket, permitirStockNegativo: config.permitir_stock_negativo,
      metaDiaria: config.meta_diaria === null ? null : Number(config.meta_diaria),
      pinEdicionActivo: Boolean(config.pin_edicion_hash),
      billetesAperturaOpcionales: Array.isArray(billetesAperturaOpcionales) ? billetesAperturaOpcionales : [],
      colorTema: typeof colorTema === 'string' ? colorTema : '',
    },
  };
}
function presentNcf(rows) {
  return rows.map(s => ({
    id: number(s.id), tipo: s.tipo, prefijo: s.prefijo, inicio: number(s.inicio), fin: number(s.fin),
    actual: number(s.actual), vencimiento: date(s.vencimiento), activa: s.activa, version: number(s.version),
  }));
}
function presentSale(v, items) {
  return {
    id: number(v.id), version: number(v.version), cajaId: v.caja_id === null ? null : number(v.caja_id),
    metodoPago: v.metodo_pago, referenciaPago: v.referencia_pago ?? '',
    clienteId: number(v.cliente_id), cliente: v.cliente_nombre, clienteRnc: v.cliente_rnc,
    ncf: v.ncf, tipoComprobante: v.tipo_comprobante, fecha: displayDate(v.fecha), fechaISO: date(v.fecha),
    creadoEn: v.creado_en ? iso(v.creado_en) : null,
    vencimiento: v.vencimiento ? date(v.vencimiento) : null, condicion: v.condicion,
    descuentoPorcentaje: Number(v.descuento_porcentaje), descuento: Number(v.descuento),
    base: Number(v.base), itbis: Number(v.itbis), total: Number(v.total),
    pagado: Number(v.pagado ?? 0),
    devuelto: Number(v.devuelto ?? 0),
    devueltoCredito: Number(v.devuelto_credito ?? 0),
    devoluciones: (v.devoluciones ?? []).map(d => ({
      ...d,
      creadoEn: d.creadoEn ? iso(d.creadoEn) : null,
    })),
    estado: v.estado, anuladaEn: v.anulada_en ? iso(v.anulada_en) : null, anuladaPor: v.anulada_por, motivoAnulacion: v.motivo_anulacion,
    items,
  };
}
function presentPurchase(c, items) {
  const total = Number(c.total);
  const subtotal = c.subtotal !== undefined && c.subtotal !== null ? Number(c.subtotal) : total;
  const ajuste = c.ajuste !== undefined && c.ajuste !== null ? Number(c.ajuste) : 0;
  return {
    id: number(c.id), version: number(c.version), suplidorId: number(c.suplidor_id),
    suplidor: c.suplidor_nombre, numero: c.numero, fecha: displayDate(c.fecha), fechaISO: date(c.fecha),
    condicion: c.condicion, vencimiento: c.vencimiento ? date(c.vencimiento) : null,
    subtotal, ajuste, notaAjuste: c.nota_ajuste ?? '',
    total, pagado: Number(c.pagado ?? 0),
    devuelto: Number(c.devuelto ?? 0),
    devueltoCredito: Number(c.devuelto_credito ?? 0),
    devoluciones: (c.devoluciones ?? []).map(d => ({
      ...d,
      creadoEn: d.creadoEn ? iso(d.creadoEn) : null,
    })),
    estado: c.estado ?? 'activa',
    anuladaEn: c.anulada_en ? iso(c.anulada_en) : null,
    anuladaPor: c.anulada_por ?? null,
    motivoAnulacion: c.motivo_anulacion ?? null,
    items,
  };
}

async function hasPurchaseAdjustmentColumns(client) {
  const res = await client.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='compras' AND column_name='ajuste' LIMIT 1",
  );
  return res.rowCount > 0;
}
function presentAbono(a) {
  return {
    id: number(a.id), tipo: a.tipo,
    ventaId: a.venta_id === null ? null : number(a.venta_id),
    compraId: a.compra_id === null ? null : number(a.compra_id),
    cajaId: a.caja_id === null ? null : number(a.caja_id),
    metodoPago: a.metodo_pago, monto: Number(a.monto),
    ajusteCentavos: Number(a.ajuste_centavos ?? 0),
    loteId: a.lote_id ?? '',
    referencia: a.referencia, nota: a.nota,
    usuario: a.usuario, creadoEn: iso(a.creado_en),
  };
}

function validOptionalDate(value, label) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value + 'T00:00:00Z')) ||
      new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) !== value) {
    fail(`Revisa ${label}.`);
  }
  return value;
}

function itemsByDocument(details, key, present) {
  const grouped = new Map();
  for (const detail of details) {
    const docId = detail[key];
    if (!grouped.has(docId)) grouped.set(docId, []);
    grouped.get(docId).push(present(detail));
  }
  return grouped;
}
const lineFields = d => ({ id: number(d.id), productoId: number(d.producto_id), codigo: d.codigo,
  nombre: d.nombre, cant: Number(d.cantidad), subtotal: Number(d.total) });

export async function snapshotVersion(client, databaseLabel) {
  const system = (await client.query('SELECT database_id,revision FROM pos_privado.sistema WHERE id=1')).rows[0];
  if (!system) fail('Ejecuta las migraciones de la base antes de iniciar.', 503);
  return { databaseId: system.database_id, revision: number(system.revision), databaseLabel };
}
const isoSql = expr => `CASE WHEN ${expr} IS NULL THEN NULL ELSE to_char(date_trunc('milliseconds', (${expr} AT TIME ZONE 'UTC')), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END`;
const displayDateSql = expr => `(EXTRACT(DAY FROM ${expr})::int || '/' || EXTRACT(MONTH FROM ${expr})::int || '/' || to_char(${expr}, 'YYYY'))`;

function buildSnapshotSqlParts(caps, { compact = false, redactCosts = false, rawSales = false } = {}) {
  const { withAdj, withPin, withAudit, withHeldPurchases, withAccountV18, withPurchaseReturns, withSalePayRef } = caps;
  const productExpr = compact
    ? `json_build_array(
        p.id, p.version, p.codigo, p.nombre, p.marca, p.categoria, p.ubicacion,
        CASE WHEN p.gravado THEN 1 ELSE 0 END,
        p.stock::double precision, p.stock_minimo::double precision,
        CASE WHEN p.notificar_minimo THEN 1 ELSE 0 END,
        ${redactCosts ? `'0.0000'` : `p.costo::text`}, p.precio1::text, p.precio2::text, p.precio3::text, ac.codigos, p.referencia
      )`
    : `json_build_object(
        'id', p.id, 'version', p.version, 'codigo', p.codigo, 'referencia', p.referencia,
        'codigosAlternativos', COALESCE(ac.codigos, '[]'::json),
        'nombre', p.nombre, 'marca', p.marca, 'categoria', p.categoria, 'ubicacion', p.ubicacion,
        'gravado', p.gravado, 'activo', p.activo,
        'stock', p.stock::double precision, 'stockMinimo', p.stock_minimo::double precision,
        'notificarMinimo', p.notificar_minimo,
        'costo', ${redactCosts ? `0` : `p.costo::double precision`}, 'costoExacto', ${redactCosts ? `'0.0000'` : `p.costo::text`},
        'preciosExactos', json_build_object('p1', p.precio1::text, 'p2', p.precio2::text, 'p3', p.precio3::text),
        'precio1', p.precio1::double precision, 'precio2', p.precio2::double precision, 'precio3', p.precio3::double precision
      )`;
  const purchaseSelect = withAdj
    ? `'subtotal', c.subtotal::text, 'ajuste', c.ajuste::text, 'nota_ajuste', c.nota_ajuste,`
    : `'subtotal', c.total::text, 'ajuste', '0.00', 'nota_ajuste', '',`;
  const salePayRefSelect = withSalePayRef ? `'referencia_pago', v.referencia_pago,` : `'referencia_pago', '',`;
  const salePayRefPresented = withSalePayRef ? `COALESCE(v.referencia_pago, '')` : `''`;
  const abonoExtraSelect = withAccountV18
    ? `'ajuste_centavos', ajuste_centavos::text, 'lote_id', lote_id,`
    : `'ajuste_centavos', '0.00', 'lote_id', '',`;
  const purchaseReturnCtes = withPurchaseReturns
    ? `,
    purchase_returns AS (
      SELECT compra_id,
        sum(total) AS devuelto,
        sum(CASE WHEN metodo_reembolso='credito' THEN total ELSE 0 END) AS devuelto_credito
      FROM public.devoluciones_compra GROUP BY compra_id
    ),
    purchase_return_items AS (
      SELECT devolucion_id, json_agg(json_build_object(
        'id', id, 'compraDetalleId', compra_detalle_id, 'productoId', producto_id,
        'codigo', codigo, 'nombre', nombre, 'cant', cantidad::double precision,
        'costo', costo::double precision, 'costoExacto', costo::text,
        'subtotal', total::double precision
      ) ORDER BY id) AS items
      FROM public.devoluciones_compra_items GROUP BY devolucion_id
    ),
    purchase_return_list AS (
      SELECT d.compra_id, json_agg(json_build_object(
        'id', d.id, 'cajaId', d.caja_id, 'metodoReembolso', d.metodo_reembolso,
        'motivo', d.motivo, 'total', d.total::double precision, 'usuario', d.usuario,
        'creadoEn', d.creado_en, 'items', COALESCE(ri.items, '[]'::json)
      ) ORDER BY d.id) AS devoluciones
      FROM public.devoluciones_compra d
      LEFT JOIN purchase_return_items ri ON ri.devolucion_id=d.id
      GROUP BY d.compra_id
    ),
    purchase_detail_returned AS (
      SELECT compra_detalle_id, sum(cantidad) AS cant
      FROM public.devoluciones_compra_items GROUP BY compra_detalle_id
    ),
    supplier_returned_credit AS (
      SELECT c.suplidor_id, sum(d.total) AS devuelto
      FROM public.devoluciones_compra d JOIN public.compras c ON c.id=d.compra_id
      WHERE c.condicion='Credito' AND c.estado='activa' AND d.metodo_reembolso='credito'
      GROUP BY c.suplidor_id
    )`
    : '';
  const purchaseLinesQuery = withPurchaseReturns
    ? `SELECT cd.compra_id, json_agg(json_build_object(
        'id', cd.id, 'productoId', cd.producto_id, 'codigo', cd.codigo, 'nombre', cd.nombre,
        'cant', cd.cantidad::double precision,
        'devuelto', COALESCE(pdr.cant, 0)::double precision,
        'subtotal', cd.total::double precision,
        'costo', cd.costo::double precision, 'costoExacto', cd.costo::text,
        'preciosExactos', json_build_object('p1', cd.precio1::text, 'p2', cd.precio2::text, 'p3', cd.precio3::text),
        'p1', cd.precio1::double precision, 'p2', cd.precio2::double precision, 'p3', cd.precio3::double precision
      ) ORDER BY cd.id) AS items
      FROM public.compra_detalles cd
      LEFT JOIN purchase_detail_returned pdr ON pdr.compra_detalle_id=cd.id
      GROUP BY cd.compra_id`
    : `SELECT compra_id, json_agg(json_build_object(
        'id', id, 'productoId', producto_id, 'codigo', codigo, 'nombre', nombre,
        'cant', cantidad::double precision, 'devuelto', 0, 'subtotal', total::double precision,
        'costo', costo::double precision, 'costoExacto', costo::text,
        'preciosExactos', json_build_object('p1', precio1::text, 'p2', precio2::text, 'p3', precio3::text),
        'p1', precio1::double precision, 'p2', precio2::double precision, 'p3', precio3::double precision
      ) ORDER BY id) AS items
      FROM public.compra_detalles GROUP BY compra_id`;
  const supplierDebtExpr = withPurchaseReturns
    ? '(COALESCE(sb.total, 0) - COALESCE(spp.pagado, 0) - COALESCE(src.devuelto, 0))::double precision'
    : '(COALESCE(sb.total, 0) - COALESCE(spp.pagado, 0))::double precision';
  const supplierReturnJoin = withPurchaseReturns
    ? 'LEFT JOIN supplier_returned_credit src ON src.suplidor_id=sp.id'
    : '';
  const purchaseReturnFields = withPurchaseReturns
    ? `'devuelto', COALESCE(pr.devuelto, 0)::double precision, 'devuelto_credito', COALESCE(pr.devuelto_credito, 0)::double precision, 'devoluciones', COALESCE(prl.devoluciones, '[]'::json),`
    : `'devuelto', 0, 'devuelto_credito', 0, 'devoluciones', '[]'::json,`;
  const purchaseReturnJoins = withPurchaseReturns
    ? 'LEFT JOIN purchase_returns pr ON pr.compra_id=c.id LEFT JOIN purchase_return_list prl ON prl.compra_id=c.id'
    : '';
  const configPinSelect = withPin ? ',pin_edicion_hash' : '';
  const auditSelect = withAudit
    ? `COALESCE((SELECT json_agg(b ORDER BY b.creado_en DESC, b.id DESC) FROM (SELECT id,usuario_id,usuario_nombre,usuario_rol,modulo,accion,severidad,entidad,entidad_id,resumen,detalle,creado_en FROM public.bitacora_actividad ORDER BY creado_en DESC, id DESC LIMIT 40) b), '[]'::json)`
    : `'[]'::json`;
  const openingBillsSelect = withAudit
    ? `(SELECT detalle FROM public.bitacora_actividad WHERE accion='config_billetes_apertura' ORDER BY id DESC LIMIT 1)`
    : `NULL`;
  const themeColorSelect = withAudit
    ? `(SELECT detalle FROM public.bitacora_actividad WHERE accion='config_color_tema' ORDER BY id DESC LIMIT 1)`
    : `NULL`;
  const customerCreditCte = withAudit
    ? `,
    customer_credit_policy AS (
      SELECT DISTINCT ON (entidad_id) entidad_id AS cliente_id, detalle
      FROM public.bitacora_actividad
      WHERE entidad='cliente' AND accion='cliente_credito' AND entidad_id IS NOT NULL
      ORDER BY entidad_id, id DESC
    )`
    : '';
  const customerCreditField = withAudit ? `'creditoDetalle', ccp.detalle,` : `'creditoDetalle', NULL,`;
  const customerCreditJoin = withAudit ? 'LEFT JOIN customer_credit_policy ccp ON ccp.cliente_id=c.id' : '';
  const heldPurchaseCte = withHeldPurchases
    ? `,
    held_purchase_lines AS (
      SELECT espera_id, json_agg(json_build_object(
        'id', id, 'producto_id', producto_id, 'codigo', codigo, 'referencia', referencia,
        'nombre', nombre, 'categoria', categoria, 'cantidad', cantidad::text,
        'precio_lista', precio_lista, 'precio_lista_auto', precio_lista_auto,
        'costo', costo, 'costo_manual', costo_manual,
        'precio1', precio1, 'precio2', precio2, 'precio3', precio3
      ) ORDER BY id) AS items
      FROM public.compras_espera_items GROUP BY espera_id
    )${withAudit ? `,
    held_purchase_advances AS (
      SELECT DISTINCT ON (entidad_id) entidad_id AS espera_id, detalle
      FROM public.bitacora_actividad
      WHERE entidad='compra_espera' AND accion='compra_espera_adelanto' AND entidad_id IS NOT NULL
      ORDER BY entidad_id, id DESC
    )` : ''}`
    : '';
  const heldPurchaseSelect = withHeldPurchases
    ? `COALESCE((SELECT json_agg(json_build_object(
        'id', ce.id, 'version', ce.version, 'etiqueta', ce.etiqueta,
        'suplidor_id', ce.suplidor_id, 'suplidor_nombre', ce.suplidor_nombre,
        'numero_factura', ce.numero_factura, 'fecha_factura', ce.fecha_factura::text,
        'condicion', ce.condicion, 'vencimiento', ce.vencimiento::text,
        'total_papel', ce.total_papel, 'ajuste', ce.ajuste, 'nota_ajuste', ce.nota_ajuste,
        'creado_por', ce.creado_por, 'creado_en', ce.creado_en, 'actualizado_en', ce.actualizado_en,
        'adelanto_detalle', ${withAudit ? 'hpa.detalle' : 'NULL'},
        'items', COALESCE(hpl.items, '[]'::json)
      ) ORDER BY ce.id) FROM public.compras_espera ce LEFT JOIN held_purchase_lines hpl ON hpl.espera_id=ce.id ${withAudit ? 'LEFT JOIN held_purchase_advances hpa ON hpa.espera_id=ce.id ' : ''}WHERE ce.activo), '[]'::json)`
    : `'[]'::json`;
  const saleReturnCreatedExpr = rawSales ? isoSql('d.creado_en') : 'd.creado_en';
  const saleLineCostExpr = redactCosts
    ? `'costoUnitario', NULL, 'costoUnitarioExacto', NULL,`
    : `'costoUnitario', CASE WHEN vd.costo_unitario IS NULL THEN NULL ELSE vd.costo_unitario::double precision END, 'costoUnitarioExacto', vd.costo_unitario::text,`;
  const ctes = `
    WITH alt_codes AS (
      SELECT producto_id, json_agg(codigo ORDER BY id) AS codigos
      FROM public.productos_codigos GROUP BY producto_id
    ),
    sale_paid AS (
      SELECT venta_id, sum(monto) AS pagado FROM public.abonos_cuentas WHERE venta_id IS NOT NULL GROUP BY venta_id
    ),
    sale_returns AS (
      SELECT venta_id,
        sum(total) AS devuelto,
        sum(CASE WHEN metodo_reembolso='credito' THEN total ELSE 0 END) AS devuelto_credito
      FROM public.devoluciones_venta GROUP BY venta_id
    ),
    sale_return_items AS (
      SELECT devolucion_id, json_agg(json_build_object(
        'id', id, 'ventaDetalleId', venta_detalle_id, 'productoId', producto_id,
        'codigo', codigo, 'nombre', nombre, 'cant', cantidad::double precision,
        'precio', precio::double precision, 'precioExacto', precio::text,
        'subtotal', total::double precision
      ) ORDER BY id) AS items
      FROM public.devoluciones_venta_items GROUP BY devolucion_id
    ),
    sale_return_list AS (
      SELECT d.venta_id, json_agg(json_build_object(
        'id', d.id, 'cajaId', d.caja_id, 'metodoReembolso', d.metodo_reembolso,
        'motivo', d.motivo, 'total', d.total::double precision, 'usuario', d.usuario,
        'creadoEn', ${saleReturnCreatedExpr}, 'items', COALESCE(ri.items, '[]'::json)
      ) ORDER BY d.id) AS devoluciones
      FROM public.devoluciones_venta d
      LEFT JOIN sale_return_items ri ON ri.devolucion_id=d.id
      GROUP BY d.venta_id
    ),
    sale_detail_returned AS (
      SELECT venta_detalle_id, sum(cantidad) AS cant
      FROM public.devoluciones_venta_items GROUP BY venta_detalle_id
    ),
    purchase_paid AS (
      SELECT compra_id, sum(monto) AS pagado FROM public.abonos_cuentas WHERE compra_id IS NOT NULL GROUP BY compra_id
    )${purchaseReturnCtes},
    customer_sales AS (
      SELECT cliente_id, sum(total) AS total FROM public.ventas WHERE condicion='Credito' AND estado='activa' GROUP BY cliente_id
    ),
    customer_paid AS (
      SELECT v.cliente_id, sum(a.monto) AS pagado
      FROM public.abonos_cuentas a JOIN public.ventas v ON v.id=a.venta_id
      WHERE v.condicion='Credito' AND v.estado='activa' GROUP BY v.cliente_id
    ),
    customer_returned_credit AS (
      SELECT v.cliente_id, sum(d.total) AS devuelto
      FROM public.devoluciones_venta d JOIN public.ventas v ON v.id=d.venta_id
      WHERE v.condicion='Credito' AND v.estado='activa' AND d.metodo_reembolso='credito'
      GROUP BY v.cliente_id
    ),
    supplier_buys AS (
      SELECT suplidor_id, sum(total) AS total FROM public.compras WHERE condicion='Credito' AND estado='activa' GROUP BY suplidor_id
    ),
    supplier_paid AS (
      SELECT c.suplidor_id, sum(a.monto) AS pagado
      FROM public.abonos_cuentas a JOIN public.compras c ON c.id=a.compra_id
      WHERE c.condicion='Credito' AND c.estado='activa' GROUP BY c.suplidor_id
    ),
    sale_lines AS (
      SELECT vd.venta_id, json_agg(json_build_object(
        'id', vd.id, 'productoId', vd.producto_id, 'codigo', vd.codigo, 'nombre', vd.nombre,
        'cant', vd.cantidad::double precision,
        'devuelto', COALESCE(sdr.cant, 0)::double precision,
        'subtotal', vd.total::double precision,
        'precio', vd.precio::double precision, 'precioExacto', vd.precio::text,
        ${saleLineCostExpr}
        'base', vd.base::double precision, 'itbis', vd.itbis::double precision
      ) ORDER BY vd.id) AS items
      FROM public.venta_detalles vd
      LEFT JOIN sale_detail_returned sdr ON sdr.venta_detalle_id=vd.id
      GROUP BY vd.venta_id
    ),
    purchase_lines AS (
      ${purchaseLinesQuery}
    ),
    workshop_lines AS (
      SELECT cuenta_id, json_agg(json_build_object(
        'id', id, 'producto_id', producto_id, 'codigo', codigo, 'nombre', nombre,
        'gravado', gravado, 'nivel_precio', nivel_precio, 'precio', precio::text,
        'costo_unitario', costo_unitario::text,
        'cantidad', cantidad::text, 'cantidad_devuelta', cantidad_devuelta::text,
        'despachado_por', despachado_por, 'retirado_por', retirado_por, 'creado_en', creado_en
      ) ORDER BY id) AS items
      FROM public.cuentas_taller_items GROUP BY cuenta_id
    ),
    held_sale_lines AS (
      SELECT espera_id, json_agg(json_build_object(
        'id', id, 'producto_id', producto_id, 'nivel_precio', nivel_precio, 'cantidad', cantidad::text
      ) ORDER BY id) AS items
      FROM public.ventas_espera_items GROUP BY espera_id
    )${heldPurchaseCte}${customerCreditCte}`;
  const commonFields = `
      'databaseId', s.database_id,
      'revision', s.revision,
      'catalogo', pos_privado.netpos_opciones(),
      'configuracion', (SELECT row_to_json(c) FROM (SELECT id,empresa,rnc,tel,correo,direccion,tasa_itbis::text AS tasa_itbis,redondeo,nivel_precio_predeterminado,formato_impresion,pie_ticket,permitir_stock_negativo,meta_diaria::text AS meta_diaria,version${configPinSelect} FROM public.configuracion ORDER BY id LIMIT 1) c),
      'secuencias_ncf', COALESCE((SELECT json_agg(n ORDER BY n.id) FROM (SELECT id,tipo,prefijo,inicio,fin,actual,vencimiento::text AS vencimiento,activa,version FROM public.secuencias_ncf) n), '[]'::json),
      'formulas', COALESCE((SELECT json_agg(json_build_object(
        'id', id, 'version', version, 'nombre', nombre,
        'factorCosto', factor_costo::double precision, 'recargo1', recargo1::double precision,
        'recargo2', recargo2::double precision, 'recargo3', recargo3::double precision
      ) ORDER BY id) FROM public.formulas_precios WHERE activo), '[]'::json),
      'clientes', COALESCE((SELECT json_agg(json_build_object(
        'id', c.id, 'version', c.version, 'nombre', c.nombre, 'rnc', c.rnc, 'tel', c.tel,
        'correo', c.correo, 'direccion', c.direccion,
        'limiteCredito', CASE WHEN c.limite_credito IS NULL THEN NULL ELSE c.limite_credito::double precision END,
        'esContado', c.es_contado,
        ${customerCreditField}
        'deuda', (c.saldo_apertura + COALESCE(cs.total, 0) - COALESCE(cp.pagado, 0) - COALESCE(crc.devuelto, 0))::double precision
      ) ORDER BY c.id) FROM public.clientes c LEFT JOIN customer_sales cs ON cs.cliente_id=c.id LEFT JOIN customer_paid cp ON cp.cliente_id=c.id LEFT JOIN customer_returned_credit crc ON crc.cliente_id=c.id ${customerCreditJoin} WHERE c.activo), '[]'::json),
      'suplidores', COALESCE((SELECT json_agg(json_build_object(
        'id', sp.id, 'version', sp.version, 'nombre', sp.nombre, 'rnc', sp.rnc, 'tel', sp.tel,
        'correo', sp.correo, 'contacto', sp.contacto, 'diasCredito', sp.dias_credito,
        'formulaId', sp.formula_id,
        'deuda', ${supplierDebtExpr}
      ) ORDER BY sp.id) FROM public.suplidores sp LEFT JOIN supplier_buys sb ON sb.suplidor_id=sp.id LEFT JOIN supplier_paid spp ON spp.suplidor_id=sp.id ${supplierReturnJoin} WHERE sp.activo), '[]'::json),
      'compras', COALESCE((SELECT json_agg(json_build_object(
        'id', c.id, 'version', c.version, 'suplidor_id', c.suplidor_id, 'suplidor_nombre', c.suplidor_nombre,
        'numero', c.numero, 'fecha', c.fecha::text, 'condicion', c.condicion, 'vencimiento', c.vencimiento::text,
        ${purchaseSelect}
        'total', c.total::text, 'pagado', COALESCE(pp.pagado, 0)::double precision,
        ${purchaseReturnFields}
        'estado', c.estado, 'anulada_en', c.anulada_en, 'anulada_por', c.anulada_por, 'motivo_anulacion', c.motivo_anulacion,
        'items', COALESCE(pl.items, '[]'::json)
      ) ORDER BY c.id) FROM public.compras c LEFT JOIN purchase_paid pp ON pp.compra_id=c.id ${purchaseReturnJoins} LEFT JOIN purchase_lines pl ON pl.compra_id=c.id), '[]'::json),
      'abonos_cuentas', COALESCE((SELECT json_agg(json_build_object(
        'id', id, 'tipo', tipo, 'venta_id', venta_id, 'compra_id', compra_id, 'caja_id', caja_id,
        'metodo_pago', metodo_pago, 'monto', monto::text, ${abonoExtraSelect} 'referencia', referencia, 'nota', nota,
        'usuario', usuario, 'creado_en', creado_en
      ) ORDER BY id) FROM public.abonos_cuentas), '[]'::json),
      'turnos_caja', COALESCE((SELECT json_agg(json_build_object(
        'id', id, 'version', version, 'abierto_en', abierto_en, 'cerrado_en', cerrado_en,
        'cajero', cajero, 'fondo', fondo::text, 'esperado', esperado::text, 'contado', contado::text, 'ventas', ventas::text
      ) ORDER BY id) FROM public.turnos_caja), '[]'::json),
      'movimientos_caja', COALESCE((SELECT json_agg(json_build_object(
        'id', id, 'caja_id', caja_id, 'tipo', tipo, 'monto', monto::text, 'concepto', concepto, 'creado_en', creado_en
      ) ORDER BY id) FROM public.movimientos_caja WHERE caja_id IN (SELECT id FROM public.turnos_caja WHERE cerrado_en IS NULL)), '[]'::json),
      'movimientos', COALESCE((SELECT json_agg(json_build_object(
        'id', m.id, 'producto_id', m.producto_id, 'productoId', m.producto_id,
        'cantidad', m.cantidad::double precision, 'existencia_posterior', m.existencia_posterior::double precision,
        'tipo', m.tipo, 'venta_detalle_id', m.venta_detalle_id, 'compra_detalle_id', m.compra_detalle_id,
        'motivo', m.motivo, 'creado_en', m.creado_en
      ) ORDER BY m.id) FROM (SELECT * FROM public.movimientos_inventario ORDER BY id DESC LIMIT 100) m), '[]'::json),
      'cuentas_taller', COALESCE((SELECT json_agg(json_build_object(
        'id', ct.id, 'version', ct.version, 'cliente_id', ct.cliente_id, 'cliente_nombre', ct.cliente_nombre,
        'mecanico', ct.mecanico, 'vehiculo', ct.vehiculo, 'nota', ct.nota, 'estado', ct.estado,
        'venta_id', ct.venta_id, 'abierta_por', ct.abierta_por, 'abierta_en', ct.abierta_en,
        'cerrada_en', ct.cerrada_en, 'items', COALESCE(wl.items, '[]'::json)
      ) ORDER BY ct.id) FROM public.cuentas_taller ct LEFT JOIN workshop_lines wl ON wl.cuenta_id=ct.id), '[]'::json),
      'recordatorios', COALESCE((SELECT json_agg(json_build_object(
        'id', r.id, 'version', r.version, 'titulo', r.titulo, 'nota', r.nota,
        'fecha_limite', r.fecha_limite::text, 'hora_limite', r.hora_limite,
        'prioridad', r.prioridad, 'estado', r.estado,
        'cliente_id', r.cliente_id, 'suplidor_id', r.suplidor_id, 'producto_id', r.producto_id,
        'creado_por', r.creado_por, 'completado_por', r.completado_por, 'completado_en', r.completado_en,
        'creado_en', r.creado_en, 'actualizado_en', r.actualizado_en
      ) ORDER BY r.id) FROM public.recordatorios r WHERE r.activo), '[]'::json),
      'ventas_espera', COALESCE((SELECT json_agg(json_build_object(
        'id', ve.id, 'version', ve.version, 'etiqueta', ve.etiqueta,
        'cliente_id', ve.cliente_id, 'cliente_nombre', ve.cliente_nombre,
        'comprobante', ve.comprobante, 'condicion', ve.condicion, 'metodo_pago', ve.metodo_pago,
        'descuento_modo', ve.descuento_modo, 'descuento_valor', ve.descuento_valor,
        'creado_por', ve.creado_por, 'creado_en', ve.creado_en, 'actualizado_en', ve.actualizado_en,
        'items', COALESCE(hl.items, '[]'::json)
      ) ORDER BY ve.id) FROM public.ventas_espera ve LEFT JOIN held_sale_lines hl ON hl.espera_id=ve.id WHERE ve.activo), '[]'::json),
      'compras_espera', ${heldPurchaseSelect},
      'bitacora', ${auditSelect},
      'billetes_apertura_detalle', ${openingBillsSelect},
      'color_tema_detalle', ${themeColorSelect}`;
  const productosSelect = `COALESCE((SELECT json_agg(${productExpr} ORDER BY p.id) FROM public.productos p LEFT JOIN alt_codes ac ON ac.producto_id=p.id WHERE p.activo), '[]'::json)`;
  const ventasRawSelect = `COALESCE((SELECT json_agg(json_build_object(
      'id', v.id, 'version', v.version, 'caja_id', v.caja_id, 'metodo_pago', v.metodo_pago,
      ${salePayRefSelect}
      'cliente_id', v.cliente_id, 'cliente_nombre', v.cliente_nombre, 'cliente_rnc', v.cliente_rnc,
      'ncf', v.ncf, 'tipo_comprobante', v.tipo_comprobante, 'fecha', v.fecha::text, 'creado_en', v.creado_en,
      'vencimiento', v.vencimiento::text, 'condicion', v.condicion,
      'descuento_porcentaje', v.descuento_porcentaje::text, 'descuento', v.descuento::text,
      'base', v.base::text, 'itbis', v.itbis::text, 'total', v.total::text,
      'pagado', COALESCE(sp.pagado, 0)::double precision,
      'devuelto', COALESCE(sr.devuelto, 0)::double precision,
      'devuelto_credito', COALESCE(sr.devuelto_credito, 0)::double precision,
      'devoluciones', COALESCE(srl.devoluciones, '[]'::json),
      'estado', v.estado, 'anulada_en', v.anulada_en, 'anulada_por', v.anulada_por, 'motivo_anulacion', v.motivo_anulacion,
      'items', COALESCE(sl.items, '[]'::json)
    ) ORDER BY v.id) FROM public.ventas v LEFT JOIN sale_paid sp ON sp.venta_id=v.id LEFT JOIN sale_returns sr ON sr.venta_id=v.id LEFT JOIN sale_return_list srl ON srl.venta_id=v.id LEFT JOIN sale_lines sl ON sl.venta_id=v.id), '[]'::json)`;
  const facturasPresentedSelect = `COALESCE((SELECT json_agg(json_build_object(
      'id', v.id, 'version', v.version, 'cajaId', v.caja_id, 'metodoPago', v.metodo_pago,
      'referenciaPago', ${salePayRefPresented},
      'clienteId', v.cliente_id, 'cliente', v.cliente_nombre, 'clienteRnc', v.cliente_rnc,
      'ncf', v.ncf, 'tipoComprobante', v.tipo_comprobante, 'fecha', ${displayDateSql('v.fecha')}, 'fechaISO', v.fecha::text,
      'creadoEn', ${isoSql('v.creado_en')},
      'vencimiento', v.vencimiento::text, 'condicion', v.condicion,
      'descuentoPorcentaje', v.descuento_porcentaje::double precision, 'descuento', v.descuento::double precision,
      'base', v.base::double precision, 'itbis', v.itbis::double precision, 'total', v.total::double precision,
      'pagado', COALESCE(sp.pagado, 0)::double precision,
      'devuelto', COALESCE(sr.devuelto, 0)::double precision,
      'devueltoCredito', COALESCE(sr.devuelto_credito, 0)::double precision,
      'devoluciones', COALESCE(srl.devoluciones, '[]'::json),
      'estado', v.estado, 'anuladaEn', ${isoSql('v.anulada_en')}, 'anuladaPor', v.anulada_por, 'motivoAnulacion', v.motivo_anulacion,
      'items', COALESCE(sl.items, '[]'::json)
    ) ORDER BY v.id) FROM public.ventas v LEFT JOIN sale_paid sp ON sp.venta_id=v.id LEFT JOIN sale_returns sr ON sr.venta_id=v.id LEFT JOIN sale_return_list srl ON srl.venta_id=v.id LEFT JOIN sale_lines sl ON sl.venta_id=v.id), '[]'::json)`;
  const ventasCajaSelect = `COALESCE((SELECT json_agg(json_build_object(
      'id', id, 'caja_id', caja_id, 'metodo_pago', metodo_pago, 'total', total::text, 'estado', estado, 'anulada_en', anulada_en
    ) ORDER BY id) FROM public.ventas WHERE caja_id IN (SELECT id FROM public.turnos_caja WHERE cerrado_en IS NULL)), '[]'::json)`;
  return { ctes, commonFields, productosSelect, ventasRawSelect, facturasPresentedSelect, ventasCajaSelect };
}

function presentSnapshotMeta(row, databaseLabel, { compact = false, customerCreditPolicy = null, skipSales = false } = {}) {
  return {
    ...(compact ? { compact: 1 } : {}),
    databaseId: row.databaseId,
    revision: number(row.revision),
    databaseLabel,
    state: {
      caja: cashPresentation(normalizeCashRows(row)),
      catalogo: row.catalogo,
      ...presentConfig(
        row.configuracion,
        parseOptionalOpeningBillsFromDetalle(row.billetes_apertura_detalle) ?? [],
        parseThemeColorFromDetalle(row.color_tema_detalle) ?? '',
      ),
      secuenciasNcf: presentNcf(row.secuencias_ncf),
      formulas: row.formulas,
      productos: row.productos ?? [],
      clientes: row.clientes.map(c => presentCustomerRow(c, customerCreditPolicy)),
      suplidores: row.suplidores,
      facturas: skipSales ? [] : (Array.isArray(row.ventas) ? row.ventas.map(v => presentSale(v, v.items)) : []),
      compras: row.compras.map(c => presentPurchase(c, c.items)),
      abonos: row.abonos_cuentas.map(presentAbono),
      movimientos: row.movimientos.map(m => ({ ...m, creado_en: iso(m.creado_en) })),
      cuentasTaller: (row.cuentas_taller || []).map(a => presentWorkshopAccount(a, a.items)),
      recordatorios: (row.recordatorios || []).map(presentReminder),
      ventasEspera: (row.ventas_espera || []).map(h => presentHeldSale(h, h.items)),
      comprasEspera: (row.compras_espera || []).map(h => presentHeldPurchase(h, h.items)),
      bitacora: (row.bitacora || []).map(presentAuditRow),
    },
  };
}

export async function snapshot(client, databaseLabel, { compact = false, customerCreditPolicy = null } = {}) {
  const caps = await readSchemaCapabilities(client);
  const { ctes, commonFields, productosSelect, ventasRawSelect } = buildSnapshotSqlParts(caps, { compact });
  const row = (await client.query(`
    ${ctes}
    SELECT json_build_object(
      ${commonFields},
      'productos', ${productosSelect},
      'ventas', ${ventasRawSelect}
    ) AS payload
    FROM pos_privado.sistema s WHERE s.id = 1
  `)).rows[0]?.payload;
  if (!row) fail('Ejecuta las migraciones de la base antes de iniciar.', 503);
  if (!row.configuracion) fail('La configuración de la base está incompleta.', 503);
  return presentSnapshotMeta(row, databaseLabel, { compact, customerCreditPolicy });
}

// Fast-path HTTP: mantiene productos y facturas como texto JSON crudo desde PostgreSQL
// evitando JSON.parse + JSON.stringify de varios megabytes en el Worker.
export async function snapshotRawJson(client, databaseLabel, { compact = false, role = 'dueno', customerCreditPolicy = null } = {}) {
  const caps = await readSchemaCapabilities(client);
  const redactCosts = !isOwner(role);
  const { ctes, commonFields, productosSelect, facturasPresentedSelect, ventasCajaSelect } = buildSnapshotSqlParts(caps, {
    compact,
    redactCosts,
    rawSales: true,
  });
  const resultRow = (await client.query(`
    ${ctes}
    SELECT
      json_build_object(
        ${commonFields},
        'ventas', ${ventasCajaSelect}
      ) AS meta,
      (${productosSelect})::text AS productos_json,
      (${facturasPresentedSelect})::text AS facturas_json
    FROM pos_privado.sistema s WHERE s.id = 1
  `)).rows[0];
  const row = resultRow?.meta;
  if (!row) fail('Ejecuta las migraciones de la base antes de iniciar.', 503);
  if (!row.configuracion) fail('La configuración de la base está incompleta.', 503);
  const metaEnvelope = presentSnapshotMeta({ ...row, productos: [], ventas: row.ventas }, databaseLabel, {
    compact,
    customerCreditPolicy,
    skipSales: true,
  });
  const finalEnvelope = redactSnapshotForRole(metaEnvelope, role);
  const { productos: _p, facturas: _f, ...restState } = finalEnvelope.state;
  const restStateJson = JSON.stringify(restState);
  const productosJson = typeof resultRow.productos_json === 'string' ? resultRow.productos_json : '[]';
  const facturasJson = typeof resultRow.facturas_json === 'string' ? resultRow.facturas_json : '[]';
  const stateJson = `${restStateJson.slice(0, -1)},"productos":${productosJson},"facturas":${facturasJson}}`;
  const { state: _s, ...topEnvelope } = finalEnvelope;
  const topJson = JSON.stringify(topEnvelope);
  return {
    databaseId: finalEnvelope.databaseId,
    revision: finalEnvelope.revision,
    databaseLabel,
    rawJson: `${topJson.slice(0, -1)},"state":${stateJson}}`,
  };
}

async function fetchCashSlice(client) {
  const withV18 = await hasAccountV18Columns(client);
  const abonoAdjField = withV18 ? `'ajuste_centavos', ajuste_centavos::text,` : `'ajuste_centavos', '0.00',`;
  const row = (await client.query(`
    WITH active_turn AS (SELECT id FROM public.turnos_caja WHERE cerrado_en IS NULL LIMIT 1)
    SELECT json_build_object(
      'turnos_caja', COALESCE((SELECT json_agg(json_build_object(
        'id', id, 'version', version, 'abierto_en', abierto_en, 'cerrado_en', cerrado_en,
        'cajero', cajero, 'fondo', fondo::text, 'esperado', esperado::text, 'contado', contado::text, 'ventas', ventas::text
      ) ORDER BY id) FROM public.turnos_caja), '[]'::json),
      'movimientos_caja', COALESCE((SELECT json_agg(json_build_object(
        'id', id, 'caja_id', caja_id, 'tipo', tipo, 'monto', monto::text, 'concepto', concepto, 'creado_en', creado_en
      ) ORDER BY id) FROM public.movimientos_caja WHERE caja_id IN (SELECT id FROM active_turn)), '[]'::json),
      'abonos_cuentas', COALESCE((SELECT json_agg(json_build_object(
        'id', id, 'tipo', tipo, 'caja_id', caja_id, 'metodo_pago', metodo_pago, 'monto', monto::text, ${abonoAdjField} 'creado_en', creado_en
      ) ORDER BY id) FROM public.abonos_cuentas WHERE caja_id IN (SELECT id FROM active_turn)), '[]'::json),
      'ventas', COALESCE((SELECT json_agg(json_build_object(
        'id', id, 'caja_id', caja_id, 'metodo_pago', metodo_pago, 'total', total::text, 'estado', estado
      ) ORDER BY id) FROM public.ventas WHERE caja_id IN (SELECT id FROM active_turn)), '[]'::json)
    ) AS data
  `)).rows[0].data;
  return cashPresentation(normalizeCashRows(row));
}

async function fetchProductsSlice(client, ids) {
  if (!ids.length) return [];
  return (await client.query(`
    SELECT COALESCE(json_agg(json_build_object(
      'id', p.id, 'version', p.version, 'codigo', p.codigo, 'referencia', p.referencia,
      'codigosAlternativos', COALESCE((SELECT json_agg(pc.codigo ORDER BY pc.id) FROM public.productos_codigos pc WHERE pc.producto_id=p.id), '[]'::json),
      'nombre', p.nombre, 'marca', p.marca, 'categoria', p.categoria, 'ubicacion', p.ubicacion,
      'gravado', p.gravado, 'activo', p.activo,
      'stock', p.stock::double precision, 'stockMinimo', p.stock_minimo::double precision,
      'notificarMinimo', p.notificar_minimo,
      'costo', p.costo::double precision, 'costoExacto', p.costo::text,
      'preciosExactos', json_build_object('p1', p.precio1::text, 'p2', p.precio2::text, 'p3', p.precio3::text),
      'precio1', p.precio1::double precision, 'precio2', p.precio2::double precision, 'precio3', p.precio3::double precision
    ) ORDER BY p.id), '[]'::json) AS rows
    FROM public.productos p WHERE p.id = ANY($1::bigint[]) AND p.activo
  `, [ids])).rows[0].rows;
}

async function fetchCustomersSlice(client, ids, customerCreditPolicy = null) {
  if (!ids.length) return [];
  const withAudit = await hasAuditTable(client);
  const creditSubquery = withAudit
    ? `(SELECT detalle FROM public.bitacora_actividad b WHERE b.entidad='cliente' AND b.entidad_id=c.id AND b.accion='cliente_credito' ORDER BY b.id DESC LIMIT 1)`
    : `NULL`;
  const list = (await client.query(`
    SELECT COALESCE(json_agg(json_build_object(
      'id', c.id, 'version', c.version, 'nombre', c.nombre, 'rnc', c.rnc, 'tel', c.tel,
      'correo', c.correo, 'direccion', c.direccion,
      'limiteCredito', CASE WHEN c.limite_credito IS NULL THEN NULL ELSE c.limite_credito::double precision END,
      'esContado', c.es_contado,
      'creditoDetalle', ${creditSubquery},
      'deuda', (c.saldo_apertura
        + COALESCE((SELECT sum(v.total) FROM public.ventas v WHERE v.cliente_id=c.id AND v.condicion='Credito' AND v.estado='activa'), 0)
        - COALESCE((SELECT sum(a.monto) FROM public.abonos_cuentas a JOIN public.ventas v ON v.id=a.venta_id WHERE v.cliente_id=c.id AND v.condicion='Credito' AND v.estado='activa'), 0)
        - COALESCE((SELECT sum(d.total) FROM public.devoluciones_venta d JOIN public.ventas v ON v.id=d.venta_id WHERE v.cliente_id=c.id AND v.condicion='Credito' AND v.estado='activa' AND d.metodo_reembolso='credito'), 0)
      )::double precision
    ) ORDER BY c.id), '[]'::json) AS rows
    FROM public.clientes c WHERE c.id = ANY($1::bigint[]) AND c.activo
  `, [ids])).rows[0].rows;
  return list.map(c => presentCustomerRow(c, customerCreditPolicy));
}

async function fetchSuppliersSlice(client, ids) {
  if (!ids.length) return [];
  const withPurchaseReturns = await hasPurchaseReturnsTables(client);
  const returnCreditSql = withPurchaseReturns
    ? "- COALESCE((SELECT sum(d.total) FROM public.devoluciones_compra d JOIN public.compras c ON c.id=d.compra_id WHERE c.suplidor_id=s.id AND c.condicion='Credito' AND c.estado='activa' AND d.metodo_reembolso='credito'), 0)"
    : '';
  return (await client.query(`
    SELECT COALESCE(json_agg(json_build_object(
      'id', s.id, 'version', s.version, 'nombre', s.nombre, 'rnc', s.rnc, 'tel', s.tel,
      'correo', s.correo, 'contacto', s.contacto, 'diasCredito', s.dias_credito, 'formulaId', s.formula_id,
      'deuda', (
        COALESCE((SELECT sum(c.total) FROM public.compras c WHERE c.suplidor_id=s.id AND c.condicion='Credito' AND c.estado='activa'), 0)
        - COALESCE((SELECT sum(a.monto) FROM public.abonos_cuentas a JOIN public.compras c ON c.id=a.compra_id WHERE c.suplidor_id=s.id AND c.condicion='Credito' AND c.estado='activa'), 0)
        ${returnCreditSql}
      )::double precision
    ) ORDER BY s.id), '[]'::json) AS rows
    FROM public.suplidores s WHERE s.id = ANY($1::bigint[]) AND s.activo
  `, [ids])).rows[0].rows;
}

async function fetchSalesSlice(client, ids) {
  if (!ids.length) return [];
  const withSalePayRef = await hasSalePaymentReferenceColumn(client);
  const salePayRefSelect = withSalePayRef ? `'referencia_pago', v.referencia_pago,` : `'referencia_pago', '',`;
  const list = (await client.query(`
    SELECT COALESCE(json_agg(json_build_object(
      'id', v.id, 'version', v.version, 'caja_id', v.caja_id, 'metodo_pago', v.metodo_pago,
      ${salePayRefSelect}
      'cliente_id', v.cliente_id, 'cliente_nombre', v.cliente_nombre, 'cliente_rnc', v.cliente_rnc,
      'ncf', v.ncf, 'tipo_comprobante', v.tipo_comprobante, 'fecha', v.fecha::text, 'creado_en', v.creado_en,
      'vencimiento', v.vencimiento::text, 'condicion', v.condicion,
      'descuento_porcentaje', v.descuento_porcentaje::text, 'descuento', v.descuento::text,
      'base', v.base::text, 'itbis', v.itbis::text, 'total', v.total::text,
      'pagado', COALESCE((SELECT sum(a.monto) FROM public.abonos_cuentas a WHERE a.venta_id=v.id), 0)::double precision,
      'devuelto', COALESCE((SELECT sum(dv.total) FROM public.devoluciones_venta dv WHERE dv.venta_id=v.id), 0)::double precision,
      'devuelto_credito', COALESCE((SELECT sum(dv.total) FROM public.devoluciones_venta dv WHERE dv.venta_id=v.id AND dv.metodo_reembolso='credito'), 0)::double precision,
      'devoluciones', COALESCE((SELECT json_agg(json_build_object(
        'id', dv.id, 'cajaId', dv.caja_id, 'metodoReembolso', dv.metodo_reembolso,
        'motivo', dv.motivo, 'total', dv.total::double precision, 'usuario', dv.usuario,
        'creadoEn', dv.creado_en,
        'items', COALESCE((SELECT json_agg(json_build_object(
          'id', di.id, 'ventaDetalleId', di.venta_detalle_id, 'productoId', di.producto_id,
          'codigo', di.codigo, 'nombre', di.nombre, 'cant', di.cantidad::double precision,
          'precio', di.precio::double precision, 'precioExacto', di.precio::text,
          'subtotal', di.total::double precision
        ) ORDER BY di.id) FROM public.devoluciones_venta_items di WHERE di.devolucion_id=dv.id), '[]'::json)
      ) ORDER BY dv.id) FROM public.devoluciones_venta dv WHERE dv.venta_id=v.id), '[]'::json),
      'estado', v.estado, 'anulada_en', v.anulada_en, 'anulada_por', v.anulada_por, 'motivo_anulacion', v.motivo_anulacion,
      'items', COALESCE((SELECT json_agg(json_build_object(
        'id', d.id, 'productoId', d.producto_id, 'codigo', d.codigo, 'nombre', d.nombre,
        'cant', d.cantidad::double precision,
        'devuelto', COALESCE((SELECT sum(di.cantidad) FROM public.devoluciones_venta_items di WHERE di.venta_detalle_id=d.id), 0)::double precision,
        'subtotal', d.total::double precision,
        'precio', d.precio::double precision, 'precioExacto', d.precio::text,
        'costoUnitario', CASE WHEN d.costo_unitario IS NULL THEN NULL ELSE d.costo_unitario::double precision END,
        'costoUnitarioExacto', d.costo_unitario::text,
        'base', d.base::double precision, 'itbis', d.itbis::double precision
      ) ORDER BY d.id) FROM public.venta_detalles d WHERE d.venta_id=v.id), '[]'::json)
    ) ORDER BY v.id), '[]'::json) AS rows
    FROM public.ventas v WHERE v.id = ANY($1::bigint[])
  `, [ids])).rows[0].rows;
  return list.map(v => presentSale(v, v.items));
}

async function fetchPurchasesSlice(client, ids) {
  if (!ids.length) return [];
  const withAdj = await hasPurchaseAdjustmentColumns(client);
  const withPurchaseReturns = await hasPurchaseReturnsTables(client);
  const purchaseSelect = withAdj
    ? `'subtotal', c.subtotal::text, 'ajuste', c.ajuste::text, 'nota_ajuste', c.nota_ajuste,`
    : `'subtotal', c.total::text, 'ajuste', '0.00', 'nota_ajuste', '',`;
  const returnFields = withPurchaseReturns
    ? `'devuelto', COALESCE((SELECT sum(dc.total) FROM public.devoluciones_compra dc WHERE dc.compra_id=c.id), 0)::double precision,
       'devuelto_credito', COALESCE((SELECT sum(dc.total) FROM public.devoluciones_compra dc WHERE dc.compra_id=c.id AND dc.metodo_reembolso='credito'), 0)::double precision,
       'devoluciones', COALESCE((SELECT json_agg(json_build_object(
         'id', dc.id, 'cajaId', dc.caja_id, 'metodoReembolso', dc.metodo_reembolso,
         'motivo', dc.motivo, 'total', dc.total::double precision, 'usuario', dc.usuario,
         'creadoEn', dc.creado_en,
         'items', COALESCE((SELECT json_agg(json_build_object(
           'id', di.id, 'compraDetalleId', di.compra_detalle_id, 'productoId', di.producto_id,
           'codigo', di.codigo, 'nombre', di.nombre, 'cant', di.cantidad::double precision,
           'costo', di.costo::double precision, 'costoExacto', di.costo::text,
           'subtotal', di.total::double precision
         ) ORDER BY di.id) FROM public.devoluciones_compra_items di WHERE di.devolucion_id=dc.id), '[]'::json)
       ) ORDER BY dc.id) FROM public.devoluciones_compra dc WHERE dc.compra_id=c.id), '[]'::json),`
    : `'devuelto', 0, 'devuelto_credito', 0, 'devoluciones', '[]'::json,`;
  const detailReturnedField = withPurchaseReturns
    ? `'devuelto', COALESCE((SELECT sum(di.cantidad) FROM public.devoluciones_compra_items di WHERE di.compra_detalle_id=d.id), 0)::double precision,`
    : `'devuelto', 0,`;
  const list = (await client.query(`
    SELECT COALESCE(json_agg(json_build_object(
      'id', c.id, 'version', c.version, 'suplidor_id', c.suplidor_id, 'suplidor_nombre', c.suplidor_nombre,
      'numero', c.numero, 'fecha', c.fecha::text, 'condicion', c.condicion, 'vencimiento', c.vencimiento::text,
      ${purchaseSelect}
      'total', c.total::text,
      'pagado', COALESCE((SELECT sum(a.monto) FROM public.abonos_cuentas a WHERE a.compra_id=c.id), 0)::double precision,
      ${returnFields}
      'estado', c.estado, 'anulada_en', c.anulada_en, 'anulada_por', c.anulada_por, 'motivo_anulacion', c.motivo_anulacion,
      'items', COALESCE((SELECT json_agg(json_build_object(
        'id', d.id, 'productoId', d.producto_id, 'codigo', d.codigo, 'nombre', d.nombre,
        'cant', d.cantidad::double precision,
        ${detailReturnedField}
        'subtotal', d.total::double precision,
        'costo', d.costo::double precision, 'costoExacto', d.costo::text,
        'preciosExactos', json_build_object('p1', d.precio1::text, 'p2', d.precio2::text, 'p3', d.precio3::text),
        'p1', d.precio1::double precision, 'p2', d.precio2::double precision, 'p3', d.precio3::double precision
      ) ORDER BY d.id) FROM public.compra_detalles d WHERE d.compra_id=c.id), '[]'::json)
    ) ORDER BY c.id), '[]'::json) AS rows
    FROM public.compras c WHERE c.id = ANY($1::bigint[])
  `, [ids])).rows[0].rows;
  return list.map(c => presentPurchase(c, c.items));
}

async function fetchMovementsSince(client, afterId) {
  const list = (await client.query(`
    SELECT COALESCE(json_agg(json_build_object(
      'id', m.id, 'producto_id', m.producto_id, 'productoId', m.producto_id,
      'cantidad', m.cantidad::double precision, 'existencia_posterior', m.existencia_posterior::double precision,
      'tipo', m.tipo, 'venta_detalle_id', m.venta_detalle_id, 'compra_detalle_id', m.compra_detalle_id,
      'motivo', m.motivo, 'creado_en', m.creado_en
    ) ORDER BY m.id), '[]'::json) AS rows
    FROM public.movimientos_inventario m WHERE m.id > $1
  `, [afterId])).rows[0].rows;
  return list.map(m => ({ ...m, creado_en: iso(m.creado_en) }));
}

async function fetchWorkshopSlice(client, ids) {
  if (!ids.length) return [];
  const list = (await client.query(`
    SELECT COALESCE(json_agg(json_build_object(
      'id', ct.id, 'version', ct.version, 'cliente_id', ct.cliente_id, 'cliente_nombre', ct.cliente_nombre,
      'mecanico', ct.mecanico, 'vehiculo', ct.vehiculo, 'nota', ct.nota, 'estado', ct.estado,
      'venta_id', ct.venta_id, 'abierta_por', ct.abierta_por, 'abierta_en', ct.abierta_en, 'cerrada_en', ct.cerrada_en,
      'items', COALESCE((SELECT json_agg(json_build_object(
        'id', i.id, 'producto_id', i.producto_id, 'codigo', i.codigo, 'nombre', i.nombre,
        'gravado', i.gravado, 'nivel_precio', i.nivel_precio, 'precio', i.precio::text,
        'costo_unitario', i.costo_unitario::text,
        'cantidad', i.cantidad::text, 'cantidad_devuelta', i.cantidad_devuelta::text,
        'despachado_por', i.despachado_por, 'retirado_por', i.retirado_por, 'creado_en', i.creado_en
      ) ORDER BY i.id) FROM public.cuentas_taller_items i WHERE i.cuenta_id=ct.id), '[]'::json)
    ) ORDER BY ct.id), '[]'::json) AS rows
    FROM public.cuentas_taller ct WHERE ct.id = ANY($1::bigint[])
  `, [ids])).rows[0].rows;
  return list.map(a => presentWorkshopAccount(a, a.items));
}

async function fetchHeldSalesSlice(client, ids) {
  if (!ids.length) return [];
  const list = (await client.query(`
    SELECT COALESCE(json_agg(json_build_object(
      'id', ve.id, 'version', ve.version, 'etiqueta', ve.etiqueta,
      'cliente_id', ve.cliente_id, 'cliente_nombre', ve.cliente_nombre,
      'comprobante', ve.comprobante, 'condicion', ve.condicion, 'metodo_pago', ve.metodo_pago,
      'descuento_modo', ve.descuento_modo, 'descuento_valor', ve.descuento_valor,
      'creado_por', ve.creado_por, 'creado_en', ve.creado_en, 'actualizado_en', ve.actualizado_en,
      'items', COALESCE((SELECT json_agg(json_build_object(
        'id', i.id, 'producto_id', i.producto_id, 'nivel_precio', i.nivel_precio, 'cantidad', i.cantidad::text
      ) ORDER BY i.id) FROM public.ventas_espera_items i WHERE i.espera_id=ve.id), '[]'::json)
    ) ORDER BY ve.id), '[]'::json) AS rows
    FROM public.ventas_espera ve WHERE ve.id = ANY($1::bigint[]) AND ve.activo
  `, [ids])).rows[0].rows;
  return list.map(h => presentHeldSale(h, h.items));
}

async function fetchHeldPurchasesSlice(client, ids) {
  if (!ids.length) return [];
  const withAudit = await hasAuditTable(client);
  const advanceExpr = withAudit
    ? `(SELECT b.detalle FROM public.bitacora_actividad b WHERE b.entidad='compra_espera' AND b.entidad_id=ce.id AND b.accion='compra_espera_adelanto' ORDER BY b.id DESC LIMIT 1)`
    : 'NULL';
  const list = (await client.query(`
    SELECT COALESCE(json_agg(json_build_object(
      'id', ce.id, 'version', ce.version, 'etiqueta', ce.etiqueta,
      'suplidor_id', ce.suplidor_id, 'suplidor_nombre', ce.suplidor_nombre,
      'numero_factura', ce.numero_factura, 'fecha_factura', ce.fecha_factura::text,
      'condicion', ce.condicion, 'vencimiento', ce.vencimiento::text,
      'total_papel', ce.total_papel, 'ajuste', ce.ajuste, 'nota_ajuste', ce.nota_ajuste,
      'creado_por', ce.creado_por, 'creado_en', ce.creado_en, 'actualizado_en', ce.actualizado_en,
      'adelanto_detalle', ${advanceExpr},
      'items', COALESCE((SELECT json_agg(json_build_object(
        'id', i.id, 'producto_id', i.producto_id, 'codigo', i.codigo, 'referencia', i.referencia,
        'nombre', i.nombre, 'categoria', i.categoria, 'cantidad', i.cantidad::text,
        'precio_lista', i.precio_lista, 'precio_lista_auto', i.precio_lista_auto,
        'costo', i.costo, 'costo_manual', i.costo_manual,
        'precio1', i.precio1, 'precio2', i.precio2, 'precio3', i.precio3
      ) ORDER BY i.id) FROM public.compras_espera_items i WHERE i.espera_id=ce.id), '[]'::json)
    ) ORDER BY ce.id), '[]'::json) AS rows
    FROM public.compras_espera ce WHERE ce.id = ANY($1::bigint[]) AND ce.activo
  `, [ids])).rows[0].rows;
  return list.map(h => presentHeldPurchase(h, h.items));
}

async function buildDelta(client, method, path, body, result, databaseLabel, baseRevision, priorMovementId = null, auditRow = null, customerCreditPolicy = null) {
  const version = await snapshotVersion(client, databaseLabel);
  const changes = {};
  if (method === 'POST' && path === '/api/ventas') {
    const productIds = [...new Set(body.items.map(i => Number(i.productoId)))];
    changes.caja = await fetchCashSlice(client);
    changes.productosUpsert = await fetchProductsSlice(client, productIds);
    changes.clientesUpsert = await fetchCustomersSlice(client, [Number(body.clienteId)], customerCreditPolicy);
    changes.facturasUpsert = await fetchSalesSlice(client, [result.id]);
    changes.secuenciasNcf = presentNcf((await client.query('SELECT id,tipo,prefijo,inicio,fin,actual,vencimiento::text AS vencimiento,activa,version FROM public.secuencias_ncf ORDER BY id')).rows);
    if (result.closedHoldId) changes.ventasEsperaDelete = [result.closedHoldId];
    if (result.initialPaymentId) {
      const abonoRows = (await client.query('SELECT id,tipo,venta_id,compra_id,caja_id,metodo_pago,monto::text AS monto,referencia,nota,usuario,creado_en FROM public.abonos_cuentas WHERE id=$1', [result.initialPaymentId])).rows;
      changes.abonosUpsert = abonoRows.map(presentAbono);
    }
    if (priorMovementId !== null) changes.movimientosUpsert = await fetchMovementsSince(client, priorMovementId);
  } else if (method === 'POST' && /^\/api\/ventas\/\d+\/anular$/.test(path)) {
    const [saleRow] = await fetchSalesSlice(client, [result.id]);
    const productIds = [...new Set((saleRow?.items ?? []).map(i => Number(i.productoId)))];
    changes.caja = await fetchCashSlice(client);
    changes.productosUpsert = await fetchProductsSlice(client, productIds);
    if (saleRow) {
      changes.clientesUpsert = await fetchCustomersSlice(client, [saleRow.clienteId], customerCreditPolicy);
      changes.facturasUpsert = [saleRow];
    }
    if (priorMovementId !== null) changes.movimientosUpsert = await fetchMovementsSince(client, priorMovementId);
  } else if (method === 'POST' && /^\/api\/ventas\/\d+\/devolver$/.test(path)) {
    const [saleRow] = await fetchSalesSlice(client, [result.ventaId]);
    const productIds = [...new Set((saleRow?.items ?? []).map(i => Number(i.productoId)))];
    if (body.metodoReembolso === 'efectivo') changes.caja = await fetchCashSlice(client);
    changes.productosUpsert = await fetchProductsSlice(client, productIds);
    if (saleRow) {
      changes.clientesUpsert = await fetchCustomersSlice(client, [saleRow.clienteId], customerCreditPolicy);
      changes.facturasUpsert = [saleRow];
    }
    if (priorMovementId !== null) changes.movimientosUpsert = await fetchMovementsSince(client, priorMovementId);
  } else if (method === 'POST' && ['/api/caja/abrir', '/api/caja/cerrar', '/api/caja/movimiento'].includes(path)) {
    changes.caja = await fetchCashSlice(client);
  } else if (method === 'POST' && path === '/api/cuentas/cobros') {
    const withV18 = await hasAccountV18Columns(client);
    const saleIds = Array.isArray(body.documentos)
      ? [...new Set(body.documentos.map(d => Number(d.ventaId)))]
      : [Number(body.ventaId)];
    const saleRows = await fetchSalesSlice(client, saleIds);
    if (body.metodoPago === 'efectivo') changes.caja = await fetchCashSlice(client);
    if (saleRows.length) {
      changes.facturasUpsert = saleRows;
      const customerIds = [...new Set(saleRows.map(r => Number(r.clienteId)))];
      changes.clientesUpsert = await fetchCustomersSlice(client, customerIds, customerCreditPolicy);
    }
    const abonoIds = Array.isArray(result.ids) && result.ids.length ? result.ids : [result.id];
    const abonoSelectCols = withV18
      ? 'id,tipo,venta_id,compra_id,caja_id,metodo_pago,monto::text AS monto,ajuste_centavos::text AS ajuste_centavos,lote_id,referencia,nota,usuario,creado_en'
      : 'id,tipo,venta_id,compra_id,caja_id,metodo_pago,monto::text AS monto,referencia,nota,usuario,creado_en';
    const abonoRows = (await client.query(`SELECT ${abonoSelectCols} FROM public.abonos_cuentas WHERE id=ANY($1::bigint[]) ORDER BY id`, [abonoIds])).rows;
    changes.abonosUpsert = abonoRows.map(presentAbono);
  } else if (method === 'POST' && path === '/api/cuentas/pagos') {
    const withV18 = await hasAccountV18Columns(client);
    const purchaseIds = Array.isArray(body.documentos)
      ? [...new Set(body.documentos.map(d => Number(d.compraId)))]
      : [Number(body.compraId)];
    const buyRows = await fetchPurchasesSlice(client, purchaseIds);
    if (body.metodoPago === 'efectivo') changes.caja = await fetchCashSlice(client);
    if (buyRows.length) {
      changes.comprasUpsert = buyRows;
      const supplierIds = [...new Set(buyRows.map(r => Number(r.suplidorId)))];
      changes.suplidoresUpsert = await fetchSuppliersSlice(client, supplierIds);
    }
    const abonoIds = Array.isArray(result.ids) && result.ids.length ? result.ids : [result.id];
    const abonoSelectCols = withV18
      ? 'id,tipo,venta_id,compra_id,caja_id,metodo_pago,monto::text AS monto,ajuste_centavos::text AS ajuste_centavos,lote_id,referencia,nota,usuario,creado_en'
      : 'id,tipo,venta_id,compra_id,caja_id,metodo_pago,monto::text AS monto,referencia,nota,usuario,creado_en';
    const abonoRows = (await client.query(`SELECT ${abonoSelectCols} FROM public.abonos_cuentas WHERE id=ANY($1::bigint[]) ORDER BY id`, [abonoIds])).rows;
    changes.abonosUpsert = abonoRows.map(presentAbono);
  } else if (method === 'POST' && /^\/api\/compras\/\d+\/devolver$/.test(path)) {
    const [buyRow] = await fetchPurchasesSlice(client, [result.compraId]);
    const productIds = [...new Set((buyRow?.items ?? []).map(i => Number(i.productoId)))];
    if (body.metodoReembolso === 'efectivo') changes.caja = await fetchCashSlice(client);
    changes.productosUpsert = await fetchProductsSlice(client, productIds);
    if (buyRow) {
      changes.suplidoresUpsert = await fetchSuppliersSlice(client, [buyRow.suplidorId]);
      changes.comprasUpsert = [buyRow];
    }
    if (priorMovementId !== null) changes.movimientosUpsert = await fetchMovementsSince(client, priorMovementId);
  } else if (method === 'POST' && path === '/api/compras') {
    const [buyRow] = await fetchPurchasesSlice(client, [result.id]);
    const productIds = [...new Set((buyRow?.items ?? []).map(i => Number(i.productoId)))];
    if (buyRow) changes.comprasUpsert = [buyRow];
    changes.suplidoresUpsert = await fetchSuppliersSlice(client, [Number(body.suplidorId)]);
    changes.productosUpsert = await fetchProductsSlice(client, productIds);
    changes.catalogo = (await client.query('SELECT pos_privado.netpos_opciones() AS opciones')).rows[0].opciones;
    if (result.closedHoldPurchaseId) changes.comprasEsperaDelete = [result.closedHoldPurchaseId];
    if (priorMovementId !== null) changes.movimientosUpsert = await fetchMovementsSince(client, priorMovementId);
  } else if (method === 'POST' && /^\/api\/compras\/\d+\/anular$/.test(path)) {
    const [buyRow] = await fetchPurchasesSlice(client, [result.id]);
    const productIds = [...new Set((buyRow?.items ?? []).map(i => Number(i.productoId)))];
    if (buyRow) {
      changes.comprasUpsert = [buyRow];
      changes.suplidoresUpsert = await fetchSuppliersSlice(client, [buyRow.suplidorId]);
    }
    changes.productosUpsert = await fetchProductsSlice(client, productIds);
    if (priorMovementId !== null) changes.movimientosUpsert = await fetchMovementsSince(client, priorMovementId);
  } else if (/^\/api\/productos(?:\/\d+(?:\/restaurar)?)?$/.test(path)) {
    if (method === 'DELETE') changes.productosDelete = [result.id];
    else changes.productosUpsert = await fetchProductsSlice(client, [result.id]);
    changes.catalogo = (await client.query('SELECT pos_privado.netpos_opciones() AS opciones')).rows[0].opciones;
    if (priorMovementId !== null && method !== 'DELETE') changes.movimientosUpsert = await fetchMovementsSince(client, priorMovementId);
  } else if (/^\/api\/clientes(?:\/\d+(?:\/restaurar)?)?$/.test(path)) {
    if (method === 'DELETE') changes.clientesDelete = [result.id];
    else changes.clientesUpsert = await fetchCustomersSlice(client, [result.id], customerCreditPolicy);
  } else if (/^\/api\/suplidores(?:\/\d+(?:\/restaurar)?)?$/.test(path)) {
    if (method === 'DELETE') changes.suplidoresDelete = [result.id];
    else changes.suplidoresUpsert = await fetchSuppliersSlice(client, [result.id]);
  } else if (/^\/api\/formulas(?:\/\d+(?:\/restaurar)?)?$/.test(path)) {
    if (method === 'DELETE') changes.formulasDelete = [result.id];
    else {
      changes.formulasUpsert = (await client.query(`SELECT id,version,nombre,factor_costo::double precision AS "factorCosto",
        recargo1::double precision AS recargo1,recargo2::double precision AS recargo2,recargo3::double precision AS recargo3
        FROM public.formulas_precios WHERE id=$1 AND activo`, [result.id])).rows.map(f => ({ ...f, id: number(f.id), version: number(f.version) }));
    }
  } else if (/^\/api\/recordatorios(?:\/\d+)?$/.test(path)) {
    if (method === 'DELETE') changes.recordatoriosDelete = [result.id];
    else {
      const remRows = (await client.query(`SELECT id,version,titulo,nota,fecha_limite::text AS fecha_limite,hora_limite,
        prioridad,estado,cliente_id,suplidor_id,producto_id,creado_por,completado_por,completado_en,creado_en,actualizado_en
        FROM public.recordatorios WHERE id=$1 AND activo`, [result.id])).rows;
      changes.recordatoriosUpsert = remRows.map(presentReminder);
    }
  } else if (/^\/api\/espera(?:\/\d+)?$/.test(path)) {
    if (method === 'DELETE') changes.ventasEsperaDelete = [result.id];
    else changes.ventasEsperaUpsert = await fetchHeldSalesSlice(client, [result.id]);
  } else if (/^\/api\/compras-espera(?:\/\d+)?$/.test(path)) {
    if (method === 'DELETE') {
      changes.comprasEsperaDelete = [result.id];
      if (Array.isArray(result.revertedProductIds) && result.revertedProductIds.length) {
        changes.productosUpsert = await fetchProductsSlice(client, result.revertedProductIds);
      }
      if (priorMovementId !== null) changes.movimientosUpsert = await fetchMovementsSince(client, priorMovementId);
    } else changes.comprasEsperaUpsert = await fetchHeldPurchasesSlice(client, [result.id]);
  } else if (method === 'PUT' && path === '/api/configuracion') {
    const withPin = await hasPinColumn(client);
    const withAudit = await hasAuditTable(client);
    const cfg = (await client.query(`SELECT id,empresa,rnc,tel,correo,direccion,tasa_itbis::text AS tasa_itbis,redondeo,nivel_precio_predeterminado,formato_impresion,pie_ticket,permitir_stock_negativo,meta_diaria::text AS meta_diaria,version${withPin ? ',pin_edicion_hash' : ''} FROM public.configuracion ORDER BY id LIMIT 1`)).rows[0];
    let optionalBills = [];
    if (Array.isArray(result?.billetesAperturaOpcionales)) {
      optionalBills = result.billetesAperturaOpcionales;
    } else if (withAudit) {
      const optRow = (await client.query(`SELECT detalle FROM public.bitacora_actividad WHERE accion='config_billetes_apertura' ORDER BY id DESC LIMIT 1`)).rows[0];
      optionalBills = parseOptionalOpeningBillsFromDetalle(optRow?.detalle) ?? [];
    }
    let themeColor = '';
    if (typeof result?.colorTema === 'string') {
      themeColor = result.colorTema;
    } else if (withAudit) {
      const colorRow = (await client.query(`SELECT detalle FROM public.bitacora_actividad WHERE accion='config_color_tema' ORDER BY id DESC LIMIT 1`)).rows[0];
      themeColor = parseThemeColorFromDetalle(colorRow?.detalle) ?? '';
    }
    Object.assign(changes, presentConfig(cfg, optionalBills, themeColor));
  } else if (method === 'PUT' && path === '/api/ncf') {
    changes.secuenciasNcf = presentNcf((await client.query('SELECT id,tipo,prefijo,inicio,fin,actual,vencimiento::text AS vencimiento,activa,version FROM public.secuencias_ncf ORDER BY id')).rows);
  } else if (method === 'POST' && (path === '/api/taller' || /^\/api\/taller\/\d+\/(despachar|devolver|cancelar|facturar)$/.test(path))) {
    const [accountRow] = await fetchWorkshopSlice(client, [result.id]);
    if (accountRow) changes.cuentasTallerUpsert = [accountRow];
    if (path.endsWith('/facturar')) {
      changes.caja = await fetchCashSlice(client);
      if (result.ventaId) {
        const [saleRow] = await fetchSalesSlice(client, [result.ventaId]);
        if (saleRow) {
          changes.facturasUpsert = [saleRow];
          changes.clientesUpsert = await fetchCustomersSlice(client, [saleRow.clienteId], customerCreditPolicy);
        }
      }
      changes.secuenciasNcf = presentNcf((await client.query('SELECT id,tipo,prefijo,inicio,fin,actual,vencimiento::text AS vencimiento,activa,version FROM public.secuencias_ncf ORDER BY id')).rows);
    } else {
      const productIds = [...new Set((accountRow?.items ?? []).map(i => Number(i.productoId)))];
      if (productIds.length) changes.productosUpsert = await fetchProductsSlice(client, productIds);
      if (priorMovementId !== null) changes.movimientosUpsert = await fetchMovementsSince(client, priorMovementId);
    }
  } else {
    return null;
  }
  if (auditRow) changes.bitacoraUpsert = [auditRow];
  return { ...version, delta: true, baseRevision, changes };
}
async function rollbackFailure(client) {
  try { await client.query('ROLLBACK'); }
  catch (error) { return error; }
}
export async function readSnapshot(pool, databaseLabel, backup = false, matchesVersion, options = {}) {
  const client = await pool.connect();
  let discardReason;
  try {
    if (!backup && matchesVersion) {
      let version;
      try { version = await snapshotVersion(client, databaseLabel); }
      catch (error) { discardReason = error; throw error; }
      if (matchesVersion(version)) return { notModified: version };
    }
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query('SELECT pg_advisory_xact_lock_shared($1)', [maintenanceLock]);
      const result = backup
        ? await exportBackup(client)
        : options.rawJson
          ? await snapshotRawJson(client, databaseLabel, options)
          : await snapshot(client, databaseLabel, options);
      await client.query('COMMIT'); return result;
    } catch (error) { discardReason = await rollbackFailure(client); throw error; }
  } finally { client.release(discardReason); }
}
async function movement(client, productId, quantity, stock, type, detailId = null, reason = '', occurredAt = null) {
  if (!quantity) return null;
  const row = (await client.query(`INSERT INTO movimientos_inventario(producto_id,cantidad,existencia_posterior,tipo,venta_detalle_id,compra_detalle_id,motivo,creado_en)
    VALUES($1,$2,$3,$4,$5,$6,$7,COALESCE($8::timestamptz,clock_timestamp())) RETURNING id`, [productId, quantityText(quantity), quantityText(stock), type, type === 'venta' ? detailId : null, type === 'compra' ? detailId : null, reason, occurredAt])).rows[0];
  return row ? number(row.id) : null;
}
function parseAltCodes(raw, mainCode) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 20) fail('Los códigos alternativos deben ser una lista de hasta 20 códigos.');
  const seen = new Set();
  const list = [];
  const mainLower = mainCode.toLowerCase();
  for (const item of raw) {
    const code = productCode(item);
    const key = code.toLowerCase();
    if (key === mainLower) fail('Un código alternativo no puede ser igual al código principal.');
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(code);
  }
  return list;
}
async function productOperation(client, method, productId, body, occurredAt, actor = null, context = null) {
  let code, stock, amounts, altCodes, oldAlts = [];
  let effectivePin = body.pinAutorizacion;
  let usedInlineStockPin = false;
  const hasDeltaStock = Object.hasOwn(body, 'deltaStock') && body.deltaStock !== undefined && body.deltaStock !== null && body.deltaStock !== '';
  if (hasDeltaStock && (method !== 'PUT' || !productId)) {
    fail('El ajuste relativo de existencia solo aplica a artículos existentes.');
  }
  const isPurchaseAdvance = body.adelantoCompra === true;
  if (body.adelantoCompra !== undefined && typeof body.adelantoCompra !== 'boolean') {
    fail('El indicador de adelanto de compra no es válido.');
  }
  let deltaStockUnits = 0n;
  if (method !== 'DELETE') {
    code = productCode(body.codigo);
    altCodes = parseAltCodes(body.codigosAlternativos, code);
    if (hasDeltaStock) {
      deltaStockUnits = signedQuantityUnits(body.deltaStock, 'el cambio de existencia');
    } else {
      let rawStock = body.stock;
      if (method === 'PUT' && productId && !effectivePin) {
        const storedHash = await readConfiguredPinHash(client);
        const inline = extractInlineStockPin(rawStock, storedHash);
        if (inline) {
          rawStock = inline.stock;
          effectivePin = inline.pin;
          usedInlineStockPin = true;
        }
      }
      stock = quantityUnits(rawStock, 'las existencias');
    }
    amounts = prices(body);
    const oldCode = productId ? (await client.query('SELECT codigo FROM productos WHERE id=$1', [productId])).rows[0]?.codigo : null;
    oldAlts = productId ? (await client.query('SELECT codigo FROM productos_codigos WHERE producto_id=$1', [productId])).rows.map(r => r.codigo) : [];
    const locks = [...new Set([code, oldCode, ...(altCodes ?? []), ...oldAlts].filter(Boolean).map(c => c.toLowerCase()))].sort();
    for (const lockCode of locks) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['producto:' + lockCode]);
    }
  }
  let previous;
  if (productId) {
    previous = (await client.query('SELECT * FROM productos WHERE id=$1 FOR UPDATE', [productId])).rows[0];
    if (!previous || !previous.activo) fail('El producto cambió. Actualiza los datos antes de editar.', 409);
    if (!(hasDeltaStock && isPurchaseAdvance) && number(previous.version) !== id(body.version, 'la versión')) {
      fail('El producto cambió. Actualiza los datos antes de editar.', 409);
    }
    if (hasDeltaStock) {
      const prevStockUnits = quantityUnits(previous.stock, 'las existencias');
      const nextStockUnits = prevStockUnits + deltaStockUnits;
      if (nextStockUnits < 0n) {
        fail(`No se puede descontar ${decimalUnits(-deltaStockUnits, 2)} uds. porque ya se vendieron unidades de «${previous.codigo}» (existencia actual: ${quantityText(prevStockUnits)}).`, 409);
      }
      stock = quantityUnits(quantityText(nextStockUnits), 'las existencias');
    }
  }
  if (method === 'DELETE') {
    const pinCheck = await requireEditPinIfActive(client, body.pinAutorizacion, actor, {
      modulo: 'inventario',
      entidad: 'producto',
      entidadId: productId,
      resumen: `Intento fallido de eliminar ${previous.codigo} · ${previous.nombre}`,
      detalle: 'PIN de autorización incorrecto al intentar enviar el artículo a Papelera.',
    });
    const openWorkshop = (await client.query(
      `SELECT 1 FROM cuentas_taller_items i
       JOIN cuentas_taller c ON c.id = i.cuenta_id
       WHERE i.producto_id = $1 AND c.estado = 'abierta' AND i.cantidad > i.cantidad_devuelta
       LIMIT 1`,
      [productId],
    )).rowCount;
    if (openWorkshop) fail('Este artículo tiene piezas despachadas en una cuenta de taller abierta.', 409);
    await client.query('DELETE FROM productos_codigos WHERE producto_id=$1', [productId]);
    const deleted = (await client.query('UPDATE productos SET activo=false,version=version+1,actualizado_en=now() WHERE id=$1 RETURNING version', [productId])).rows[0];
    if (context) {
      context.auditMeta = { code: previous.codigo, name: previous.nombre, pinVerified: pinCheck.verified };
    }
    return { id: productId, version: number(deleted.version) };
  }
  const clashWithAlt = (await client.query(
    'SELECT 1 FROM productos_codigos WHERE lower(codigo)=lower($1) AND ($2::bigint IS NULL OR producto_id<>$2) LIMIT 1',
    [code, productId],
  )).rowCount;
  if (clashWithAlt) fail('Ese código ya está asignado como código alternativo de otro artículo.', 409);
  if (altCodes?.length) {
    const lowers = altCodes.map(c => c.toLowerCase());
    const clashProduct = (await client.query(
      'SELECT 1 FROM productos WHERE lower(codigo)=ANY($1::text[]) AND ($2::bigint IS NULL OR id<>$2) LIMIT 1',
      [lowers, productId],
    )).rowCount;
    if (clashProduct) fail('Uno de los códigos alternativos ya pertenece al código principal de otro artículo.', 409);
    const clashOtherAlt = (await client.query(
      'SELECT 1 FROM productos_codigos WHERE lower(codigo)=ANY($1::text[]) AND ($2::bigint IS NULL OR producto_id<>$2) LIMIT 1',
      [lowers, productId],
    )).rowCount;
    if (clashOtherAlt) fail('Uno de los códigos alternativos ya pertenece a otro artículo.', 409);
  }
  const attribute = (key, column, fallback) => body[key] === undefined ? previous?.[column] ?? fallback : body[key];
  const attributeText = (key, label = key, required = false) => {
    const value = required ? body[key] : attribute(key, key, '');
    const trimmed = text(value, label, required);
    return value === previous?.[key] ? value : trimmed;
  };
  const name = attributeText('nombre', 'la descripción', true);
  const metadata = ['marca', 'categoria'].map(key => attributeText(key));
  metadata.push(quantityText(quantityUnits(attribute('stockMinimo', 'stock_minimo', 0), 'la existencia mínima')));
  const taxable = attribute('gravado', 'gravado', true);
  const notify = attribute('notificarMinimo', 'notificar_minimo', true);
  if (typeof taxable !== 'boolean') fail('La gravabilidad debe ser booleana.');
  if (typeof notify !== 'boolean') fail('La notificación de mínimo debe ser booleana.');
  metadata.push(taxable, attributeText('ubicacion', 'la ubicación'), notify, attributeText('referencia', 'la referencia'));
  const customReason = body.motivoAjuste !== undefined && body.motivoAjuste !== null
    ? text(body.motivoAjuste, 'el motivo del ajuste', false)
    : '';
  if (previous) {
    const nextCandidate = {
      codigo: code,
      nombre: name,
      referencia: metadata[6],
      marca: metadata[0],
      categoria: metadata[1],
      ubicacion: metadata[4],
      costo: amounts[0],
      precio1: amounts[1],
      precio2: amounts[2],
      precio3: amounts[3],
      stock: quantityText(stock),
      stock_minimo: metadata[2],
      gravado: metadata[3],
    };
    const diff = diffProductChanges(previous, nextCandidate, oldAlts, altCodes, customReason);
    let pinVerified = false;
    if (diff.hasChanges) {
      const pinCheck = await requireEditPinIfActive(client, effectivePin, actor, {
        modulo: 'inventario',
        entidad: 'producto',
        entidadId: productId,
        resumen: `Intento fallido de editar ${previous.codigo} · ${previous.nombre}`,
        detalle: diff.summaryText || 'PIN de autorización incorrecto.',
      });
      pinVerified = pinCheck.verified;
    }
    if (context) {
      context.auditMeta = {
        code,
        name,
        summaryText: diff.summaryText,
        hasSensitiveChange: diff.hasSensitiveChange,
        pinVerified,
      };
    }
  }
  // Code locks precede row locks, matching purchases and protecting new codes.
  const result = productId
    ? await client.query(`UPDATE productos SET codigo=$2,nombre=$3,costo=$4,precio1=$5,precio2=$6,precio3=$7,stock=$8,marca=$9,categoria=$10,stock_minimo=$11,gravado=$12,ubicacion=$13,notificar_minimo=$14,referencia=$15,version=version+1,actualizado_en=now() WHERE id=$1 RETURNING id`, [productId, code, name, ...amounts, quantityText(stock), ...metadata])
    : await client.query(`INSERT INTO productos(codigo,nombre,costo,precio1,precio2,precio3,stock,marca,categoria,stock_minimo,gravado,ubicacion,notificar_minimo,referencia) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`, [code, name, ...amounts, quantityText(stock), ...metadata]);
  const savedId = number(result.rows[0].id);
  if (altCodes !== undefined) {
    const existing = (await client.query('SELECT id,codigo FROM productos_codigos WHERE producto_id=$1 ORDER BY id', [savedId])).rows;
    const nextByLower = new Map(altCodes.map(c => [c.toLowerCase(), c]));
    for (const row of existing) {
      if (nextByLower.get(row.codigo.toLowerCase()) !== row.codigo) {
        await client.query('DELETE FROM productos_codigos WHERE id=$1', [row.id]);
      } else {
        nextByLower.delete(row.codigo.toLowerCase());
      }
    }
    for (const c of altCodes) {
      if (nextByLower.has(c.toLowerCase())) {
        await client.query('INSERT INTO productos_codigos(producto_id,codigo,creado_en) VALUES($1,$2,COALESCE($3::timestamptz,clock_timestamp()))', [savedId, c, occurredAt ?? null]);
      }
    }
  }
  const moveReason = customReason || (
    hasDeltaStock && isPurchaseAdvance
      ? (deltaStockUnits >= 0n ? 'Adelanto compra en curso' : 'Reversión adelanto compra en curso')
      : (previous ? 'Ajuste desde catálogo' : 'Existencia inicial')
  );
  await movement(client, savedId, stock - quantityUnits(previous?.stock ?? 0, 'las existencias'), stock, previous ? 'ajuste' : 'apertura', null, moveReason, occurredAt);
  return {
    id: savedId,
    ...(hasDeltaStock ? { deltaStockApplied: decimalUnits(deltaStockUnits, 2), stock: Number(quantityText(stock)) } : {}),
    ...(usedInlineStockPin ? { resolvedStock: Number(quantityText(stock)), inlineStockPinUsed: true } : {}),
  };
}

export async function readProductMovements(pool, productId, { limit = 100, role = 'dueno' } = {}) {
  const pid = id(productId, 'el artículo');
  const maxRows = Math.max(1, Math.min(200, Number.isSafeInteger(limit) ? limit : 100));
  const owner = isOwner(role);
  const client = await pool.connect();
  try {
    const product = (await client.query(
      `SELECT id, codigo, referencia, nombre, marca, ubicacion,
              stock::double precision AS stock, stock_minimo::double precision AS "stockMinimo"
       FROM public.productos WHERE id=$1`,
      [pid],
    )).rows[0];
    if (!product) fail('El artículo no existe.', 404);
    const rows = (await client.query(
      `SELECT m.id,
              m.producto_id AS "productoId",
              m.cantidad::double precision AS cantidad,
              m.existencia_posterior::double precision AS "existenciaPosterior",
              m.tipo,
              m.motivo,
              m.creado_en AS "creadoEn",
              vd.venta_id AS "ventaId",
              CASE WHEN $2 THEN cd.compra_id ELSE NULL END AS "compraId",
              CASE WHEN $2 THEN c.numero ELSE NULL END AS "compraNumero"
       FROM public.movimientos_inventario m
       LEFT JOIN public.venta_detalles vd ON vd.id = m.venta_detalle_id
       LEFT JOIN public.compra_detalles cd ON cd.id = m.compra_detalle_id
       LEFT JOIN public.compras c ON c.id = cd.compra_id
       WHERE m.producto_id = $1
         AND ($2 OR m.tipo NOT IN ('compra', 'anulacion_compra'))
       ORDER BY m.id DESC
       LIMIT $3`,
      [pid, owner, maxRows],
    )).rows;
    return {
      product: {
        id: number(product.id),
        code: product.codigo,
        reference: product.referencia || '',
        name: product.nombre,
        brand: product.marca,
        location: product.ubicacion,
        stock: product.stock,
        minStock: product.stockMinimo,
      },
      movements: rows.map(row => ({
        id: number(row.id),
        productId: number(row.productoId),
        quantity: row.cantidad,
        stockAfter: row.existenciaPosterior,
        type: row.tipo,
        reason: row.motivo || '',
        date: row.creadoEn instanceof Date ? row.creadoEn.toISOString() : row.creadoEn,
        saleId: row.ventaId == null ? null : number(row.ventaId),
        purchaseId: row.compraId == null ? null : number(row.compraId),
        purchaseNumber: row.compraNumero ?? null,
      })),
    };
  } finally {
    client.release();
  }
}

export async function readCashClosureDetail(pool, closureId, { role = 'dueno' } = {}) {
  const turnId = id(closureId, 'el cierre de caja');
  const owner = isOwner(role);
  const client = await pool.connect();
  try {
    const turn = (await client.query(
      `SELECT id, usuario, cajero, fondo::text AS fondo, abierto_en, cerrado_en, cerrado_por,
              esperado::text AS esperado, contado::text AS contado, ventas::text AS ventas, version
       FROM public.turnos_caja WHERE id=$1`,
      [turnId],
    )).rows[0];
    if (!turn) fail('El cierre de caja no existe.', 404);
    const withAudit = await hasAuditTable(client);
    const withAccountV18 = await hasAccountV18Columns(client);
    const hasReturns = Boolean((await client.query(`
      SELECT 1 FROM information_schema.tables
      WHERE table_schema='public' AND table_name='devoluciones_venta'
      LIMIT 1
    `)).rows[0]);

    const [movesRes, paymentsRes, salesRes, returnsRes, auditRes] = await Promise.all([
      client.query(
        `SELECT id, tipo, monto::text AS monto, concepto, usuario, creado_en
         FROM public.movimientos_caja
         WHERE caja_id=$1
         ORDER BY creado_en ASC, id ASC`,
        [turnId],
      ),
      client.query(
        `SELECT a.id, a.tipo, a.venta_id, a.compra_id, a.metodo_pago, a.monto::text AS monto,
                ${withAccountV18 ? "a.ajuste_centavos::text AS ajuste_centavos," : "'0.00'::text AS ajuste_centavos,"}
                a.referencia, a.nota, a.usuario, a.creado_en,
                v.cliente_nombre,
                CASE WHEN $2 THEN c.suplidor_nombre ELSE NULL END AS suplidor_nombre,
                CASE WHEN $2 THEN c.numero ELSE NULL END AS compra_numero
         FROM public.abonos_cuentas a
         LEFT JOIN public.ventas v ON v.id = a.venta_id
         LEFT JOIN public.compras c ON c.id = a.compra_id
         WHERE a.caja_id=$1
         ORDER BY a.creado_en ASC, a.id ASC`,
        [turnId, owner],
      ),
      client.query(
        `SELECT id, cliente_nombre, tipo_comprobante, ncf, condicion, metodo_pago,
                total::text AS total, descuento::text AS descuento, estado, anulada_en, creado_en
         FROM public.ventas
         WHERE caja_id=$1
         ORDER BY creado_en ASC, id ASC`,
        [turnId],
      ),
      hasReturns
        ? client.query(
            `SELECT id, venta_id, metodo_reembolso, motivo, total::text AS total, usuario, creado_en
             FROM public.devoluciones_venta
             WHERE caja_id=$1
             ORDER BY creado_en ASC, id ASC`,
            [turnId],
          )
        : Promise.resolve({ rows: [] }),
      withAudit
        ? client.query(
            `SELECT accion, usuario_nombre, detalle, creado_en
             FROM public.bitacora_actividad
             WHERE entidad='caja' AND entidad_id=$1 AND accion IN ('abrir_caja', 'cerrar_caja')
             ORDER BY id DESC
             LIMIT 10`,
            [turnId],
          )
        : Promise.resolve({ rows: [] }),
    ]);

    const closedAt = turn.cerrado_en ? iso(turn.cerrado_en) : null;
    const calc = cashTurnTotals(turn, salesRes.rows, movesRes.rows, paymentsRes.rows, closedAt);
    const closedMs = closedAt ? new Date(closedAt).getTime() : null;
    const voidedSales = salesRes.rows.filter(
      v => v.estado === 'anulada' && (closedMs === null || !v.anulada_en || new Date(v.anulada_en).getTime() <= closedMs),
    );
    const voidedTotal = Number(money(voidedSales.reduce((acc, v) => acc + cents(v.total), 0n)));

    const openAudit = auditRes.rows.find(r => r.accion === 'abrir_caja') || null;
    const closeAudit = auditRes.rows.find(r => r.accion === 'cerrar_caja') || null;
    const openingMap = openAudit ? parseCashBreakdownFromDetalle(openAudit.detalle) : null;
    const closingMap = closeAudit ? parseCashBreakdownFromDetalle(closeAudit.detalle) : null;

    const mergedMovements = [
      ...movesRes.rows.map(m => ({
        id: `mov-${m.id}`,
        source: 'movimiento',
        type: m.tipo,
        amount: Number(m.monto),
        description: m.concepto || (m.tipo === 'entrada' ? 'Entrada de caja' : 'Salida de caja'),
        date: iso(m.creado_en),
      })),
      ...paymentsRes.rows
        .filter(a => a.metodo_pago === 'efectivo')
        .map(a => {
          const isCobro = a.tipo === 'cobro';
          const who = isCobro
            ? (a.cliente_nombre ? `Cobro · ${a.cliente_nombre}` : `Cobro factura #${a.venta_id}`)
            : owner && a.suplidor_nombre
              ? `Pago · ${a.suplidor_nombre}${a.compra_numero ? ` (${a.compra_numero})` : ''}`
              : 'Pago a suplidor';
          const adjCents = signedCents(a.ajuste_centavos ?? '0', 'el ajuste de centavos');
          const cashVal = Number(decimalUnits(cents(a.monto) + adjCents, 2));
          const adjLabel = adjCents !== 0n ? `aj. centavos ${adjCents > 0n ? '+' : ''}${decimalUnits(adjCents, 2)}` : '';
          const extra = isCobro || owner ? [a.referencia, a.nota, adjLabel].filter(Boolean).join(' · ') : '';
          return {
            id: `abono-${a.id}`,
            source: 'abono',
            type: a.tipo,
            amount: cashVal,
            description: extra ? `${who} — ${extra}` : who,
            date: iso(a.creado_en),
          };
        }),
    ].sort((a, b) => (a.date || '').localeCompare(b.date || ''));

    const expectedVal = turn.cerrado_en ? Number(turn.esperado) : calc.summary.expected;
    const countedVal = turn.cerrado_en ? Number(turn.contado) : null;
    const diffVal = countedVal === null ? null : (Math.round(countedVal * 100) - Math.round(expectedVal * 100)) / 100;

    return {
      closure: {
        id: number(turn.id),
        open: turn.cerrado_en === null,
        openedAt: iso(turn.abierto_en),
        closedAt,
        cashier: turn.cajero,
        closedBy: closeAudit?.usuario_nombre || turn.cajero,
        opening: Number(turn.fondo),
        expected: expectedVal,
        counted: countedVal,
        difference: diffVal,
        sales: turn.cerrado_en
          ? Number(turn.ventas)
          : calc.summary.cashSales + calc.summary.cardSales + calc.summary.transferSales + (calc.summary.chequeSales ?? 0) + calc.summary.creditSales,
      },
      summary: {
        ...calc.summary,
        voidedCount: voidedSales.length,
        voidedTotal,
      },
      openingBreakdown: openingMap !== null ? breakdownToRows(openingMap) : null,
      closingBreakdown: closingMap !== null ? breakdownToRows(closingMap) : null,
      movements: mergedMovements,
      refunds: returnsRes.rows.map(r => ({
        id: number(r.id),
        saleId: number(r.venta_id),
        method: r.metodo_reembolso,
        reason: r.motivo || '',
        amount: Number(r.total),
        user: r.usuario || '',
        date: iso(r.creado_en),
      })),
    };
  } finally {
    client.release();
  }
}
async function sale(client, body, occurredAt, allowNcf = true, actor = null, customerCreditPolicy = null, context = {}) {
  const turn = await lockCash(client, body.cajaId, undefined, occurredAt);
  if (body.condicion === 'Credito' ? body.metodoPago !== 'credito' : !['efectivo','tarjeta','transferencia','cheque'].includes(body.metodoPago)) fail('Selecciona un método de pago válido para la venta.');
  const paymentReference = text(body.referenciaPago ?? '', 'la referencia de pago', false).slice(0, 200);
  const withSalePayRef = await hasSalePaymentReferenceColumn(client);
  if (body.metodoPago === 'cheque' && !withSalePayRef) fail('La forma de pago Cheque requiere aplicar la migración de base de datos pendiente.', 503);
  const customer = (await client.query('SELECT * FROM clientes WHERE id=$1 AND activo FOR UPDATE', [id(body.clienteId)])).rows[0];
  if (!customer) fail('Selecciona un cliente activo.');
  if (!['Contado', 'Credito'].includes(body.condicion) || !['B01', 'B02', 'B14'].includes(body.tipoComprobante)) fail('Condición o tipo de comprobante inválido.');
  if (body.tipoComprobante !== 'B02' && !(customer.rnc || '').trim()) fail('Este comprobante requiere un cliente con RNC o cédula.');
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 1000) fail('La venta debe tener entre 1 y 1000 líneas.');
  const hasPct = body.descuentoPorcentaje !== undefined && body.descuentoPorcentaje !== null;
  const hasAmt = body.descuentoMonto !== undefined && body.descuentoMonto !== null;
  if (hasPct && hasAmt) fail('Indica el descuento en porcentaje o en monto, no ambos.');
  const discountBps = hasPct ? cents(body.descuentoPorcentaje, 'el porcentaje de descuento') : 0n;
  if (discountBps > 10000n) fail('El descuento no puede superar el 100 %.');
  const discountAmount = hasAmt ? cents(body.descuentoMonto, 'el monto de descuento') : null;
  const requestedDue = validOptionalDate(body.vencimiento, 'la fecha de vencimiento');
  if (body.condicion === 'Contado' && requestedDue !== null) fail('Solo las ventas a crédito admiten fecha de vencimiento.');
  const hasInitialPayment = body.abonoInicial !== undefined && body.abonoInicial !== null && body.abonoInicial !== '';
  let initialPaymentCents = 0n;
  let initialPaymentMethod = null;
  if (hasInitialPayment) {
    if (body.condicion !== 'Credito') fail('Solo las ventas a crédito admiten un abono inicial.');
    initialPaymentMethod = body.metodoAbono;
    if (!['efectivo', 'tarjeta', 'transferencia', 'cheque'].includes(initialPaymentMethod)) {
      fail('Selecciona el método de pago del abono inicial.');
    }
    if (initialPaymentMethod === 'cheque' && !withSalePayRef) {
      fail('La forma de pago Cheque requiere aplicar la migración de base de datos pendiente.', 503);
    }
    initialPaymentCents = initialPaymentMethod === 'efectivo'
      ? wholePesos(body.abonoInicial, 'el abono inicial en efectivo')
      : cents(body.abonoInicial, 'el abono inicial');
    if (initialPaymentCents <= 0n) fail('El abono inicial debe ser mayor que cero.');
  } else if (body.metodoAbono !== undefined && body.metodoAbono !== null) {
    fail('Indica el monto del abono inicial.');
  }
  const quantities = new Map();
  const items = body.items.map(item => {
    id(item.productoId);
    const quantity = quantityUnits(item.cantidad, 'la cantidad', 0.01);
    if (!['precio1', 'precio2', 'precio3'].includes(item.nivelPrecio)) fail('Nivel de precio inválido.');
    let customPrice = null;
    if (item.precioUnitario !== undefined && item.precioUnitario !== null) {
      customPrice = costUnits(item.precioUnitario, 'el precio unitario');
      if (customPrice <= 0n) fail('El precio unitario debe ser mayor que cero.');
    }
    const updateCatalogPrice = item.actualizarPrecioCatalogo === true;
    if (item.actualizarPrecioCatalogo !== undefined && typeof item.actualizarPrecioCatalogo !== 'boolean') {
      fail('El indicador de actualización de precio en catálogo no es válido.');
    }
    if (updateCatalogPrice) {
      if (customPrice === null) fail('Indica un precio unitario para actualizar el catálogo.');
      if (!isOwner(actor?.role)) fail('Solo el dueño puede actualizar precios del catálogo desde Ventas.', 403);
    }
    const total = (quantities.get(item.productoId) ?? 0n) + quantity;
    quantities.set(item.productoId, quantityUnits(quantityText(total), 'la cantidad total'));
    return { ...item, quantity, customPrice, updateCatalogPrice };
  });
  if (items.some(item => item.updateCatalogPrice)) {
    await requireEditPinIfActive(client, body.pinAutorizacion, actor, {
      modulo: 'ventas',
      entidad: 'producto',
      entidadId: items.find(item => item.updateCatalogPrice)?.productoId ?? null,
      resumen: 'Intento fallido de actualizar precio en catálogo desde Ventas',
      detalle: 'PIN de autorización incorrecto al facturar con actualización de precio.',
    });
  }
  const products = new Map((await client.query('SELECT * FROM productos WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE',
    [[...quantities.keys()]])).rows.map(p => [number(p.id), { ...p, stock: quantityUnits(p.stock, 'las existencias') }]));
  for (const [productId, quantity] of quantities) {
    const p = products.get(productId);
    if (!p?.activo || p.stock < quantity) fail('Producto no disponible o existencias insuficientes. Actualiza el carrito.', 409);
  }
  const config = (await client.query('SELECT tasa_itbis,version FROM configuracion WHERE id=1 FOR SHARE')).rows[0];
  if (body.versionConfiguracion !== undefined && id(body.versionConfiguracion) !== number(config.version)) fail('La configuración cambió. Actualiza la venta.', 409);
  const rate = BigInt(config.tasa_itbis.replace('.', ''));
  const lines = items.map(item => {
    const p = products.get(item.productoId);
    if (item.versionProducto !== undefined && id(item.versionProducto) !== number(p.version)) fail('El artículo cambió. Actualiza el carrito para confirmar su precio y existencia.', 409);
    const price = item.customPrice !== null ? item.customPrice : costUnits(p[item.nivelPrecio], 'el precio');
    const amounts = saleLineAmounts(price, item.quantity, p.gravado ? rate : 0n);
    if (item.customPrice !== null && amounts.total <= 0n) {
      fail('El precio unitario debe generar un importe de al menos RD$ 0.01.');
    }
    return { item, p, price, taxable: p.gravado, ...amounts };
  });
  let totals;
  try {
    totals = saleDocumentTotals(lines, discountBps, rate, discountAmount);
  } catch (error) {
    if (error instanceof RangeError) fail(error.message);
    throw error;
  }
  if (!isOwner(actor?.role)) {
    const grossTotal = lines.reduce((sum, l) => sum + l.total, 0n);
    if (totals.discountBps > MAX_CASHIER_DISCOUNT_BPS || (grossTotal > 0n && totals.discount * 10000n > grossTotal * MAX_CASHIER_DISCOUNT_BPS)) {
      fail('Tu cuenta de cajero solo puede aplicar descuentos de hasta 13 %. Solicita autorización del dueño.', 403);
    }
  }
  if (body.condicion === 'Credito') {
    if (customer.es_contado) fail('Selecciona un cliente registrado para vender a crédito.');
    if (!(await readCustomerAllowsCredit(client, customer.id, customerCreditPolicy))) {
      fail('Este cliente no tiene crédito autorizado (solo ventas al contado).', 409);
    }
    if (initialPaymentCents > 0n && initialPaymentCents >= totals.total) {
      fail('El abono inicial debe ser menor que el total de la factura. Si se paga completa, regístrala al contado.');
    }
    const limitCents = customer.limite_credito === null ? 0n : cents(customer.limite_credito);
    if (limitCents > 0n) {
      const debt = (await client.query(`SELECT (c.saldo_apertura
        + COALESCE((SELECT sum(v.total) FROM ventas v WHERE v.cliente_id=c.id AND v.condicion='Credito' AND v.estado='activa'),0)
        - COALESCE((SELECT sum(a.monto) FROM abonos_cuentas a JOIN ventas v ON v.id=a.venta_id WHERE v.cliente_id=c.id AND v.condicion='Credito' AND v.estado='activa'),0)
        - COALESCE((SELECT sum(d.total) FROM devoluciones_venta d JOIN ventas v ON v.id=d.venta_id WHERE v.cliente_id=c.id AND v.condicion='Credito' AND v.estado='activa' AND d.metodo_reembolso='credito'),0)
      )::text AS deuda FROM clientes c WHERE c.id=$1`, [customer.id])).rows[0].deuda;
      const debtCents = debt.startsWith('-') ? -cents(debt.slice(1)) : cents(debt);
      if (debtCents + totals.total - initialPaymentCents > limitCents) fail('La venta supera el crédito disponible del cliente.', 409);
    }
  }
  let closedHoldId = null;
  if (body.esperaId !== undefined && body.esperaId !== null) {
    const holdId = id(body.esperaId, 'la venta en espera');
    const holdRow = (await client.query('SELECT id, activo, version FROM public.ventas_espera WHERE id=$1 FOR UPDATE', [holdId])).rows[0];
    if (!holdRow || !holdRow.activo) fail('Esta venta en espera ya fue facturada o retirada en otro equipo.', 409);
    if (!context.allowHeldVersionDrift && body.versionEspera !== undefined && body.versionEspera !== null && Number(holdRow.version) !== id(body.versionEspera, 'la versión de la venta en espera')) {
      fail('Esta venta en espera cambió en otro equipo. Actualiza antes de facturarla.', 409);
    }
    await client.query(
      'UPDATE public.ventas_espera SET activo=false, version=version+1, actualizado_en=COALESCE($2::timestamptz,clock_timestamp()) WHERE id=$1',
      [holdId, occurredAt ?? null],
    );
    closedHoldId = holdId;
  }
  const saleDate = (await client.query("SELECT (COALESCE($1::timestamptz,clock_timestamp()) AT TIME ZONE 'America/Santo_Domingo')::date::text AS d", [occurredAt ?? null])).rows[0].d;
  const dueDate = body.condicion === 'Credito' ? (requestedDue ?? addDaysIso(saleDate, 15)) : null;
  if (dueDate && dueDate < saleDate) fail('La fecha de vencimiento no puede ser anterior a la fecha de la factura.');
  const ncf = allowNcf && !occurredAt ? await nextNcfIfActive(client, body.tipoComprobante, saleDate) : null;
  const header = withSalePayRef
    ? (await client.query(`INSERT INTO ventas(cliente_id,cliente_nombre,cliente_rnc,condicion,tipo_comprobante,ncf,descuento_porcentaje,descuento,base,itbis,total,caja_id,metodo_pago,referencia_pago,vencimiento,creado_en,fecha)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,COALESCE($16::timestamptz,clock_timestamp()),$17::date) RETURNING id`,
        [customer.id, customer.nombre, customer.rnc, body.condicion, body.tipoComprobante, ncf, money(totals.discountBps), money(totals.discount), money(totals.base), money(totals.tax), money(totals.total), turn.id, body.metodoPago, paymentReference, dueDate, occurredAt ?? null, saleDate])).rows[0]
    : (await client.query(`INSERT INTO ventas(cliente_id,cliente_nombre,cliente_rnc,condicion,tipo_comprobante,ncf,descuento_porcentaje,descuento,base,itbis,total,caja_id,metodo_pago,vencimiento,creado_en,fecha)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,COALESCE($15::timestamptz,clock_timestamp()),$16::date) RETURNING id`,
        [customer.id, customer.nombre, customer.rnc, body.condicion, body.tipoComprobante, ncf, money(totals.discountBps), money(totals.discount), money(totals.base), money(totals.tax), money(totals.total), turn.id, body.metodoPago, dueDate, occurredAt ?? null, saleDate])).rows[0];
  for (const line of lines) {
    const { item, p } = line;
    const unitCost = decimalUnits(costUnits(p.costo, 'el costo'), 4);
    const detail = (await client.query(`INSERT INTO venta_detalles(venta_id,producto_id,codigo,nombre,cantidad,nivel_precio,precio,costo_unitario,base,itbis,total)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`, [header.id, p.id, p.codigo, p.nombre, quantityText(item.quantity), item.nivelPrecio, decimalUnits(line.price, 4), unitCost, money(line.base), money(line.tax), money(line.total)])).rows[0];
    p.stock -= item.quantity;
    if (item.updateCatalogPrice && item.customPrice !== null) {
      const priceCol = item.nivelPrecio;
      const nextPriceText = decimalUnits(line.price, 4);
      p[priceCol] = nextPriceText;
      await client.query(`UPDATE productos SET stock=$2,${priceCol}=$3,version=version+1,actualizado_en=now() WHERE id=$1`,
        [p.id, quantityText(p.stock), nextPriceText]);
    } else {
      await client.query('UPDATE productos SET stock=$2,version=version+1,actualizado_en=now() WHERE id=$1', [p.id, quantityText(p.stock)]);
    }
    await movement(client, p.id, -item.quantity, p.stock, 'venta', detail.id, '', occurredAt);
  }
  let initialPaymentId = null;
  if (initialPaymentCents > 0n) {
    const paymentUser = text(actor?.name || actor?.id || 'Sistema', 'el usuario');
    const paymentRow = (await client.query(
      `INSERT INTO abonos_cuentas(tipo,venta_id,compra_id,caja_id,metodo_pago,monto,referencia,nota,usuario,creado_en)
       VALUES('cobro',$1,NULL,$2,$3,$4,$5,'Abono',$6,COALESCE($7::timestamptz,clock_timestamp())) RETURNING id`,
      [header.id, initialPaymentMethod === 'efectivo' ? turn.id : null, initialPaymentMethod, money(initialPaymentCents), paymentReference, paymentUser, occurredAt ?? null],
    )).rows[0];
    initialPaymentId = number(paymentRow.id);
  }
  await client.query('UPDATE turnos_caja SET version=version+1 WHERE id=$1', [turn.id]);
  return {
    id: number(header.id),
    ...(closedHoldId ? { closedHoldId } : {}),
    ...(initialPaymentId ? { initialPaymentId } : {}),
  };
}
async function purchase(client, body, occurredAt, context = {}) {
  const supplier = (await client.query('SELECT * FROM suplidores WHERE id=$1 AND activo FOR SHARE', [id(body.suplidorId)])).rows[0];
  if (!supplier) fail('Selecciona un suplidor activo.');
  const invoice = text(body.numero, 'la factura del suplidor');
  const condition = body.condicion ?? 'Contado';
  if (!['Contado', 'Credito'].includes(condition)) fail('Condición de compra inválida.');
  const requestedDate = validOptionalDate(body.fecha, 'la fecha de factura');
  const requestedDue = validOptionalDate(body.vencimiento, 'la fecha de vencimiento');
  if (condition === 'Contado' && requestedDue !== null) fail('Solo las compras a crédito admiten fecha de vencimiento.');
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 1000) fail('La compra debe tener entre 1 y 1000 líneas.');
  const lines = body.items.map(item => {
    const quantity = quantityUnits(item.cantidad, 'la cantidad', 0.01);
    const hasStockAdvance = Object.hasOwn(item, 'stockAdelantado') && item.stockAdelantado !== undefined && item.stockAdelantado !== null && item.stockAdelantado !== '';
    const stockAdvance = hasStockAdvance ? quantityUnits(item.stockAdelantado, 'la existencia adelantada') : 0n;
    const cost = costUnits(item.costo, 'el costo');
    const hasReference = Object.hasOwn(item, 'referencia') && item.referencia !== undefined && item.referencia !== null;
    const reference = hasReference ? text(item.referencia, 'la referencia', false) : '';
    const hasMinStock = Object.hasOwn(item, 'stockMinimo') && item.stockMinimo !== undefined && item.stockMinimo !== null && item.stockMinimo !== '';
    const minStock = hasMinStock ? quantityText(quantityUnits(item.stockMinimo, 'la existencia mínima')) : '0.00';
    let expected;
    if (Object.hasOwn(item, 'productoId') || Object.hasOwn(item, 'versionProducto')) {
      expected = item.productoId === null && item.versionProducto === null ? null :
        { id: id(item.productoId, 'el artículo'), version: id(item.versionProducto, 'la versión del artículo') };
    }
    if (expected === null && stockAdvance > 0n) fail('Un artículo nuevo no puede incluir existencia adelantada previa.');
    return { code: productCode(item.codigo), name: text(item.nombre, 'la descripción'),
      hasReference, reference, hasMinStock, minStock,
      expected, quantity, stockAdvance, amounts: prices(item, cost), total: lineCents(cost, quantity, 10000n) };
  });
  const codes = [...new Set(lines.map(line => line.code))].sort();
  const lowerCodes = [...new Set(codes.map(code => code.toLowerCase()))].sort();
  for (const code of lowerCodes) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['producto:' + code]);
  const altClash = (await client.query('SELECT codigo FROM productos_codigos WHERE lower(codigo)=ANY($1::text[]) LIMIT 1', [lowerCodes])).rows[0];
  if (altClash) fail(`El código «${altClash.codigo}» ya está asignado como código alternativo de otro artículo.`, 409);
  // Lock existing products by id (same order as sales and catalog edits).
  const products = (await client.query('SELECT id,version,activo,codigo,stock FROM productos WHERE codigo=ANY($1::text[]) ORDER BY id FOR UPDATE', [codes])).rows;
  const byCode = new Map(products.map(product => [product.codigo, product]));
  const stocks = new Map(products.map(p => [p.codigo, quantityUnits(p.stock, 'las existencias')]));
  for (const line of lines) {
    const product = byCode.get(line.code);
    if (!product && line.stockAdvance > 0n)
      fail('Un artículo nuevo no puede incluir existencia adelantada previa.');
    if (line.expected === null && product && !product.activo)
      fail(`El código «${line.code}» pertenece a un artículo inactivo. Revisa esa línea en Inventario.`, 409);
    if ((line.expected === null && product) || (line.expected &&
        (!product?.activo || number(product.id) !== line.expected.id ||
         (line.stockAdvance === 0n && number(product.version) !== line.expected.version)))) {
      fail(`El artículo «${line.code}» cambió. Revisa sus datos actuales antes de confirmar la compra.`, 409);
    }
    const prevStock = stocks.get(line.code) ?? 0n;
    const nextStock = prevStock + (line.quantity - line.stockAdvance);
    if (nextStock < 0n) {
      fail(`No se puede reducir la existencia adelantada de «${line.code}» porque ya se vendieron unidades (existencia actual: ${quantityText(prevStock)}).`, 409);
    }
    stocks.set(line.code, quantityUnits(quantityText(nextStock), 'las existencias'));
  }
  let closedHoldPurchaseId = null;
  if (body.esperaCompraId !== undefined && body.esperaCompraId !== null) {
    if (!(await hasHeldPurchaseTables(client))) {
      fail('Las compras en espera requieren aplicar la migración más reciente en la base de datos.', 503);
    }
    const holdId = id(body.esperaCompraId, 'la compra en espera');
    const holdRow = (await client.query('SELECT id, activo, version FROM public.compras_espera WHERE id=$1 FOR UPDATE', [holdId])).rows[0];
    if (!holdRow || !holdRow.activo) fail('Esta compra en espera ya fue registrada o retirada en otro equipo.', 409);
    if (!context.allowHeldVersionDrift && body.versionEsperaCompra !== undefined && body.versionEsperaCompra !== null && Number(holdRow.version) !== id(body.versionEsperaCompra, 'la versión de la compra en espera')) {
      fail('Esta compra en espera cambió en otro equipo. Actualiza antes de registrarla.', 409);
    }
    await client.query(
      'UPDATE public.compras_espera SET activo=false, version=version+1, actualizado_en=COALESCE($2::timestamptz,clock_timestamp()) WHERE id=$1',
      [holdId, occurredAt ?? null],
    );
    closedHoldPurchaseId = holdId;
  }
  const purchaseDate = requestedDate ?? (await client.query("SELECT (COALESCE($1::timestamptz,clock_timestamp()) AT TIME ZONE 'America/Santo_Domingo')::date::text AS d", [occurredAt ?? null])).rows[0].d;
  const dueDate = condition === 'Credito'
    ? (requestedDue ?? (supplier.dias_credito !== null && supplier.dias_credito !== undefined
        ? addDaysIso(purchaseDate, supplier.dias_credito)
        : addMonthsIso(purchaseDate, 2)))
    : null;
  if (dueDate && dueDate < purchaseDate) fail('La fecha de vencimiento no puede ser anterior a la fecha de compra.');
  const subtotal = lines.reduce((sum, line) => sum + line.total, 0n);
  const adjustment = body.ajuste !== undefined && body.ajuste !== null && body.ajuste !== ''
    ? signedCents(body.ajuste, 'el ajuste de la factura')
    : 0n;
  const adjustmentNote = body.notaAjuste !== undefined && body.notaAjuste !== null
    ? text(String(body.notaAjuste), 'la nota del ajuste', false)
    : '';
  if (adjustmentNote.length > 200) fail('La nota del ajuste no puede superar 200 caracteres.');
  if (adjustmentNote && adjustment === 0n) fail('Indica un ajuste distinto de cero o limpia la nota.');
  const total = subtotal + adjustment;
  if (total < 0n) fail('El ajuste no puede dejar el total de la compra por debajo de RD$ 0.00.');
  const withAdj = await hasPurchaseAdjustmentColumns(client);
  if (!withAdj && adjustment !== 0n) {
    fail('Actualiza el esquema de la base de datos (ajuste_compras) antes de guardar un ajuste en compras.', 409);
  }
  const header = withAdj
    ? (await client.query(`INSERT INTO compras(suplidor_id,suplidor_nombre,numero,fecha,subtotal,ajuste,nota_ajuste,total,condicion,vencimiento,creado_en)
        VALUES($1,$2,$3,$4::date,$5,$6,$7,$8,$9,$10,COALESCE($11::timestamptz,clock_timestamp())) RETURNING id`,
        [supplier.id, supplier.nombre, invoice, purchaseDate, money(subtotal), decimalUnits(adjustment, 2), adjustmentNote, money(total), condition, dueDate, occurredAt ?? null])).rows[0]
    : (await client.query(`INSERT INTO compras(suplidor_id,suplidor_nombre,numero,fecha,total,condicion,vencimiento,creado_en)
        VALUES($1,$2,$3,$4::date,$5,$6,$7,COALESCE($8::timestamptz,clock_timestamp())) RETURNING id`,
        [supplier.id, supplier.nombre, invoice, purchaseDate, money(total), condition, dueDate, occurredAt ?? null])).rows[0];
  for (const line of lines) {
    const existingProduct = byCode.get(line.code);
    const netStockDelta = line.quantity - line.stockAdvance;
    const product = existingProduct
      ? (await client.query(`UPDATE productos SET nombre=$2,costo=$3,precio1=$4,precio2=$5,precio3=$6,
          stock=productos.stock+$7,
          referencia=CASE WHEN $8::boolean THEN $9 ELSE productos.referencia END,
          stock_minimo=CASE WHEN $10::boolean THEN $11 ELSE productos.stock_minimo END,
          activo=true,version=productos.version+1,actualizado_en=now()
          WHERE id=$1 RETURNING id,stock`, [existingProduct.id, line.name, ...line.amounts, quantityText(netStockDelta), line.hasReference, line.reference, line.hasMinStock, line.minStock])).rows[0]
      : (await client.query(`INSERT INTO productos(codigo,nombre,costo,precio1,precio2,precio3,stock,referencia,stock_minimo)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
          RETURNING id,stock`, [line.code, line.name, ...line.amounts, quantityText(netStockDelta), line.reference, line.minStock])).rows[0];
    if (!existingProduct) {
      byCode.set(line.code, { id: product.id, activo: true, version: 1, codigo: line.code, stock: product.stock });
    }
    const detail = (await client.query(`INSERT INTO compra_detalles(compra_id,producto_id,codigo,nombre,cantidad,costo,precio1,precio2,precio3,total)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`, [header.id, product.id, line.code, line.name, quantityText(line.quantity), ...line.amounts, money(line.total)])).rows[0];
    const finalStock = quantityUnits(product.stock, 'las existencias');
    const afterPurchaseMove = finalStock + line.stockAdvance;
    await movement(client, product.id, line.quantity, afterPurchaseMove, 'compra', detail.id, '', occurredAt);
    if (line.stockAdvance > 0n) {
      const reconcileId = await movement(client, product.id, -line.stockAdvance, finalStock, 'ajuste', null, `Conciliación adelanto factura ${invoice}`, occurredAt);
      if (reconcileId != null && Array.isArray(context.createdMovements)) context.createdMovements.push(reconcileId);
    }
  }
  return {
    id: number(header.id),
    ...(closedHoldPurchaseId ? { closedHoldPurchaseId } : {}),
  };
}

async function restore(client, body, context = {}) {
  const current = (await client.query('SELECT revision FROM pos_privado.sistema WHERE id=1 FOR UPDATE')).rows[0];
  if (!Number.isSafeInteger(body.revision) || body.revision < 0) fail('Revisión inválida.');
  if (number(current.revision) !== body.revision) fail('La base cambió. Exporta o actualiza antes de restaurar.', 409);
  const backup = body.backup;
  if (!backup || typeof backup !== 'object' || Array.isArray(backup)) fail('Respaldo inválido.');
  let legacy, layout;
  if (Object.hasOwn(backup, 'version') || Object.hasOwn(backup, 'tables') || Object.hasOwn(backup, 'format')) layout = backupLayout(backup);
  else { try { legacy = validateState(backup); } catch (error) { fail(error.message); } }
  if (!context.skipArchive) {
    await client.query('INSERT INTO pos_privado.respaldos(motivo,datos) VALUES($1,$2)', ['Antes de restaurar', await exportBackup(client)]);
  }
  const withAdj = await hasPurchaseAdjustmentColumns(client);
  const withPin = await hasPinColumn(client);
  const withAudit = await hasAuditTable(client);
  const withHeldPurchases = await hasHeldPurchaseTables(client);
  const withPurchaseReturns = await hasPurchaseReturnsTables(client);
  const withAccountV18 = await hasAccountV18Columns(client);
  const withSalePayRef = await hasSalePaymentReferenceColumn(client);
  const isHeldPurchaseTable = table => table === 'compras_espera' || table === 'compras_espera_items';
  const isPurchaseReturnTable = table => table === 'devoluciones_compra' || table === 'devoluciones_compra_items';
  for (const table of Object.keys(tables).reverse()) {
    if (table === 'bitacora_actividad' && !withAudit) continue;
    if (isHeldPurchaseTable(table) && !withHeldPurchases) continue;
    if (isPurchaseReturnTable(table) && !withPurchaseReturns) continue;
    await client.query(`DELETE FROM public.${table}`);
  }
  if (legacy) await client.query('SELECT pos_privado.importar_estado_legacy($1::jsonb)', [legacy]);
  else {
    for (const [table, columns] of Object.entries(layout)) {
      if (table === 'bitacora_actividad' && !withAudit) continue;
      if (isHeldPurchaseTable(table) && !withHeldPurchases) continue;
      if (isPurchaseReturnTable(table) && !withPurchaseReturns) continue;
      const rows = backup.tables[table];
      if (!rows.length) continue;
      let filteredColumns = columns;
      if (table === 'configuracion' && !withPin) filteredColumns = filteredColumns.filter(col => col !== 'pin_edicion_hash');
      if (table === 'ventas' && !withSalePayRef) filteredColumns = filteredColumns.filter(col => col !== 'referencia_pago');
      if (table === 'abonos_cuentas' && !withAccountV18) filteredColumns = filteredColumns.filter(col => col !== 'ajuste_centavos' && col !== 'lote_id');
      const injectPurchaseDefaults = table === 'compras' && withAdj && !filteredColumns.includes('subtotal');
      const insertColumns = injectPurchaseDefaults ? [...filteredColumns, 'subtotal', 'ajuste', 'nota_ajuste'] : filteredColumns;
      const chunkSize = Math.max(1, Math.floor(2000 / insertColumns.length));
      const colList = insertColumns.join(',');
      for (let offset = 0; offset < rows.length; offset += chunkSize) {
        const slice = rows.slice(offset, offset + chunkSize);
        const params = [];
        const placeholders = [];
        for (let r = 0; r < slice.length; r++) {
          const row = slice[r];
          const base = r * insertColumns.length;
          const tuple = [];
          for (let c = 0; c < filteredColumns.length; c++) {
            params.push(row[filteredColumns[c]]);
            tuple.push('$' + (base + c + 1));
          }
          if (injectPurchaseDefaults) {
            const pBase = base + filteredColumns.length;
            params.push(row.total, '0.00', '');
            tuple.push('$' + (pBase + 1), '$' + (pBase + 2), '$' + (pBase + 3));
          }
          placeholders.push('(' + tuple.join(',') + ')');
        }
        await client.query(`INSERT INTO public.${table}(${colList}) VALUES ${placeholders.join(',')}`, params);
      }
    }
    if (backup.version < 5 && (await client.query('SELECT 1 FROM productos GROUP BY lower(codigo) HAVING count(*) > 1 LIMIT 1')).rowCount)
      fail('El respaldo contiene códigos duplicados.', 409);
    const purchaseIntegritySql = withAdj
      ? 'UNION ALL SELECT 1 FROM compras c LEFT JOIN compra_detalles d ON d.compra_id=c.id GROUP BY c.id HAVING count(d.id)=0 OR c.subtotal<>sum(d.total) OR c.subtotal+c.ajuste<>c.total OR c.total<0'
      : 'UNION ALL SELECT 1 FROM compras c LEFT JOIN compra_detalles d ON d.compra_id=c.id GROUP BY c.id HAVING count(d.id)=0 OR c.total<>sum(d.total)';
    const invalid = await client.query(`SELECT 1 FROM ventas v LEFT JOIN venta_detalles d ON d.venta_id=v.id GROUP BY v.id
      HAVING count(d.id)=0
        OR (
          v.total<>sum(d.total)-v.descuento
          AND v.total<>CASE WHEN sum(d.total)-v.descuento<=0 THEN 0::numeric ELSE GREATEST(1::numeric, FLOOR(sum(d.total)-v.descuento+0.49)) END
          AND v.total<>CASE WHEN sum(d.total)-v.descuento<=0 THEN 0::numeric ELSE GREATEST(1::numeric, ROUND(sum(d.total)-v.descuento)) END
          AND v.total<>CASE WHEN sum(d.total)-v.descuento<=0 THEN 0::numeric ELSE GREATEST(5::numeric, FLOOR((sum(d.total)-v.descuento+2.50)/5::numeric)*5::numeric) END
        )
        OR v.base+v.itbis<>v.total
        OR (v.descuento=0 AND v.total=sum(d.total) AND (v.base<>sum(d.base) OR v.itbis<>sum(d.itbis)))
      ${purchaseIntegritySql}
      UNION ALL SELECT 1 FROM productos p LEFT JOIN LATERAL (SELECT existencia_posterior FROM movimientos_inventario m WHERE m.producto_id=p.id ORDER BY id DESC LIMIT 1) m ON true WHERE p.stock<>COALESCE(m.existencia_posterior,0)
      UNION ALL SELECT 1 FROM (SELECT cantidad,existencia_posterior,lag(existencia_posterior,1,0) OVER(PARTITION BY producto_id ORDER BY id) previa FROM movimientos_inventario) m WHERE existencia_posterior<>previa+cantidad
      UNION ALL SELECT 1 FROM movimientos_inventario m JOIN venta_detalles d ON d.id=m.venta_detalle_id WHERE m.producto_id<>d.producto_id OR m.cantidad<>-d.cantidad
      UNION ALL SELECT 1 FROM movimientos_inventario m JOIN compra_detalles d ON d.id=m.compra_detalle_id WHERE m.producto_id<>d.producto_id OR m.cantidad<>d.cantidad
      UNION ALL SELECT 1 FROM ventas v JOIN (SELECT venta_id,sum(monto) AS pagado FROM abonos_cuentas WHERE venta_id IS NOT NULL GROUP BY venta_id) a ON a.venta_id=v.id WHERE v.condicion<>'Credito' OR v.estado<>'activa' OR a.pagado>v.total
      UNION ALL SELECT 1 FROM compras c JOIN (SELECT compra_id,sum(monto) AS pagado FROM abonos_cuentas WHERE compra_id IS NOT NULL GROUP BY compra_id) a ON a.compra_id=c.id WHERE c.condicion<>'Credito' OR c.estado<>'activa' OR a.pagado>c.total
      UNION ALL SELECT 1 FROM devoluciones_venta d LEFT JOIN devoluciones_venta_items i ON i.devolucion_id=d.id GROUP BY d.id HAVING count(i.id)=0 OR d.total<>sum(i.total)
      UNION ALL SELECT 1 FROM devoluciones_venta_items i JOIN devoluciones_venta d ON d.id=i.devolucion_id JOIN venta_detalles vd ON vd.id=i.venta_detalle_id WHERE vd.venta_id<>d.venta_id OR i.producto_id<>vd.producto_id
      UNION ALL SELECT 1 FROM devoluciones_venta_items GROUP BY devolucion_id, venta_detalle_id HAVING count(*)>1
      UNION ALL SELECT 1 FROM devoluciones_venta_items i JOIN venta_detalles vd ON vd.id=i.venta_detalle_id GROUP BY vd.id, vd.cantidad HAVING sum(i.cantidad)>vd.cantidad
      UNION ALL SELECT 1 FROM devoluciones_venta d JOIN ventas v ON v.id=d.venta_id WHERE d.metodo_reembolso='credito' AND v.condicion<>'Credito'
      UNION ALL SELECT 1 FROM devoluciones_venta d LEFT JOIN movimientos_caja m ON m.id=d.movimiento_caja_id WHERE d.metodo_reembolso='efectivo' AND (m.id IS NULL OR m.caja_id<>d.caja_id OR m.tipo<>'salida' OR m.monto<>d.total)
      UNION ALL SELECT 1 FROM devoluciones_venta WHERE movimiento_caja_id IS NOT NULL GROUP BY movimiento_caja_id HAVING count(*)>1
      UNION ALL SELECT 1 FROM ventas v JOIN (SELECT venta_id, sum(total) AS dev FROM devoluciones_venta GROUP BY venta_id) d ON d.venta_id=v.id WHERE v.estado<>'activa' OR d.dev>v.total
      UNION ALL SELECT 1 FROM ventas v WHERE v.condicion='Credito' AND v.estado='activa' AND (
        COALESCE((SELECT sum(a.monto) FROM abonos_cuentas a WHERE a.venta_id=v.id),0)
        + COALESCE((SELECT sum(d.total) FROM devoluciones_venta d WHERE d.venta_id=v.id AND d.metodo_reembolso='credito'),0)
      ) > v.total
      ${withPurchaseReturns ? `
      UNION ALL SELECT 1 FROM devoluciones_compra d LEFT JOIN devoluciones_compra_items i ON i.devolucion_id=d.id GROUP BY d.id HAVING count(i.id)=0 OR d.total<>sum(i.total)
      UNION ALL SELECT 1 FROM devoluciones_compra_items i JOIN devoluciones_compra d ON d.id=i.devolucion_id JOIN compra_detalles cd ON cd.id=i.compra_detalle_id WHERE cd.compra_id<>d.compra_id OR i.producto_id<>cd.producto_id
      UNION ALL SELECT 1 FROM devoluciones_compra_items GROUP BY devolucion_id, compra_detalle_id HAVING count(*)>1
      UNION ALL SELECT 1 FROM devoluciones_compra_items i JOIN compra_detalles cd ON cd.id=i.compra_detalle_id GROUP BY cd.id, cd.cantidad HAVING sum(i.cantidad)>cd.cantidad
      UNION ALL SELECT 1 FROM devoluciones_compra d JOIN compras c ON c.id=d.compra_id WHERE d.metodo_reembolso='credito' AND c.condicion<>'Credito'
      UNION ALL SELECT 1 FROM devoluciones_compra d LEFT JOIN movimientos_caja m ON m.id=d.movimiento_caja_id WHERE d.metodo_reembolso='efectivo' AND (m.id IS NULL OR m.caja_id<>d.caja_id OR m.tipo<>'entrada' OR m.monto<>d.total)
      UNION ALL SELECT 1 FROM devoluciones_compra WHERE movimiento_caja_id IS NOT NULL GROUP BY movimiento_caja_id HAVING count(*)>1
      UNION ALL SELECT 1 FROM compras c JOIN (SELECT compra_id, sum(total) AS dev FROM devoluciones_compra GROUP BY compra_id) d ON d.compra_id=c.id WHERE c.estado<>'activa' OR d.dev>c.total
      UNION ALL SELECT 1 FROM compras c WHERE c.condicion='Credito' AND c.estado='activa' AND (
        COALESCE((SELECT sum(a.monto) FROM abonos_cuentas a WHERE a.compra_id=c.id),0)
        + COALESCE((SELECT sum(d.total) FROM devoluciones_compra d WHERE d.compra_id=c.id AND d.metodo_reembolso='credito'),0)
      ) > c.total` : ''}
      LIMIT 1`);
    if (invalid.rowCount) fail('El respaldo contiene totales o movimientos inconsistentes.');
    await validateCashRestore(client);
    for (const table of Object.keys(tables).filter(table => table !== 'configuracion' && (table !== 'bitacora_actividad' || withAudit) && (!isHeldPurchaseTable(table) || withHeldPurchases) && (!isPurchaseReturnTable(table) || withPurchaseReturns))) await client.query(`SELECT setval(pg_get_serial_sequence('public.${table}','id'),COALESCE((SELECT max(id) FROM public.${table}),1),(SELECT count(*)>0 FROM public.${table}))`);
  }
  const databaseId = randomUUID();
  if (legacy || backup.version < 4) await client.query('SELECT pos_privado.marcar_contado_historico($1::jsonb)', [legacy ? backup : null]);
  await client.query('UPDATE pos_privado.sistema SET database_id=$1 WHERE id=1', [databaseId]);
  return { id: databaseId };
}

export async function readTrash(pool, databaseLabel = 'PostgreSQL') {
  const client = await pool.connect();
  let discardReason;
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query('SELECT pg_advisory_xact_lock_shared($1)', [maintenanceLock]);
    const version = await snapshotVersion(client, databaseLabel);
    const [productos, clientes, suplidores, formulas] = await Promise.all([
      client.query(`
        SELECT id, version, codigo, referencia, nombre, marca, categoria, ubicacion,
          stock::double precision AS stock, costo::double precision AS costo,
          precio1::double precision AS precio1, precio2::double precision AS precio2,
          actualizado_en
        FROM public.productos
        WHERE NOT activo
        ORDER BY actualizado_en DESC, id DESC
      `),
      client.query(`
        SELECT id, version, nombre, rnc, tel, correo, direccion, actualizado_en
        FROM public.clientes
        WHERE NOT activo
        ORDER BY actualizado_en DESC, id DESC
      `),
      client.query(`
        SELECT id, version, nombre, rnc, contacto, tel, correo, dias_credito, actualizado_en
        FROM public.suplidores
        WHERE NOT activo
        ORDER BY actualizado_en DESC, id DESC
      `),
      client.query(`
        SELECT id, version, nombre, factor_costo::double precision AS "factorCosto",
          recargo1::double precision AS recargo1, recargo2::double precision AS recargo2,
          recargo3::double precision AS recargo3, actualizado_en
        FROM public.formulas_precios
        WHERE NOT activo
        ORDER BY actualizado_en DESC, id DESC
      `),
    ]);
    await client.query('COMMIT');
    return {
      ...version,
      productos: productos.rows.map(p => ({
        id: number(p.id), version: number(p.version), codigo: p.codigo, referencia: p.referencia || '',
        nombre: p.nombre, marca: p.marca || '', categoria: p.categoria || '', ubicacion: p.ubicacion || '',
        stock: Number(p.stock), costo: Number(p.costo), precio1: Number(p.precio1), precio2: Number(p.precio2),
        eliminadoEn: p.actualizado_en ? new Date(p.actualizado_en).toISOString() : null,
      })),
      clientes: clientes.rows.map(c => ({
        id: number(c.id), version: number(c.version), nombre: c.nombre, rnc: c.rnc || '',
        tel: c.tel || '', correo: c.correo || '', direccion: c.direccion || '',
        eliminadoEn: c.actualizado_en ? new Date(c.actualizado_en).toISOString() : null,
      })),
      suplidores: suplidores.rows.map(s => ({
        id: number(s.id), version: number(s.version), nombre: s.nombre, rnc: s.rnc || '',
        contacto: s.contacto || '', tel: s.tel || '', correo: s.correo || '',
        diasCredito: s.dias_credito === null ? null : number(s.dias_credito),
        eliminadoEn: s.actualizado_en ? new Date(s.actualizado_en).toISOString() : null,
      })),
      formulas: formulas.rows.map(f => ({
        id: number(f.id), version: number(f.version), nombre: f.nombre,
        factorCosto: Number(f.factorCosto), recargo1: Number(f.recargo1), recargo2: Number(f.recargo2), recargo3: Number(f.recargo3),
        eliminadoEn: f.actualizado_en ? new Date(f.actualizado_en).toISOString() : null,
      })),
    };
  } catch (error) {
    discardReason = await rollbackFailure(client);
    throw error;
  } finally {
    client.release(discardReason);
  }
}

async function restoreProductOperation(client, productId, body, occurredAt = null) {
  for (const key of Object.keys(body)) {
    if (!['databaseId', 'version'].includes(key)) fail('El formulario contiene campos no admitidos.');
  }
  const version = id(body.version, 'la versión');
  const existingCode = (await client.query('SELECT codigo FROM productos WHERE id=$1', [productId])).rows[0]?.codigo;
  if (existingCode) {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['producto:' + existingCode.toLowerCase()]);
  }
  const previous = (await client.query('SELECT id, codigo, activo, version FROM productos WHERE id=$1 FOR UPDATE', [productId])).rows[0];
  if (!previous) fail('No se encontró el artículo en la papelera.', 404);
  if (previous.activo) fail('Este artículo ya está activo en el inventario.', 409);
  if (number(previous.version) !== version) fail('El artículo cambió. Actualiza la papelera antes de restaurar.', 409);
  const clash = (await client.query(
    `SELECT p.codigo, p.nombre
     FROM productos_codigos pc
     JOIN productos p ON p.id = pc.producto_id
     WHERE lower(pc.codigo) = lower($1) AND p.activo AND pc.producto_id <> $2
     LIMIT 1`,
    [previous.codigo, productId],
  )).rows[0];
  if (clash) {
    fail(`No se puede restaurar: el código «${previous.codigo}» ahora está asignado como código alternativo de «${clash.codigo} · ${clash.nombre}».`, 409);
  }
  const updated = (await client.query(
    'UPDATE productos SET activo=true, version=version+1, actualizado_en=COALESCE($2::timestamptz, now()) WHERE id=$1 RETURNING version',
    [productId, occurredAt ?? null],
  )).rows[0];
  return { id: productId, version: number(updated.version) };
}

async function execute(client, method, path, body, actor, occurredAt, context) {
  if (method === 'POST' && ['/api/caja/abrir','/api/caja/cerrar','/api/caja/movimiento'].includes(path)) return cashOperation(client, path, body, actor, occurredAt);
  const voidMatch = path.match(/^\/api\/ventas\/(\d+)\/anular$/);
  if (method === 'POST' && voidMatch) return voidSale(client, id(Number(voidMatch[1]), 'la factura'), body, actor, occurredAt, context);
  const returnMatch = path.match(/^\/api\/ventas\/(\d+)\/devolver$/);
  if (method === 'POST' && returnMatch) return returnSaleItems(client, id(Number(returnMatch[1]), 'la factura'), body, actor, occurredAt, context);
  const voidPurchaseMatch = path.match(/^\/api\/compras\/(\d+)\/anular$/);
  if (method === 'POST' && voidPurchaseMatch) return voidPurchase(client, id(Number(voidPurchaseMatch[1]), 'la compra'), body, actor, occurredAt, context);
  const returnPurchaseMatch = path.match(/^\/api\/compras\/(\d+)\/devolver$/);
  if (method === 'POST' && returnPurchaseMatch) return returnPurchaseItems(client, id(Number(returnPurchaseMatch[1]), 'la compra'), body, actor, occurredAt, context);
  if (method === 'POST' && path === '/api/taller') return openWorkshopAccount(client, body, actor, occurredAt, context);
  const workshopMatch = path.match(/^\/api\/taller\/(\d+)\/(despachar|devolver|cancelar|facturar)$/);
  if (method === 'POST' && workshopMatch) {
    const accountId = id(Number(workshopMatch[1]), 'la cuenta de taller');
    if (workshopMatch[2] === 'despachar') return dispatchWorkshopItems(client, accountId, body, actor, occurredAt, context);
    if (workshopMatch[2] === 'devolver') return returnWorkshopItem(client, accountId, body, actor, occurredAt, context);
    if (workshopMatch[2] === 'cancelar') return cancelWorkshopAccount(client, accountId, body, actor, occurredAt, context);
    return billWorkshopAccount(client, accountId, body, actor, occurredAt, context.allowNcf !== false, context.customerCreditPolicy ?? null);
  }
  if (method === 'POST' && path === '/api/cuentas/cobros') return accountPayment(client, 'cobro', body, actor, occurredAt);
  if (method === 'POST' && path === '/api/cuentas/pagos') return accountPayment(client, 'pago', body, actor, occurredAt);
  if (method === 'PUT' && path === '/api/ncf') return ncfSequenceOperation(client, body);
  const productRestoreMatch = path.match(/^\/api\/productos\/(\d+)\/restaurar$/);
  if (method === 'POST' && productRestoreMatch) return restoreProductOperation(client, id(Number(productRestoreMatch[1]), 'el artículo'), body, occurredAt);
  const contactRestoreMatch = path.match(/^\/api\/(clientes|suplidores|formulas)\/(\d+)\/restaurar$/);
  if (method === 'POST' && contactRestoreMatch) return restoreContactOperation(client, contactRestoreMatch[1], id(Number(contactRestoreMatch[2])), body, occurredAt);
  const productMatch = path.match(/^\/api\/productos\/(\d+)$/);
  if ((path === '/api/productos' && method === 'POST') || (productMatch && ['PUT', 'DELETE'].includes(method))) return productOperation(client, method, productMatch ? id(Number(productMatch[1])) : null, body, occurredAt, actor, context);
  const contactMatch = path.match(/^\/api\/(clientes|suplidores|formulas)(?:\/(\d+))?$/);
  if (contactMatch && (contactMatch[2] ? ['PUT', 'DELETE'].includes(method) : method === 'POST'))
    return contactOperation(client, contactMatch[1], method, contactMatch[2] ? id(Number(contactMatch[2])) : null, body, actor, context);
  const reminderMatch = path.match(/^\/api\/recordatorios(?:\/(\d+))?$/);
  if (reminderMatch && (reminderMatch[1] ? ['PUT', 'DELETE'].includes(method) : method === 'POST'))
    return reminderOperation(client, method, reminderMatch[1] ? id(Number(reminderMatch[1])) : null, body, actor, occurredAt);
  const heldMatch = path.match(/^\/api\/espera(?:\/(\d+))?$/);
  if (heldMatch && (heldMatch[1] ? ['PUT', 'DELETE'].includes(method) : method === 'POST'))
    return heldSaleOperation(client, method, heldMatch[1] ? id(Number(heldMatch[1])) : null, body, actor, occurredAt);
  const heldPurchaseMatch = path.match(/^\/api\/compras-espera(?:\/(\d+))?$/);
  if (heldPurchaseMatch && (heldPurchaseMatch[1] ? ['PUT', 'DELETE'].includes(method) : method === 'POST'))
    return heldPurchaseOperation(client, method, heldPurchaseMatch[1] ? id(Number(heldPurchaseMatch[1])) : null, body, actor, occurredAt, context);
  if (method === 'PUT' && path === '/api/configuracion') return settingsOperation(client, body, actor);
  if (method === 'POST' && path === '/api/ventas') return sale(client, body, occurredAt, context.allowNcf !== false, actor, context.customerCreditPolicy ?? null, context);
  if (method === 'POST' && path === '/api/compras') return purchase(client, body, occurredAt, context);
  if (method === 'POST' && path === '/api/restore') return restore(client, body, context);
  fail('Ruta de operación no encontrada.', 404);
}
// Context is supplied only by trusted in-process callers; ordinary HTTP bodies never set it.
export async function writeOperation(pool, method, path, body, key, databaseLabel, actor = { id: 'local', name: 'Usuario local' }, context = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !uuid.test(body.databaseId) || !uuid.test(key || '')) fail('Se requiere databaseId e Idempotency-Key UUID válidos.');
  if (context.occurredAt !== undefined && (typeof context.occurredAt !== 'string' ||
      !Number.isFinite(Date.parse(context.occurredAt)) || new Date(context.occurredAt).toISOString() !== context.occurredAt)) fail('La fecha de la operación no es válida.');
  const type = context.requestType ?? method + ' ' + path;
  const fingerprint = createHash('sha256').update(canonical(context.fingerprintPayload ??
    (context.occurredAt ? { body, occurredAt: context.occurredAt } : body))).digest('hex');
  const client = await pool.connect();
  let executingNewOperation = false;
  let discardReason;
  let pendingAuditFailure = null;
  let caughtError = null;
  try {
    await client.query('BEGIN');
    await client.query(`SELECT ${path === '/api/restore' ? 'pg_advisory_xact_lock' : 'pg_advisory_xact_lock_shared'}($1)`, [maintenanceLock]);
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['solicitud:' + key]);
    const system = (await client.query('SELECT database_id FROM pos_privado.sistema WHERE id=1')).rows[0];
    const previous = (await client.query('SELECT tipo,huella,resultado FROM pos_privado.solicitudes WHERE clave=$1', [key])).rows[0];
    let result, metadata, newRevision = null, priorMovementId = null, auditRow = null;
    if (previous) {
      if (previous.tipo !== type || previous.huella !== fingerprint) {
        const conflict = new OperationError('Esta clave ya se usó para otra operación.', 409);
        if (body.databaseId === system.database_id) {
          conflict.rejection = { operationId: key, databaseId: body.databaseId, method, path };
        }
        throw conflict;
      }
      // Ordinary writes hold this row through COMMIT. A replay must likewise
      // freeze committed revisions while reading the multi-table response.
      const replaySystem = (await client.query('SELECT database_id FROM pos_privado.sistema WHERE id=1 FOR SHARE')).rows[0];
      if (previous.resultado.databaseId !== replaySystem.database_id) fail('La base fue restaurada. Actualiza antes de continuar.', 409);
      result = previous.resultado.result;
      metadata = previous.resultado.metadata;
    } else {
      if (body.databaseId !== system.database_id) fail('La base cambió. Actualiza los datos antes de guardar.', 409);
      if (Number.isSafeInteger(context.deltaBaseRevision) && !context.versionOnly && !context.represent &&
          (path === '/api/ventas' || path === '/api/compras' || /^\/api\/ventas\/\d+\/(anular|devolver)$/.test(path) || /^\/api\/compras\/\d+\/(anular|devolver)$/.test(path) || /^\/api\/productos(?:\/\d+)?$/.test(path) ||
           (method === 'DELETE' && /^\/api\/compras-espera\/\d+$/.test(path)) ||
           path === '/api/taller' || /^\/api\/taller\/\d+\/(despachar|devolver|cancelar)$/.test(path))) {
        priorMovementId = Number((await client.query('SELECT COALESCE(max(id),0) AS id FROM public.movimientos_inventario')).rows[0].id);
      }
      // Only this call can reject a new operation after the guarded key miss.
      executingNewOperation = true;
      await context.beforeExecute?.(client);
      const execContext = { ...context, auditMeta: null };
      result = await execute(client, method, path, body, actor, context.occurredAt, execContext);
      if (path !== '/api/restore') {
        const auditSpec = await buildAuditForOperation(client, method, path, body, result, actor, execContext.auditMeta);
        if (auditSpec) auditRow = await recordAuditEvent(client, auditSpec, context.occurredAt ?? null);
      }
      metadata = await context.afterExecute?.(client, result);
      executingNewOperation = false;
      const updated = (await client.query('UPDATE pos_privado.sistema SET revision=revision+1 WHERE id=1 RETURNING database_id, revision')).rows[0];
      newRevision = number(updated.revision);
      await client.query('INSERT INTO pos_privado.solicitudes(clave,tipo,huella,resultado) VALUES($1,$2,$3,$4)', [key, type, fingerprint, { result, databaseId: updated.database_id, ...(metadata && { metadata }) }]);
    }
    let payload;
    if (context.versionOnly) {
      payload = await snapshotVersion(client, databaseLabel);
    } else if (!previous && !context.represent && Number.isSafeInteger(context.deltaBaseRevision) && newRevision === context.deltaBaseRevision + 1) {
      let deltaPayload = null;
      await client.query('SAVEPOINT felix_delta');
      try {
        deltaPayload = await buildDelta(client, method, path, body, result, databaseLabel, context.deltaBaseRevision, priorMovementId, auditRow, context.customerCreditPolicy ?? null);
        await client.query('RELEASE SAVEPOINT felix_delta');
      } catch {
        await client.query('ROLLBACK TO SAVEPOINT felix_delta');
        await client.query('RELEASE SAVEPOINT felix_delta');
        deltaPayload = null;
      }
      payload = deltaPayload ?? await snapshot(client, databaseLabel, { compact: Boolean(context.compact), customerCreditPolicy: context.customerCreditPolicy ?? null });
    } else {
      payload = await snapshot(client, databaseLabel, { compact: Boolean(context.compact), customerCreditPolicy: context.customerCreditPolicy ?? null });
    }
    let response = { ...payload, result };
    if (context.represent) response = await context.represent(client, response, metadata, Boolean(previous));
    await client.query('COMMIT');
    return { ...response, confirmation: { operationId: key, databaseId: body.databaseId, method, path, replayed: Boolean(previous) } };
  } catch (cause) {
    discardReason = await rollbackFailure(client);
    if (cause?.auditFailure) pendingAuditFailure = cause.auditFailure;
    if (['40P01', '40001'].includes(cause.code)) {
      caughtError = new OperationError('Otra caja está usando estos datos. Reintenta la misma operación.', 409, cause);
    } else {
      let error = cause;
      if (!cause.status && ['23502', '23503', '23514', '22003', '22023', '22P02', '22007', '22008', 'P0001'].includes(cause.code)) {
        error = new OperationError('Los datos no cumplen las reglas de integridad. Revisa el formulario o respaldo.', 400, cause);
      } else if (cause.code === '23505') {
        error = new OperationError('Ya existe un registro con ese código o número de factura.', 409, cause);
      }
      if (!discardReason && executingNewOperation && error instanceof OperationError && error.status >= 400 && error.status < 500) {
        error.rejection = { operationId: key, databaseId: body.databaseId, method, path };
      }
      caughtError = error;
    }
  } finally { client.release(discardReason); }
  if (pendingAuditFailure) {
    await recordAuditFailureStandalone(pool, pendingAuditFailure);
  }
  throw caughtError;
}
