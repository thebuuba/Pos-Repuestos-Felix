import { pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';
import { OperationError, fail } from './operation-fields.js';
import { normalizeRole } from './roles.js';
import { formatCashBreakdown, formatOptionalOpeningBillsDetalle, normalizeCashBreakdown } from './cash-operations.js';
import { formatCustomerCreditDetalle, formatThemeColorDetalle } from './contact-operations.js';

const PIN_PATTERN = /^\d{4,8}$/;
const PBKDF2_ITERATIONS = 60000;
const PBKDF2_KEYLEN = 32;

export function validatePinFormat(raw, label = 'el PIN de autorización') {
  if (typeof raw !== 'string' || !PIN_PATTERN.test(raw.trim())) {
    fail(`Revisa ${label}: usa entre 4 y 8 dígitos numéricos (ej. 4 dígitos).`);
  }
  return raw.trim();
}

export function hashEditPin(rawPin) {
  const pin = validatePinFormat(rawPin);
  const salt = randomBytes(16).toString('hex');
  const digest = pbkdf2Sync(pin, salt, PBKDF2_ITERATIONS, PBKDF2_KEYLEN, 'sha256').toString('hex');
  return `v1:${salt}:${digest}`;
}

export function verifyEditPin(rawPin, storedHash) {
  if (typeof rawPin !== 'string' || typeof storedHash !== 'string' || !storedHash) return false;
  const clean = rawPin.trim();
  if (!PIN_PATTERN.test(clean)) return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'v1' || !/^[0-9a-f]{32}$/.test(parts[1]) || !/^[0-9a-f]{64}$/.test(parts[2])) {
    return false;
  }
  const digest = pbkdf2Sync(clean, parts[1], PBKDF2_ITERATIONS, PBKDF2_KEYLEN, 'sha256');
  const expected = Buffer.from(parts[2], 'hex');
  return digest.length === expected.length && timingSafeEqual(digest, expected);
}

export function extractInlineStockPin(rawStock, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return null;
  if (typeof rawStock !== 'string' && typeof rawStock !== 'number') return null;
  const raw = String(rawStock).trim();
  if (!/^\d{5,16}$/.test(raw)) return null;
  const maxPinLen = Math.min(8, raw.length - 1);
  for (let pinLen = 4; pinLen <= maxPinLen; pinLen += 1) {
    const pinCandidate = raw.slice(-pinLen);
    const qtyPart = raw.slice(0, -pinLen);
    const qtyNumber = Number(qtyPart);
    if (!Number.isSafeInteger(qtyNumber) || qtyNumber < 0 || qtyNumber > 2147483647) continue;
    if (verifyEditPin(pinCandidate, storedHash)) {
      return {
        stock: String(qtyNumber),
        pin: pinCandidate,
      };
    }
  }
  return null;
}

export async function hasPinColumn(client) {
  const row = (await client.query(`
    SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='configuracion' AND column_name='pin_edicion_hash'
    LIMIT 1
  `)).rows[0];
  return Boolean(row);
}

export async function hasAuditTable(client) {
  const row = (await client.query(`
    SELECT 1 FROM information_schema.tables
    WHERE table_schema='public' AND table_name='bitacora_actividad'
    LIMIT 1
  `)).rows[0];
  return Boolean(row);
}

export async function readConfiguredPinHash(client) {
  if (!(await hasPinColumn(client))) return '';
  const row = (await client.query('SELECT pin_edicion_hash FROM public.configuracion WHERE id=1 FOR SHARE')).rows[0];
  return typeof row?.pin_edicion_hash === 'string' ? row.pin_edicion_hash : '';
}

