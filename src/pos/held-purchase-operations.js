import { decimalUnits, fail, id, quantityUnits, text } from './operation-fields.js';

const CONDITIONS = new Set(['contado', 'credito']);
const ALLOWED_FIELDS = new Set([
  'databaseId', 'version',
  'etiqueta', 'suplidorId', 'numeroFactura', 'fechaFactura', 'condicion', 'vencimiento',
  'totalPapel', 'ajuste', 'notaAjuste', 'items',
]);
const ALLOWED_ITEM_FIELDS = new Set([
  'productoId', 'codigo', 'referencia', 'nombre', 'categoria',
  'cantidad', 'precioLista', 'precioListaAuto', 'costo', 'costoManual',
  'precio1', 'precio2', 'precio3',
]);

export async function hasHeldPurchaseTables(client) {
  const row = (await client.query(`
    SELECT 1 FROM information_schema.tables
    WHERE table_schema='public' AND table_name='compras_espera'
    LIMIT 1
  `)).rows[0];
  return Boolean(row);
}

function checkAllowedKeys(body) {
  for (const key of Object.keys(body)) {
    if (!ALLOWED_FIELDS.has(key)) fail('Campo no admitido en la compra en espera.');
  }
}

function parseLabel(value) {
  const clean = text(value, 'el nombre o referencia');
  if (clean.length > 200) fail('El nombre de la compra en espera no puede exceder 200 caracteres.');
  return clean;
}

function parseShortText(value, label, maxLen = 200) {
  if (value === undefined || value === null || value === '') return '';
  const clean = text(String(value), label, false);
  if (clean.length > maxLen) fail(`Revisa ${label}: excede ${maxLen} caracteres.`);
  return clean;
}

function parseNumericDraft(value, label, allowSigned = false) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' && typeof value !== 'number') fail(`Revisa ${label}.`);
  const clean = String(value).trim();
  if (clean.length > 40) fail(`Revisa ${label}.`);
  const pattern = allowSigned ? /^-?\d{1,12}(?:\.\d{1,4})?$/ : /^\d{1,12}(?:\.\d{1,4})?$/;
  if (clean !== '' && !pattern.test(clean)) fail(`Revisa ${label}.`);
  return clean;
}

function parseListPriceDraft(value, label) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string' && typeof value !== 'number') fail(`Revisa ${label}.`);
  const clean = String(value).trim();
  if (clean.length > 40) fail(`Revisa ${label}.`);
  const numericOrDiv = /^(?:\d{1,12}(?:\.\d{1,4})?|\d{1,12}(?:\.\d{1,4})?\s*\/\s*\d{1,10}(?:\.\d{1,2})?)$/;
  if (clean !== '' && !numericOrDiv.test(clean)) fail(`Revisa ${label}.`);
  return clean.replace(/\s*\/\s*/, '/');
}

function parseOptionalDate(value, label) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value + 'T00:00:00Z')) ||
      new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) !== value) {
    fail(`Revisa ${label}.`);
  }
  return value;
}

function parseItems(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 1000) {
    fail('La compra en espera debe incluir entre 1 y 1000 líneas.');
  }
  return raw.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) fail('Línea inválida en la compra en espera.');
    for (const key of Object.keys(item)) {
      if (!ALLOWED_ITEM_FIELDS.has(key)) fail('Campo no admitido en una línea de compra en espera.');
    }
    const productoId = item.productoId === undefined || item.productoId === null || item.productoId === ''
      ? null
      : id(item.productoId, 'el artículo');
    const qtyUnits = quantityUnits(item.cantidad, 'la cantidad', 0.01);
    return {
      productoId,
      codigo: parseShortText(item.codigo, 'el código', 200),
      referencia: parseShortText(item.referencia, 'la referencia', 200),
      nombre: parseShortText(item.nombre, 'la descripción', 2000),
      categoria: parseShortText(item.categoria, 'la categoría', 200),
      cantidad: decimalUnits(qtyUnits, 2),
      precioLista: parseListPriceDraft(item.precioLista, 'el precio de lista'),
      precioListaAuto: Boolean(item.precioListaAuto),
      costo: parseNumericDraft(item.costo, 'el costo'),
      costoManual: Boolean(item.costoManual),
      precio1: parseNumericDraft(item.precio1, 'el precio 1'),
      precio2: parseNumericDraft(item.precio2, 'el precio 2'),
      precio3: parseNumericDraft(item.precio3, 'el precio 3'),
    };
  });
}

