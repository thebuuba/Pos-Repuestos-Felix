import { decimalUnits, fail, id, quantityUnits, text } from './operation-fields.js';

const CONDITIONS = new Set(['contado', 'credito']);
const ALLOWED_FIELDS = new Set([
  'databaseId', 'version',
  'etiqueta', 'suplidorId', 'numeroFactura', 'fechaFactura', 'condicion', 'vencimiento',
  'totalPapel', 'ajuste', 'notaAjuste', 'items',
]);
const ALLOWED_ITEM_FIELDS = new Set([
  'productoId', 'codigo', 'referencia', 'nombre', 'categoria',
  'cantidad', 'stockAdelantado', 'precioLista', 'precioListaAuto', 'costo', 'costoManual',
  'precio1', 'precio2', 'precio3',
]);

export function formatHeldAdvanceDetalle(items = []) {
  if (!Array.isArray(items) || !items.length) return '';
  const quantities = items.map(item => quantityUnits(item.cantidad ?? 0, 'la cantidad'));
  const advances = items.map(item => {
    const raw = item.stockAdelantado ?? 0;
    return raw === '' || raw === null || raw === undefined ? 0n : quantityUnits(raw, 'la existencia adelantada');
  });
  let nonZeroCount = 0;
  let fullMatchCount = 0;
  for (let i = 0; i < advances.length; i++) {
    if (advances[i] > 0n) nonZeroCount++;
    if (advances[i] === quantities[i] && quantities[i] > 0n) fullMatchCount++;
  }
  if (nonZeroCount === 0) return '';
  if (fullMatchCount >= nonZeroCount - fullMatchCount && fullMatchCount > 0) {
    const overrides = [];
    for (let i = 0; i < advances.length; i++) {
      if (advances[i] !== quantities[i]) {
        overrides.push([i, decimalUnits(advances[i], 2)]);
      }
    }
    const payload = overrides.length ? { m: 'all', o: overrides } : { m: 'all' };
    return JSON.stringify(payload).slice(0, 2000);
  }
  const entries = [];
  for (let i = 0; i < advances.length; i++) {
    if (advances[i] > 0n) entries.push([i, decimalUnits(advances[i], 2)]);
  }
  return JSON.stringify({ m: 'map', o: entries }).slice(0, 2000);
}