export async function requireEditPinIfActive(client, pinCandidate, actor, failureContext) {
  const hash = await readConfiguredPinHash(client);
  if (!hash) return { required: false, verified: false };
  const raw = typeof pinCandidate === 'string' ? pinCandidate.trim() : '';
  if (!raw) {
    const err = new OperationError('Ingresa el PIN de autorización del dueño para guardar cambios en un artículo existente.', 403);
    err.code = 'PIN_REQUIRED';
    throw err;
  }
  if (!verifyEditPin(raw, hash)) {
    const err = new OperationError('PIN de autorización incorrecto. No se guardaron los cambios.', 403);
    err.code = 'PIN_INVALID';
    err.auditFailure = {
      actor,
      modulo: failureContext?.modulo || 'inventario',
      accion: 'pin_fallido',
      severidad: 'alerta',
      entidad: failureContext?.entidad || 'producto',
      entidadId: failureContext?.entidadId ?? null,
      resumen: failureContext?.resumen || 'Intento fallido con PIN incorrecto',
      detalle: failureContext?.detalle || 'El PIN ingresado no coincide con la clave configurada.',
    };
    throw err;
  }
  return { required: true, verified: true };
}

function fmtMoney4(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value ?? '');
  return `RD$ ${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtQty(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value ?? '');
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, '');
}

export function diffProductChanges(previous, next, prevAltCodes = [], nextAltCodes = null, adjustmentReason = '') {
  const changes = [];
  if (previous.codigo !== next.codigo) changes.push(`Código: ${previous.codigo} → ${next.codigo}`);
  if (previous.nombre !== next.nombre) changes.push(`Nombre: «${previous.nombre}» → «${next.nombre}»`);
  if ((previous.referencia || '') !== (next.referencia || '')) {
    changes.push(`Ref.: ${previous.referencia || '—'} → ${next.referencia || '—'}`);
  }
  if ((previous.marca || '') !== (next.marca || '')) {
    changes.push(`Marca: ${previous.marca || '—'} → ${next.marca || '—'}`);
  }
  if ((previous.categoria || '') !== (next.categoria || '')) {
    changes.push(`Categoría: ${previous.categoria || '—'} → ${next.categoria || '—'}`);
  }
  if ((previous.ubicacion || '') !== (next.ubicacion || '')) {
    changes.push(`Ubicación: ${previous.ubicacion || '—'} → ${next.ubicacion || '—'}`);
  }
  if (String(previous.costo) !== String(next.costo)) {
    changes.push(`Costo: ${fmtMoney4(previous.costo)} → ${fmtMoney4(next.costo)}`);
  }
  if (String(previous.precio1) !== String(next.precio1)) {
    changes.push(`Detalle (P1): ${fmtMoney4(previous.precio1)} → ${fmtMoney4(next.precio1)}`);
  }
  if (String(previous.precio2) !== String(next.precio2)) {
    changes.push(`P/Mayor (P2): ${fmtMoney4(previous.precio2)} → ${fmtMoney4(next.precio2)}`);
  }
  if (String(previous.precio3) !== String(next.precio3)) {
    changes.push(`P3: ${fmtMoney4(previous.precio3)} → ${fmtMoney4(next.precio3)}`);
  }
  if (Number(previous.stock) !== Number(next.stock)) {
    changes.push(`Existencia: ${fmtQty(previous.stock)} → ${fmtQty(next.stock)}`);
  }
  if (Number(previous.stock_minimo) !== Number(next.stock_minimo)) {
    changes.push(`Mínimo: ${fmtQty(previous.stock_minimo)} → ${fmtQty(next.stock_minimo)}`);
  }
  if (Boolean(previous.gravado) !== Boolean(next.gravado)) {
    changes.push(`ITBIS: ${previous.gravado ? 'Gravado' : 'Exento'} → ${next.gravado ? 'Gravado' : 'Exento'}`);
  }
  if (Array.isArray(nextAltCodes)) {
    const a = [...prevAltCodes].sort().join(', ');
    const b = [...nextAltCodes].sort().join(', ');
    if (a !== b) changes.push(`Cód. alternativos: [${a || 'ninguno'}] → [${b || 'ninguno'}]`);
  }
  if (adjustmentReason) {
    changes.push(`Motivo: ${adjustmentReason}`);
  }
  return {
    hasChanges: changes.length > 0,
    summaryText: changes.join(' · ').slice(0, 1950),
    hasSensitiveChange:
      previous.codigo !== next.codigo ||
      String(previous.costo) !== String(next.costo) ||
      String(previous.precio1) !== String(next.precio1) ||
      String(previous.precio2) !== String(next.precio2) ||
      Number(previous.stock) !== Number(next.stock),
  };
}

export function presentAuditRow(row) {
  return {
    id: Number(row.id),
    usuarioId: row.usuario_id || '',
    usuarioNombre: row.usuario_nombre || 'Sistema',
    usuarioRol: row.usuario_rol || 'dueno',
    modulo: row.modulo,
    accion: row.accion,
    severidad: row.severidad || 'info',
    entidad: row.entidad || '',
    entidadId: row.entidad_id == null ? null : Number(row.entidad_id),
    resumen: row.resumen,
    detalle: row.detalle || '',
    creadoEn: row.creado_en instanceof Date ? row.creado_en.toISOString() : row.creado_en,
  };
}

export async function recordAuditEvent(client, event, occurredAt = null) {
  if (!event || !event.resumen) return null;
  if (!(await hasAuditTable(client))) return null;
  const actor = event.actor || null;
  const usuarioId = String(actor?.id ?? '').slice(0, 200);
  const usuarioNombre = String(actor?.name || actor?.username || actor?.id || 'Sistema').trim().slice(0, 200) || 'Sistema';
  const usuarioRol = actor ? normalizeRole(actor.role) : 'sistema';
  const modulo = String(event.modulo || 'sistema').trim().slice(0, 60) || 'sistema';
  const accion = String(event.accion || 'operacion').trim().slice(0, 60) || 'operacion';
  const severidad = ['info', 'aviso', 'alerta'].includes(event.severidad) ? event.severidad : 'info';
  const entidad = String(event.entidad || '').trim().slice(0, 60);
  const entidadId = Number.isSafeInteger(event.entidadId) && event.entidadId > 0 ? event.entidadId : null;
  const resumen = String(event.resumen).trim().slice(0, 500);
  const detalle = String(event.detalle || '').trim().slice(0, 2000);
  const row = (await client.query(
    `INSERT INTO public.bitacora_actividad(
      usuario_id, usuario_nombre, usuario_rol, modulo, accion, severidad, entidad, entidad_id, resumen, detalle, creado_en
    ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,COALESCE($11::timestamptz,clock_timestamp()))
    RETURNING id, usuario_id, usuario_nombre, usuario_rol, modulo, accion, severidad, entidad, entidad_id, resumen, detalle, creado_en`,
    [usuarioId, usuarioNombre, usuarioRol, modulo, accion, severidad, entidad, entidadId, resumen, detalle, occurredAt ?? null],
  )).rows[0];
  return row ? presentAuditRow(row) : null;
}

export async function recordAuditFailureStandalone(pool, failure) {
  if (!failure) return null;
  const client = await pool.connect();
  try {
    return await recordAuditEvent(client, failure, null);
  } catch {
    return null;
  } finally {
    client.release();
  }
}

function fmtSaleNum(saleId) {
  return `F-${String(saleId).padStart(6, '0')}`;
}

function fmtRd(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return `RD$ ${value ?? '0.00'}`;
  return `RD$ ${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export async function buildAuditForOperation(client, method, path, body, result, actor, auditMeta = null) {
  const base = { actor };
  if (method === 'POST' && path === '/api/ventas') {
    const saleId = result?.id;
    const row = saleId
      ? (await client.query('SELECT cliente_nombre, condicion, metodo_pago, total::text AS total, descuento::text AS descuento FROM public.ventas WHERE id=$1', [saleId])).rows[0]
      : null;
    const hasCustomPrice = Array.isArray(body.items) && body.items.some(i => i.precioUnitario !== undefined && i.precioUnitario !== null);
    const hasCatalogUpdate = Array.isArray(body.items) && body.items.some(i => i.actualizarPrecioCatalogo === true);
    const parts = [
      `${body.items?.length ?? 0} ${(body.items?.length ?? 0) === 1 ? 'línea' : 'líneas'}`,
      row?.condicion === 'Credito' ? 'Crédito (15 días)' : (row?.metodo_pago || body.metodoPago || 'contado'),
    ];
    if (body.abonoInicial) parts.push(`Abono inicial ${fmtRd(body.abonoInicial)} (${body.metodoAbono})`);
    if (row && Number(row.descuento) > 0) parts.push(`Descuento ${fmtRd(row.descuento)}`);
    if (hasCatalogUpdate) parts.push('Actualizó precio en catálogo (PIN verificado)');
    else if (hasCustomPrice) parts.push('Con precio editado manualmente');
    return {
      ...base,
      modulo: 'ventas',
      accion: 'venta',
      severidad: hasCatalogUpdate || hasCustomPrice ? 'aviso' : 'info',
      entidad: 'venta',
      entidadId: saleId ?? null,
      resumen: `Facturó ${fmtSaleNum(saleId)} a ${row?.cliente_nombre || 'Cliente'} (${fmtRd(row?.total)})`,
      detalle: parts.join(' · '),
    };
  }
  if (method === 'POST' && /^\/api\/ventas\/\d+\/anular$/.test(path)) {
    return {
      ...base,
      modulo: 'ventas',
      accion: 'anular_venta',
      severidad: 'alerta',
      entidad: 'venta',
      entidadId: result?.id ?? null,
      resumen: `Anuló factura ${fmtSaleNum(result?.id)}`,
      detalle: body.motivo ? `Motivo: ${body.motivo}` : '',
    };
  }
  if (method === 'POST' && /^\/api\/ventas\/\d+\/devolver$/.test(path)) {
    const saleId = result?.ventaId ?? Number(path.split('/')[3]);
    return {
      ...base,
      modulo: 'ventas',
      accion: 'devolucion_venta',
      severidad: 'aviso',
      entidad: 'venta',
      entidadId: saleId || null,
      resumen: `Registró devolución en ${fmtSaleNum(saleId)}`,
      detalle: `Reembolso: ${body.metodoReembolso || '—'}${body.motivo ? ` · Motivo: ${body.motivo}` : ''}`,
    };
  }
  if (method === 'POST' && path === '/api/compras') {
    const row = result?.id
      ? (await client.query('SELECT suplidor_nombre, numero, condicion, total::text AS total FROM public.compras WHERE id=$1', [result.id])).rows[0]
      : null;
    return {
      ...base,
      modulo: 'compras',
      accion: 'compra',
      severidad: 'info',
      entidad: 'compra',
      entidadId: result?.id ?? null,
      resumen: `Registró compra ${row?.numero || body.numero || ''} (${fmtRd(row?.total)})`,
      detalle: `${row?.suplidor_nombre || 'Suplidor'} · ${body.items?.length ?? 0} líneas · ${row?.condicion || body.condicion || 'Contado'}`,
    };
  }
  if (method === 'POST' && /^\/api\/compras\/\d+\/anular$/.test(path)) {
    return {
      ...base,
      modulo: 'compras',
      accion: 'anular_compra',
      severidad: 'alerta',
      entidad: 'compra',
      entidadId: result?.id ?? null,
      resumen: `Anuló compra #${result?.id}`,
      detalle: body.motivo ? `Motivo: ${body.motivo}` : '',
    };
  }
  if (method === 'POST' && path === '/api/productos') {
    return {
      ...base,
      modulo: 'inventario',
      accion: 'crear_producto',
      severidad: 'info',
      entidad: 'producto',
      entidadId: result?.id ?? null,
      resumen: `Creó artículo ${body.codigo} · ${body.nombre}`,
      detalle: `Existencia inicial: ${body.stock} · Costo: ${fmtRd(body.costo)} · P1: ${fmtRd(body.precio1)}`,
    };
  }
  if (method === 'PUT' && /^\/api\/productos\/\d+$/.test(path)) {
    const pinNote = auditMeta?.pinVerified ? ' · PIN verificado' : '';
    return {
      ...base,
      modulo: 'inventario',
      accion: 'editar_producto',
      severidad: auditMeta?.hasSensitiveChange ? 'aviso' : 'info',
      entidad: 'producto',
      entidadId: result?.id ?? null,
      resumen: `Editó artículo ${auditMeta?.code ?? body.codigo} · ${auditMeta?.name ?? body.nombre}`,
      detalle: (auditMeta?.summaryText || 'Sin cambios en campos principales') + pinNote,
    };
  }
  if (method === 'DELETE' && /^\/api\/productos\/\d+$/.test(path)) {
    const pinNote = auditMeta?.pinVerified ? ' · PIN verificado' : '';
    return {
      ...base,
      modulo: 'inventario',
      accion: 'eliminar_producto',
      severidad: 'alerta',
      entidad: 'producto',
      entidadId: result?.id ?? null,
      resumen: `Eliminó artículo ${auditMeta?.code ?? ''} · ${auditMeta?.name ?? `#${result?.id}`}`.trim(),
      detalle: `Enviado a Papelera${pinNote}`,
    };
  }
  if (method === 'POST' && /^\/api\/productos\/\d+\/restaurar$/.test(path)) {
    const p = result?.id ? (await client.query('SELECT codigo, nombre FROM public.productos WHERE id=$1', [result.id])).rows[0] : null;
    return {
      ...base,
      modulo: 'inventario',
      accion: 'restaurar_producto',
      severidad: 'aviso',
      entidad: 'producto',
      entidadId: result?.id ?? null,
      resumen: `Restauró artículo ${p ? `${p.codigo} · ${p.nombre}` : `#${result?.id}`}`,
      detalle: 'Recuperado desde Papelera',
    };
  }
  if (method === 'POST' && /^\/api\/compras\/\d+\/devolver$/.test(path)) {
    const purchaseId = Number(path.split('/')[3]);
    return {
      ...base,
      modulo: 'compras',
      accion: 'devolucion_compra',
      severidad: 'aviso',
      entidad: 'compra',
      entidadId: Number.isSafeInteger(purchaseId) ? purchaseId : null,
      resumen: `Devolvió piezas al suplidor en compra #${purchaseId} (${fmtRd(result?.total)})`,
      detalle: `Método: ${body.metodoReembolso || '—'}${body.motivo ? ` · ${body.motivo}` : ''}`,
    };
  }
  if (method === 'POST' && path === '/api/cuentas/cobros') {
    const isBatch = Array.isArray(body.documentos) && body.documentos.length > 1;
    const firstId = Array.isArray(body.documentos) ? Number(body.documentos[0]?.ventaId) : Number(body.ventaId);
    const totalAmt = result?.totalMonto ?? body.monto;
    const adjNote = result?.ajusteCentavos ? ` · Aj. centavos ${result.ajusteCentavos > 0 ? '+' : ''}${result.ajusteCentavos.toFixed(2)}` : '';
    return {
      ...base,
      modulo: 'cuentas',
      accion: 'cobro_cxc',
      severidad: 'info',
      entidad: 'venta',
      entidadId: firstId || null,
      resumen: isBatch
        ? `Cobró ${body.documentos.length} facturas (${fmtRd(totalAmt)})`
        : `Cobró ${fmtRd(totalAmt)} en ${fmtSaleNum(firstId)}`,
      detalle: `Método: ${body.metodoPago || '—'}${body.referencia ? ` · Ref. ${body.referencia}` : ''}${body.nota ? ` · ${body.nota}` : ''}${adjNote}`,
    };
  }
  if (method === 'POST' && path === '/api/cuentas/pagos') {
    const isBatch = Array.isArray(body.documentos) && body.documentos.length > 1;
    const firstId = Array.isArray(body.documentos) ? Number(body.documentos[0]?.compraId) : Number(body.compraId);
    const totalAmt = result?.totalMonto ?? body.monto;
    const adjNote = result?.ajusteCentavos ? ` · Aj. centavos ${result.ajusteCentavos > 0 ? '+' : ''}${result.ajusteCentavos.toFixed(2)}` : '';
    return {
      ...base,
      modulo: 'cuentas',
      accion: 'pago_cxp',
      severidad: 'info',
      entidad: 'compra',
      entidadId: firstId || null,
      resumen: isBatch
        ? `Pagó ${body.documentos.length} compras a suplidor (${fmtRd(totalAmt)})`
        : `Pagó ${fmtRd(totalAmt)} a suplidor (compra #${firstId})`,
      detalle: `Método: ${body.metodoPago || '—'}${body.referencia ? ` · Ref. ${body.referencia}` : ''}${body.nota ? ` · ${body.nota}` : ''}${adjNote}`,
    };
  }
  if (method === 'POST' && path === '/api/caja/abrir') {
    const parts = [];
    if (body.nota) parts.push(String(body.nota));
    if (body.desglose && typeof body.desglose === 'object') {
      try {
        const clean = normalizeCashBreakdown(body.desglose);
        if (clean) parts.push(`Desglose: ${formatCashBreakdown(clean)}`);
      } catch {
        /* Ignorar desglose mal formado en bitácora. */
      }
    }
    return {
      ...base,
      modulo: 'caja',
      accion: 'abrir_caja',
      severidad: 'info',
      entidad: 'caja',
      entidadId: result?.id ?? null,
      resumen: `Abrió caja con fondo ${fmtRd(body.monto)}`,
      detalle: parts.join(' · '),
    };
  }
  if (method === 'POST' && path === '/api/caja/cerrar') {
    const diff = Number(result?.counted ?? 0) - Number(result?.expected ?? 0);
    const hasDiff = Math.abs(diff) >= 0.01;
    const parts = [
      `Esperado: ${fmtRd(result?.expected)}`,
      hasDiff ? `Diferencia: ${diff > 0 ? '+' : ''}${fmtRd(diff)}` : 'Cuadre exacto',
    ];
    if (body.desglose && typeof body.desglose === 'object') {
      try {
        const clean = normalizeCashBreakdown(body.desglose);
        if (clean) parts.push(`Desglose: ${formatCashBreakdown(clean)}`);
      } catch {
        /* Ignorar desglose mal formado en bitácora. */
      }
    }
    return {
      ...base,
      modulo: 'caja',
      accion: 'cerrar_caja',
      severidad: hasDiff ? 'aviso' : 'info',
      entidad: 'caja',
      entidadId: result?.id ?? null,
      resumen: `Cerró caja (contado ${fmtRd(result?.counted)})`,
      detalle: parts.join(' · '),
    };
  }
  if (method === 'POST' && path === '/api/caja/movimiento') {
    const isOut = body.tipo === 'salida';
    return {
      ...base,
      modulo: 'caja',
      accion: isOut ? 'salida_caja' : 'entrada_caja',
      severidad: isOut ? 'aviso' : 'info',
      entidad: 'caja',
      entidadId: Number(body.cajaId) || null,
      resumen: `${isOut ? 'Salida' : 'Entrada'} de caja: ${fmtRd(body.monto)}`,
      detalle: body.concepto ? String(body.concepto) : '',
    };
  }
  if (method === 'PUT' && path === '/api/configuracion') {
    const pinMap = {
      enabled: { resumen: 'Activó el PIN de edición de artículos', severidad: 'info', detalle: '' },
      changed: { resumen: 'Cambió el PIN de edición de artículos', severidad: 'aviso', detalle: '' },
      disabled: { resumen: 'Desactivó el PIN de edición de artículos', severidad: 'alerta', detalle: 'Ya no se exige clave al modificar artículos' },
    };
    const pinAction = result?.pinAction;
    const pinInfo = pinAction ? pinMap[pinAction] : null;
    if (typeof result?.colorTema === 'string') {
      return {
        ...base,
        modulo: 'configuracion',
        accion: 'config_color_tema',
        severidad: 'info',
        entidad: 'configuracion',
        entidadId: 1,
        resumen: 'Actualizó el color principal del sistema',
        detalle: formatThemeColorDetalle(result.colorTema),
      };
    }
    if (Array.isArray(result?.billetesAperturaOpcionales)) {
      const detalle = formatOptionalOpeningBillsDetalle(result.billetesAperturaOpcionales);
      return {
        ...base,
        modulo: 'configuracion',
        accion: 'config_billetes_apertura',
        severidad: 'info',
        entidad: 'configuracion',
        entidadId: 1,
        resumen: 'Actualizó billetes opcionales al abrir caja',
        detalle,
      };
    }
    return {
      ...base,
      modulo: 'configuracion',
      accion: pinAction ? `pin_${pinAction}` : 'editar_configuracion',
      severidad: pinInfo ? pinInfo.severidad : 'aviso',
      entidad: 'configuracion',
      entidadId: 1,
      resumen: pinInfo ? pinInfo.resumen : 'Actualizó la configuración del negocio',
      detalle: pinInfo ? pinInfo.detalle : '',
    };
  }
  if (method === 'PUT' && path === '/api/ncf') {
    return {
      ...base,
      modulo: 'configuracion',
      accion: 'editar_ncf',
      severidad: 'aviso',
      entidad: 'ncf',
      entidadId: null,
      resumen: `Configuró secuencia NCF ${body.tipo}`,
      detalle: `Rango ${body.inicio}–${body.fin} · Actual: ${body.actual} · ${body.activa ? 'Activa' : 'Inactiva'}`,
    };
  }
  const heldPurchaseMatch = path.match(/^\/api\/compras-espera(?:\/(\d+))?$/);
  if (heldPurchaseMatch && ['POST', 'PUT'].includes(method) && typeof result?.advanceDetalle === 'string') {
    return {
      ...base,
      modulo: 'compras',
      accion: 'compra_espera_adelanto',
      severidad: 'info',
      entidad: 'compra_espera',
      entidadId: result.id ?? null,
      resumen: result.advanceDetalle
        ? `Guardó existencias adelantadas en compra en espera #${result.id}`
        : `Limpió existencias adelantadas en compra en espera #${result.id}`,
      detalle: result.advanceDetalle,
    };
  }
  const contactMatch = path.match(/^\/api\/(clientes|suplidores|formulas)(?:\/(\d+)(?:\/(restaurar))?)?$/);
  if (contactMatch) {
    const [, resName, , restored] = contactMatch;
    const labels = { clientes: 'cliente', suplidores: 'suplidor', formulas: 'fórmula' };
    const label = labels[resName];
    const verb = restored ? 'Restauró' : method === 'DELETE' ? 'Eliminó' : method === 'PUT' ? 'Editó' : 'Creó';
    if (resName === 'clientes' && !restored && method !== 'DELETE' && typeof result?.permiteCredito === 'boolean') {
      return {
        ...base,
        modulo: 'clientes',
        accion: 'cliente_credito',
        severidad: result.permiteCredito ? 'info' : 'aviso',
        entidad: 'cliente',
        entidadId: result?.id ?? null,
        resumen: `${verb} cliente${body.nombre ? ` «${body.nombre}»` : ` #${result?.id}`} (${result.permiteCredito ? 'crédito habilitado' : 'solo contado'})`,
        detalle: formatCustomerCreditDetalle(result.permiteCredito),
      };
    }
    return {
      ...base,
      modulo: resName === 'formulas' ? 'configuracion' : resName,
      accion: `${verb.toLowerCase()}_${label}`,
      severidad: method === 'DELETE' ? 'aviso' : 'info',
      entidad: label,
      entidadId: result?.id ?? null,
      resumen: `${verb} ${label}${body.nombre ? ` «${body.nombre}»` : ` #${result?.id}`}`,
      detalle: '',
    };
  }
  if (path.startsWith('/api/taller')) {
    const action = path.endsWith('/facturar') ? 'Facturó cuenta de taller'
      : path.endsWith('/despachar') ? 'Despachó piezas en taller'
        : path.endsWith('/devolver') ? 'Devolvió pieza en taller'
          : path.endsWith('/cancelar') ? 'Canceló cuenta de taller'
            : 'Abrió cuenta de taller';
    return {
      ...base,
      modulo: 'taller',
      accion: 'taller',
      severidad: path.endsWith('/cancelar') ? 'aviso' : 'info',
      entidad: 'taller',
      entidadId: result?.id ?? null,
      resumen: `${action}${result?.ventaId ? ` (${fmtSaleNum(result.ventaId)})` : ` #${result?.id ?? ''}`}`.trim(),
      detalle: [body.mecanico, body.vehiculo].filter(Boolean).join(' · '),
    };
  }
  if (path.startsWith('/api/espera')) {
    const verb = method === 'DELETE' ? 'Retiró venta en espera' : method === 'PUT' ? 'Actualizó venta en espera' : 'Puso venta en espera';
    return {
      ...base,
      modulo: 'ventas',
      accion: 'espera',
      severidad: 'info',
      entidad: 'espera',
      entidadId: result?.id ?? null,
      resumen: `${verb}${body.etiqueta ? `: ${body.etiqueta}` : ''}`,
      detalle: '',
    };
  }
  if (path.startsWith('/api/compras-espera')) {
    const verb = method === 'DELETE' ? 'Retiró compra en espera' : method === 'PUT' ? 'Actualizó compra en espera' : 'Puso compra en espera';
    return {
      ...base,
      modulo: 'compras',
      accion: 'compras_espera',
      severidad: 'info',
      entidad: 'compras_espera',
      entidadId: result?.id ?? null,
      resumen: `${verb}${body.etiqueta ? `: ${body.etiqueta}` : ''}`,
      detalle: '',
    };
  }
  if (path.startsWith('/api/recordatorios')) {
    const verb = method === 'DELETE' ? 'Eliminó recordatorio' : method === 'PUT' ? 'Actualizó recordatorio' : 'Creó recordatorio';
    return {
      ...base,
      modulo: 'recordatorios',
      accion: 'recordatorio',
      severidad: 'info',
      entidad: 'recordatorio',
      entidadId: result?.id ?? null,
      resumen: `${verb}${body.titulo ? `: ${body.titulo}` : ''}`,
      detalle: '',
    };
  }
  return null;
}

export async function readAuditLog(pool, filters = {}) {
  const client = await pool.connect();
  try {
    if (!(await hasAuditTable(client))) {
      return { items: [], users: [], total: 0, schemaReady: false };
    }
    const limit = Math.max(1, Math.min(200, Number(filters.limit) || 100));
    const offset = Math.max(0, Number(filters.offset) || 0);
    const clauses = [];
    const params = [];
    if (filters.module && filters.module !== 'all') {
      params.push(String(filters.module));
      clauses.push(`modulo = $${params.length}`);
    }
    if (filters.user && filters.user !== 'all') {
      params.push(String(filters.user));
      clauses.push(`usuario_nombre = $${params.length}`);
    }
    if (filters.severity && filters.severity !== 'all') {
      params.push(String(filters.severity));
      clauses.push(`severidad = $${params.length}`);
    }
    if (filters.query && String(filters.query).trim()) {
      params.push(`%${String(filters.query).trim().toLowerCase()}%`);
      clauses.push(`(lower(resumen) LIKE $${params.length} OR lower(detalle::text) LIKE $${params.length} OR lower(usuario_nombre) LIKE $${params.length})`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const countRes = await client.query(`SELECT count(*)::int AS total FROM public.bitacora_actividad ${where}`, params);
    const listRes = await client.query(
      `SELECT id, usuario_id, usuario_nombre, usuario_rol, modulo, accion, severidad, entidad, entidad_id, resumen, detalle, creado_en
       FROM public.bitacora_actividad ${where}
       ORDER BY creado_en DESC, id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );
    const usersRes = await client.query('SELECT DISTINCT usuario_nombre FROM public.bitacora_actividad ORDER BY usuario_nombre');
    return {
      items: listRes.rows.map(presentAuditRow),
      users: usersRes.rows.map(r => r.usuario_nombre),
      total: countRes.rows[0]?.total ?? 0,
      schemaReady: true,
    };
  } finally {
    client.release();
  }
}