export function presentHeldPurchase(row, items = []) {
  return {
    id: Number(row.id),
    version: Number(row.version),
    etiqueta: row.etiqueta,
    suplidorId: row.suplidor_id == null ? null : Number(row.suplidor_id),
    suplidorNombre: row.suplidor_nombre ?? '',
    numeroFactura: row.numero_factura ?? '',
    fechaFactura: row.fecha_factura ? String(row.fecha_factura).slice(0, 10) : null,
    condicion: row.condicion ?? 'credito',
    vencimiento: row.vencimiento ? String(row.vencimiento).slice(0, 10) : null,
    totalPapel: row.total_papel ?? '',
    ajuste: row.ajuste ?? '',
    notaAjuste: row.nota_ajuste ?? '',
    creadoPor: row.creado_por ?? '',
    creadoEn: row.creado_en ? new Date(row.creado_en).toISOString() : null,
    actualizadoEn: row.actualizado_en ? new Date(row.actualizado_en).toISOString() : null,
    items: (items || []).map(item => ({
      id: Number(item.id),
      productoId: item.producto_id == null && item.productoId == null ? null : Number(item.producto_id ?? item.productoId),
      codigo: item.codigo ?? '',
      referencia: item.referencia ?? '',
      nombre: item.nombre ?? '',
      categoria: item.categoria ?? '',
      cantidad: Number(item.cantidad),
      precioLista: item.precio_lista ?? item.precioLista ?? '',
      precioListaAuto: Boolean(item.precio_lista_auto ?? item.precioListaAuto),
      costo: item.costo ?? '',
      costoManual: Boolean(item.costo_manual ?? item.costoManual),
      precio1: item.precio1 ?? '',
      precio2: item.precio2 ?? '',
      precio3: item.precio3 ?? '',
    })),
  };
}

async function resolveSupplier(client, rawSupplierId) {
  if (rawSupplierId === undefined || rawSupplierId === null || rawSupplierId === '') {
    return { suplidorId: null, suplidorNombre: '' };
  }
  const sid = id(rawSupplierId, 'el suplidor');
  const found = (await client.query('SELECT id, nombre, activo FROM public.suplidores WHERE id=$1 FOR SHARE', [sid])).rows[0];
  if (!found || !found.activo) fail('Selecciona un suplidor activo válido.');
  return { suplidorId: Number(found.id), suplidorNombre: found.nombre };
}

async function validateProductsIfLinked(client, items) {
  const productIds = [...new Set(items.map(i => i.productoId).filter(pid => pid !== null))];
  if (!productIds.length) return;
  const existing = (await client.query('SELECT id FROM public.productos WHERE id=ANY($1::bigint[]) AND activo', [productIds])).rows;
  if (existing.length !== productIds.length) {
    fail('Uno o más artículos vinculados a la compra en espera ya no están disponibles.', 409);
  }
}