export function parseHeldAdvanceDetalle(detalle, items = []) {
  const count = Array.isArray(items) ? items.length : 0;
  const result = new Array(count).fill(0);
  if (!detalle || typeof detalle !== 'string' || !count) return result;
  try {
    const parsed = JSON.parse(detalle);
    if (!parsed || typeof parsed !== 'object') return result;
    if (parsed.m === 'all') {
      for (let i = 0; i < count; i++) {
        result[i] = Number(items[i]?.cantidad ?? 0) || 0;
      }
      if (Array.isArray(parsed.o)) {
        for (const pair of parsed.o) {
          if (!Array.isArray(pair) || pair.length !== 2) continue;
          const idx = Number(pair[0]);
          const val = Number(pair[1]);
          if (Number.isInteger(idx) && idx >= 0 && idx < count && Number.isFinite(val) && val >= 0) {
            result[idx] = val;
          }
        }
      }
      return result;
    }
    if (parsed.m === 'map' && Array.isArray(parsed.o)) {
      for (const pair of parsed.o) {
        if (!Array.isArray(pair) || pair.length !== 2) continue;
        const idx = Number(pair[0]);
        const val = Number(pair[1]);
        if (Number.isInteger(idx) && idx >= 0 && idx < count && Number.isFinite(val) && val >= 0) {
          result[idx] = val;
        }
      }
    }
  } catch {
    return result;
  }
  return result;
}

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
    const hasAdvance = item.stockAdelantado !== undefined && item.stockAdelantado !== null && item.stockAdelantado !== '';
    const advanceUnits = hasAdvance ? quantityUnits(item.stockAdelantado, 'la existencia adelantada') : 0n;
    if (advanceUnits > qtyUnits) fail('La existencia adelantada no puede superar la cantidad de la línea.');
    return {
      productoId,
      codigo: parseShortText(item.codigo, 'el código', 200),
      referencia: parseShortText(item.referencia, 'la referencia', 200),
      nombre: parseShortText(item.nombre, 'la descripción', 2000),
      categoria: parseShortText(item.categoria, 'la categoría', 200),
      cantidad: decimalUnits(qtyUnits, 2),
      stockAdelantado: decimalUnits(advanceUnits, 2),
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

export function presentHeldPurchase(row, items = [], advanceDetalle = null) {
  const effectiveDetalle = advanceDetalle ?? row.adelanto_detalle ?? row.adelantoDetalle ?? null;
  const parsedAdvances = parseHeldAdvanceDetalle(effectiveDetalle, items);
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
    items: (items || []).map((item, idx) => ({
      id: Number(item.id),
      productoId: item.producto_id == null && item.productoId == null ? null : Number(item.producto_id ?? item.productoId),
      codigo: item.codigo ?? '',
      referencia: item.referencia ?? '',
      nombre: item.nombre ?? '',
      categoria: item.categoria ?? '',
      cantidad: Number(item.cantidad),
      stockAdelantado: parsedAdvances[idx] ?? 0,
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

export async function heldPurchaseOperation(client, method, target, body, actor, occurredAt, context = {}) {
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
    const current = (await client.query('SELECT id, activo, version, etiqueta FROM public.compras_espera WHERE id=$1 FOR UPDATE', [target])).rows[0];
    if (!current || !current.activo) fail('Esta compra en espera ya fue registrada o retirada en otro equipo.', 404);
    if (Number(current.version) !== ver) fail('Esta compra en espera cambió en otro equipo. Actualiza antes de retirarla.', 409);

    const existingItems = (await client.query(
      'SELECT id, producto_id, codigo, cantidad::text AS cantidad FROM public.compras_espera_items WHERE espera_id=$1 ORDER BY id',
      [target],
    )).rows;
    const hasAudit = Boolean((await client.query(
      "SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='bitacora_actividad' LIMIT 1",
    )).rows[0]);
    const advanceRow = hasAudit
      ? (await client.query(
        `SELECT detalle FROM public.bitacora_actividad
         WHERE entidad='compra_espera' AND accion='compra_espera_adelanto' AND entidad_id=$1
         ORDER BY id DESC LIMIT 1`,
        [target],
      )).rows[0]
      : null;
    const advances = parseHeldAdvanceDetalle(advanceRow?.detalle ?? null, existingItems);
    const revertByProduct = new Map();
    for (let i = 0; i < existingItems.length; i++) {
      const pid = existingItems[i].producto_id == null ? null : Number(existingItems[i].producto_id);
      const adv = advances[i] ?? 0;
      if (pid && adv > 0) {
        const units = quantityUnits(adv.toFixed(2), 'la existencia adelantada');
        revertByProduct.set(pid, (revertByProduct.get(pid) ?? 0n) + units);
      }
    }
    const revertedProductIds = [];
    if (revertByProduct.size > 0) {
      const ids = [...revertByProduct.keys()].sort((a, b) => a - b);
      const lockedProducts = (await client.query(
        'SELECT id, codigo, stock, activo FROM public.productos WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE',
        [ids],
      )).rows;
      const byId = new Map(lockedProducts.map(p => [Number(p.id), p]));
      for (const pid of ids) {
        const prod = byId.get(pid);
        if (!prod) continue;
        const currStock = quantityUnits(prod.stock, 'las existencias');
        const toRevert = revertByProduct.get(pid);
        if (currStock < toRevert) {
          fail(`No se puede retirar esta compra en espera porque ya se vendieron unidades adelantadas de «${prod.codigo}» (existencia actual: ${decimalUnits(currStock, 2)}).`, 409);
        }
      }
      for (const pid of ids) {
        const prod = byId.get(pid);
        if (!prod) continue;
        const currStock = quantityUnits(prod.stock, 'las existencias');
        const toRevert = revertByProduct.get(pid);
        const nextStock = currStock - toRevert;
        const nextStockText = decimalUnits(nextStock, 2);
        await client.query(
          'UPDATE public.productos SET stock=$2, version=version+1, actualizado_en=now() WHERE id=$1',
          [pid, nextStockText],
        );
        const move = (await client.query(
          `INSERT INTO public.movimientos_inventario(producto_id,cantidad,existencia_posterior,tipo,venta_detalle_id,compra_detalle_id,motivo,creado_en)
           VALUES($1,$2,$3,'ajuste',NULL,NULL,$4,COALESCE($5::timestamptz,clock_timestamp())) RETURNING id`,
          [pid, decimalUnits(-toRevert, 2), nextStockText, `Reversión compra en espera retirada (${current.etiqueta})`, at],
        )).rows[0];
        if (Array.isArray(context.createdMovements)) context.createdMovements.push(Number(move.id));
        revertedProductIds.push(pid);
      }
    }

    await client.query(
      `UPDATE public.compras_espera
       SET activo=false, version=version+1, actualizado_en=COALESCE($2::timestamptz, clock_timestamp())
       WHERE id=$1`,
      [target, at],
    );
    return {
      id: Number(target),
      deleted: true,
      ...(revertedProductIds.length ? { revertedProductIds } : {}),
    };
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
    const advanceDetalle = formatHeldAdvanceDetalle(items);
    return { id: holdId, ...(advanceDetalle ? { advanceDetalle } : {}) };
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
    const advanceDetalle = items ? formatHeldAdvanceDetalle(items) : undefined;
    return { id: Number(target), ...(advanceDetalle !== undefined ? { advanceDetalle } : {}) };
  }

  fail('Método no admitido para compras en espera.', 405);
}
