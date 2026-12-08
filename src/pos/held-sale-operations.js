import { decimalUnits, fail, id, quantityUnits, text } from './operation-fields.js';

const COMPROBANTES = new Set(['B01', 'B02', 'B14']);
const CONDITIONS = new Set(['contado', 'credito']);
const METHODS = new Set(['efectivo', 'tarjeta', 'transferencia', 'cheque']);
const DISCOUNT_MODES = new Set(['percent', 'amount']);
const LEVELS = new Set(['p1', 'p2', 'p3']);

const ALLOWED_FIELDS = new Set([
  'databaseId', 'version',
  'etiqueta', 'clienteId', 'comprobante', 'condicion', 'metodoPago',
  'descuentoModo', 'descuentoValor', 'items',
]);

function checkAllowedKeys(body) {
  for (const key of Object.keys(body)) {
    if (!ALLOWED_FIELDS.has(key)) fail('Campo no admitido en la venta en espera.');
  }
}

function parseLabel(value) {
  const clean = text(value, 'el nombre o referencia');
  if (clean.length > 200) fail('El nombre de la venta en espera no puede exceder 200 caracteres.');
  return clean;
}

function parseDiscountValue(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' && typeof value !== 'number') fail('El descuento de la venta en espera no es válido.');
  const clean = String(value).trim();
  if (clean.length > 40) fail('El descuento de la venta en espera no es válido.');
  if (clean !== '' && !/^\d{1,12}(?:\.\d{1,2})?$/.test(clean)) fail('El descuento de la venta en espera no es válido.');
  return clean;
}

function parseItems(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 1000) {
    fail('La venta en espera debe incluir entre 1 y 1000 artículos.');
  }
  return raw.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail('Artículo inválido en la venta en espera.');
    for (const key of Object.keys(item)) {
      if (!['productoId', 'nivelPrecio', 'cantidad'].includes(key)) fail('Campo no admitido en un artículo de venta en espera.');
    }
    const productoId = id(item.productoId, 'el artículo');
    const nivelPrecio = item.nivelPrecio ?? 'p1';
    if (!LEVELS.has(nivelPrecio)) fail('Nivel de precio inválido en la venta en espera.');
    const qtyUnits = quantityUnits(item.cantidad, 'la cantidad', 0.01);
    return { productoId, nivelPrecio, cantidad: decimalUnits(qtyUnits, 2) };
  });
}

export function presentHeldSale(row, items = []) {
  return {
    id: Number(row.id),
    version: Number(row.version),
    etiqueta: row.etiqueta,
    clienteId: row.cliente_id == null ? null : Number(row.cliente_id),
    clienteNombre: row.cliente_nombre ?? 'Cliente Contado',
    comprobante: row.comprobante ?? 'B02',
    condicion: row.condicion ?? 'contado',
    metodoPago: row.metodo_pago ?? 'efectivo',
    descuentoModo: row.descuento_modo ?? 'percent',
    descuentoValor: row.descuento_valor ?? '',
    creadoPor: row.creado_por ?? '',
    creadoEn: row.creado_en ? new Date(row.creado_en).toISOString() : null,
    actualizadoEn: row.actualizado_en ? new Date(row.actualizado_en).toISOString() : null,
    items: (items || []).map(item => ({
      id: Number(item.id),
      productoId: Number(item.producto_id ?? item.productoId),
      nivelPrecio: item.nivel_precio ?? item.nivelPrecio ?? 'p1',
      cantidad: Number(item.cantidad),
    })),
  };
}

async function resolveCustomer(client, rawCustomerId) {
  if (rawCustomerId === undefined || rawCustomerId === null || rawCustomerId === '') {
    return { clienteId: null, clienteNombre: 'Cliente Contado' };
  }
  const cid = id(rawCustomerId, 'el cliente');
  const found = (await client.query('SELECT id, nombre, activo FROM public.clientes WHERE id=$1 FOR SHARE', [cid])).rows[0];
  if (!found || !found.activo) fail('Selecciona un cliente activo válido.');
  return { clienteId: Number(found.id), clienteNombre: found.nombre };
}

async function validateProductsExist(client, items) {
  const productIds = [...new Set(items.map(i => i.productoId))];
  const existing = (await client.query('SELECT id FROM public.productos WHERE id=ANY($1::bigint[]) AND activo', [productIds])).rows;
  if (existing.length !== productIds.length) {
    fail('Uno o más artículos de la venta en espera ya no están disponibles.', 409);
  }
}