export async function heldPurchaseOperation(client, method, target, body, actor, occurredAt) {
  if (!(await hasHeldPurchaseTables(client))) {
    fail('Las compras en espera requieren aplicar la migración más reciente en la base de datos.', 503);
  }
  checkAllowedKeys(body);
  const actorName = typeof actor?.name === 'string' && actor.name.trim() ? actor.name.trim().slice(0, 2000) : 'Usuario local';
  const at = occurredAt ?? null;

  if (method === 'DELETE') {
    for (const key of Object.keys(body)) {
      if (!['databaseId', 'version'].includes(key)) fail('Campo no admitido al retirar la compra en espera.');
    }
    const ver = id(body.version, 'la versión');
    const updated = await client.query(
      `UPDATE public.compras_espera
       SET activo=false, version=version+1, actualizado_en=COALESCE($3::timestamptz, clock_timestamp())
       WHERE id=$1 AND version=$2 AND activo
       RETURNING id`,
      [target, ver, at],
    );
    if (!updated.rowCount) {
      const exists = (await client.query('SELECT activo FROM public.compras_espera WHERE id=$1', [target])).rows[0];
      if (!exists || !exists.activo) fail('Esta compra en espera ya fue registrada o retirada en otro equipo.', 404);
      fail('Esta compra en espera cambió en otro equipo. Actualiza antes de retirarla.', 409);
    }
    return { id: Number(target), deleted: true };
  }

  if (method === 'POST') {
    if (body.version !== undefined) fail('Una compra en espera nueva no debe incluir versión.');
    const items = parseItems(body.items);
    await validateProductsIfLinked(client, items);
    const { suplidorId, suplidorNombre } = await resolveSupplier(client, body.suplidorId);
    const numeroFactura = parseShortText(body.numeroFactura, 'el número de factura', 200);
    const fechaFactura = parseOptionalDate(body.fechaFactura, 'la fecha de factura');
    const condicion = body.condicion ?? 'credito';
    if (!CONDITIONS.has(condicion)) fail('Condición inválida en la compra en espera.');
    const vencimiento = parseOptionalDate(body.vencimiento, 'la fecha de vencimiento');
    const totalPapel = parseNumericDraft(body.totalPapel, 'el total de factura');
    const ajuste = parseNumericDraft(body.ajuste, 'el ajuste de factura', true);
    const notaAjuste = parseShortText(body.notaAjuste, 'la nota de ajuste', 2000);
    const fallbackLabel = [suplidorNombre, numeroFactura].filter(Boolean).join(' · ') || 'Compra en espera';
    const etiqueta = parseLabel(body.etiqueta || fallbackLabel);

    const header = (await client.query(
      `INSERT INTO public.compras_espera(
        etiqueta, suplidor_id, suplidor_nombre, numero_factura, fecha_factura,
        condicion, vencimiento, total_papel, ajuste, nota_ajuste,
        creado_por, creado_en, actualizado_en
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,COALESCE($12::timestamptz,clock_timestamp()),COALESCE($12::timestamptz,clock_timestamp()))
      RETURNING id`,
      [etiqueta, suplidorId, suplidorNombre, numeroFactura, fechaFactura, condicion, vencimiento, totalPapel, ajuste, notaAjuste, actorName, at],
    )).rows[0];
    const holdId = Number(header.id);
    for (const item of items) {
      await client.query(
        `INSERT INTO public.compras_espera_items(
          espera_id, producto_id, codigo, referencia, nombre, categoria,
          cantidad, precio_lista, precio_lista_auto, costo, costo_manual, precio1, precio2, precio3
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          holdId, item.productoId, item.codigo, item.referencia, item.nombre, item.categoria,
          item.cantidad, item.precioLista, item.precioListaAuto, item.costo, item.costoManual,
          item.precio1, item.precio2, item.precio3,
        ],
      );
    }
    return { id: holdId };
  }

  if (method === 'PUT') {
    const ver = id(body.version, 'la versión');
    const current = (await client.query('SELECT * FROM public.compras_espera WHERE id=$1 FOR UPDATE', [target])).rows[0];
    if (!current || !current.activo) fail('Esta compra en espera ya fue registrada o retirada en otro equipo.', 404);
    if (Number(current.version) !== ver) fail('Esta compra en espera cambió en otro equipo. Actualiza antes de modificarla.', 409);

    const hasItems = Object.hasOwn(body, 'items');
    const items = hasItems ? parseItems(body.items) : null;
    if (items) await validateProductsIfLinked(client, items);

    const supResolved = Object.hasOwn(body, 'suplidorId')
      ? await resolveSupplier(client, body.suplidorId)
      : { suplidorId: current.suplidor_id == null ? null : Number(current.suplidor_id), suplidorNombre: current.suplidor_nombre };
    const etiqueta = Object.hasOwn(body, 'etiqueta') ? parseLabel(body.etiqueta) : current.etiqueta;
    const numeroFactura = Object.hasOwn(body, 'numeroFactura')
      ? parseShortText(body.numeroFactura, 'el número de factura', 200)
      : current.numero_factura;
    const fechaFactura = Object.hasOwn(body, 'fechaFactura')
      ? parseOptionalDate(body.fechaFactura, 'la fecha de factura')
      : (current.fecha_factura ? String(current.fecha_factura).slice(0, 10) : null);
    const condicion = Object.hasOwn(body, 'condicion') ? body.condicion : current.condicion;
    if (!CONDITIONS.has(condicion)) fail('Condición inválida en la compra en espera.');
    const vencimiento = Object.hasOwn(body, 'vencimiento')
      ? parseOptionalDate(body.vencimiento, 'la fecha de vencimiento')
      : (current.vencimiento ? String(current.vencimiento).slice(0, 10) : null);
    const totalPapel = Object.hasOwn(body, 'totalPapel')
      ? parseNumericDraft(body.totalPapel, 'el total de factura')
      : current.total_papel;
    const ajuste = Object.hasOwn(body, 'ajuste')
      ? parseNumericDraft(body.ajuste, 'el ajuste de factura', true)
      : current.ajuste;
    const notaAjuste = Object.hasOwn(body, 'notaAjuste')
      ? parseShortText(body.notaAjuste, 'la nota de ajuste', 2000)
      : current.nota_ajuste;

    await client.query(
      `UPDATE public.compras_espera
       SET etiqueta=$2, suplidor_id=$3, suplidor_nombre=$4, numero_factura=$5, fecha_factura=$6,
           condicion=$7, vencimiento=$8, total_papel=$9, ajuste=$10, nota_ajuste=$11,
           version=version+1, actualizado_en=COALESCE($12::timestamptz, clock_timestamp())
       WHERE id=$1`,
      [target, etiqueta, supResolved.suplidorId, supResolved.suplidorNombre, numeroFactura, fechaFactura, condicion, vencimiento, totalPapel, ajuste, notaAjuste, at],
    );
    if (items) {
      await client.query('DELETE FROM public.compras_espera_items WHERE espera_id=$1', [target]);
      for (const item of items) {
        await client.query(
          `INSERT INTO public.compras_espera_items(
            espera_id, producto_id, codigo, referencia, nombre, categoria,
            cantidad, precio_lista, precio_lista_auto, costo, costo_manual, precio1, precio2, precio3
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [
            target, item.productoId, item.codigo, item.referencia, item.nombre, item.categoria,
            item.cantidad, item.precioLista, item.precioListaAuto, item.costo, item.costoManual,
            item.precio1, item.precio2, item.precio3,
          ],
        );
      }
    }
    return { id: Number(target) };
  }

  fail('Método no admitido para compras en espera.', 405);
}