export async function heldSaleOperation(client, method, target, body, actor, occurredAt) {
  checkAllowedKeys(body);
  const actorName = typeof actor?.name === 'string' && actor.name.trim() ? actor.name.trim().slice(0, 2000) : 'Usuario local';
  const at = occurredAt ?? null;

  if (method === 'DELETE') {
    for (const key of Object.keys(body)) {
      if (!['databaseId', 'version'].includes(key)) fail('Campo no admitido al retirar la venta en espera.');
    }
    const ver = id(body.version, 'la versión');
    const updated = await client.query(
      `UPDATE public.ventas_espera
       SET activo=false, version=version+1, actualizado_en=COALESCE($3::timestamptz, clock_timestamp())
       WHERE id=$1 AND version=$2 AND activo
       RETURNING id`,
      [target, ver, at],
    );
    if (!updated.rowCount) {
      const exists = (await client.query('SELECT activo FROM public.ventas_espera WHERE id=$1', [target])).rows[0];
      if (!exists || !exists.activo) fail('Esta venta en espera ya fue facturada o retirada en otro equipo.', 404);
      fail('Esta venta en espera cambió en otro equipo. Actualiza antes de retirarla.', 409);
    }
    return { id: Number(target), deleted: true };
  }

  if (method === 'POST') {
    if (body.version !== undefined) fail('Una venta en espera nueva no debe incluir versión.');
    const items = parseItems(body.items);
    await validateProductsExist(client, items);
    const { clienteId, clienteNombre } = await resolveCustomer(client, body.clienteId);
    const etiqueta = parseLabel(body.etiqueta || clienteNombre);
    const comprobante = body.comprobante ?? 'B02';
    const condicion = body.condicion ?? 'contado';
    const metodoPago = body.metodoPago ?? 'efectivo';
    const descuentoModo = body.descuentoModo ?? 'percent';
    const descuentoValor = parseDiscountValue(body.descuentoValor);
    if (!COMPROBANTES.has(comprobante)) fail('Tipo de comprobante inválido.');
    if (!CONDITIONS.has(condicion)) fail('Condición inválida.');
    if (!METHODS.has(metodoPago)) fail('Método de pago inválido.');
    if (!DISCOUNT_MODES.has(descuentoModo)) fail('Modo de descuento inválido.');

    const header = (await client.query(
      `INSERT INTO public.ventas_espera(
        etiqueta, cliente_id, cliente_nombre, comprobante, condicion, metodo_pago,
        descuento_modo, descuento_valor, creado_por, creado_en, actualizado_en
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($10::timestamptz,clock_timestamp()),COALESCE($10::timestamptz,clock_timestamp()))
      RETURNING id`,
      [etiqueta, clienteId, clienteNombre, comprobante, condicion, metodoPago, descuentoModo, descuentoValor, actorName, at],
    )).rows[0];
    const holdId = Number(header.id);
    for (const item of items) {
      await client.query(
        `INSERT INTO public.ventas_espera_items(espera_id, producto_id, nivel_precio, cantidad)
         VALUES ($1,$2,$3,$4)`,
        [holdId, item.productoId, item.nivelPrecio, item.cantidad],
      );
    }
    return { id: holdId };
  }

  if (method === 'PUT') {
    const ver = id(body.version, 'la versión');
    const current = (await client.query('SELECT * FROM public.ventas_espera WHERE id=$1 FOR UPDATE', [target])).rows[0];
    if (!current || !current.activo) fail('Esta venta en espera ya fue facturada o retirada en otro equipo.', 404);
    if (Number(current.version) !== ver) fail('Esta venta en espera cambió en otro equipo. Actualiza antes de modificarla.', 409);

    const hasItems = Object.hasOwn(body, 'items');
    let nextItems = null;
    if (hasItems) {
      nextItems = parseItems(body.items);
      await validateProductsExist(client, nextItems);
    }
    let clienteId = current.cliente_id;
    let clienteNombre = current.cliente_nombre;
    if (Object.hasOwn(body, 'clienteId')) {
      const resolved = await resolveCustomer(client, body.clienteId);
      clienteId = resolved.clienteId;
      clienteNombre = resolved.clienteNombre;
    }
    const etiqueta = Object.hasOwn(body, 'etiqueta') ? parseLabel(body.etiqueta) : current.etiqueta;
    const comprobante = Object.hasOwn(body, 'comprobante') ? body.comprobante : current.comprobante;
    const condicion = Object.hasOwn(body, 'condicion') ? body.condicion : current.condicion;
    const metodoPago = Object.hasOwn(body, 'metodoPago') ? body.metodoPago : current.metodo_pago;
    const descuentoModo = Object.hasOwn(body, 'descuentoModo') ? body.descuentoModo : current.descuento_modo;
    const descuentoValor = Object.hasOwn(body, 'descuentoValor') ? parseDiscountValue(body.descuentoValor) : current.descuento_valor;
    if (!COMPROBANTES.has(comprobante)) fail('Tipo de comprobante inválido.');
    if (!CONDITIONS.has(condicion)) fail('Condición inválida.');
    if (!METHODS.has(metodoPago)) fail('Método de pago inválido.');
    if (!DISCOUNT_MODES.has(descuentoModo)) fail('Modo de descuento inválido.');

    await client.query(
      `UPDATE public.ventas_espera
       SET etiqueta=$2, cliente_id=$3, cliente_nombre=$4, comprobante=$5, condicion=$6,
           metodo_pago=$7, descuento_modo=$8, descuento_valor=$9,
           version=version+1, actualizado_en=COALESCE($10::timestamptz, clock_timestamp())
       WHERE id=$1`,
      [target, etiqueta, clienteId, clienteNombre, comprobante, condicion, metodoPago, descuentoModo, descuentoValor, at],
    );
    if (nextItems) {
      await client.query('DELETE FROM public.ventas_espera_items WHERE espera_id=$1', [target]);
      for (const item of nextItems) {
        await client.query(
          `INSERT INTO public.ventas_espera_items(espera_id, producto_id, nivel_precio, cantidad)
           VALUES ($1,$2,$3,$4)`,
          [target, item.productoId, item.nivelPrecio, item.cantidad],
        );
      }
    }
    return { id: Number(target) };
  }

  fail('Método no admitido para ventas en espera.', 405);
}
