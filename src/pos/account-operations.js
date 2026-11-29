import { cents, decimalUnits, fail, id, money, quantityUnits, text, wholePesos } from './operation-fields.js';
import { lockCash, turnTotals } from './cash-operations.js';

const quantityText = value => decimalUnits(value, 2);

function validDate(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value + 'T00:00:00Z')) ||
      new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) !== value) {
    fail(`Revisa ${label}.`);
  }
  return value;
}

export function addDaysIso(isoDate, days) {
  const date = new Date(isoDate + 'T00:00:00Z');
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export async function voidSale(client, saleId, body, actor, occurredAt = null, context = null) {
  const expectedVersion = id(body.version, 'la versión de la factura');
  const reason = text(body.motivo, 'el motivo de anulación');
  const user = text(actor?.name || actor?.id, 'el usuario');
  // Adquirir bloqueo de caja primero para mantener el orden global de bloqueos.
  await client.query('SELECT pg_advisory_xact_lock(74198233)');
  const sale = (await client.query('SELECT * FROM ventas WHERE id=$1 FOR UPDATE', [saleId])).rows[0];
  if (!sale) fail('La factura no existe.', 404);
  if (sale.estado === 'anulada') fail('Esta factura ya fue anulada.', 409);
  if (Number(sale.version) !== expectedVersion) fail('La factura cambió. Actualiza antes de anular.', 409);

  const payments = (await client.query('SELECT 1 FROM abonos_cuentas WHERE venta_id=$1 LIMIT 1', [saleId])).rowCount;
  if (payments) fail('Esta factura tiene abonos registrados y no puede anularse.', 409);
  const partialReturns = (await client.query('SELECT 1 FROM devoluciones_venta WHERE venta_id=$1 LIMIT 1', [saleId])).rowCount;
  if (partialReturns) fail('Esta factura ya tiene devoluciones parciales registradas. Devuelve las piezas restantes desde Devolución.', 409);

  let closedTurnAt = null;
  if (sale.metodo_pago === 'efectivo' && sale.caja_id !== null) {
    const turn = (await client.query('SELECT * FROM turnos_caja WHERE id=$1 FOR UPDATE', [sale.caja_id])).rows[0];
    if (!turn || turn.cerrado_en !== null) {
      fail('No se puede anular una venta en efectivo de un turno de caja ya cerrado.', 409);
    }
    const summary = await turnTotals(client, turn);
    if (summary.rawExpected < cents(sale.total)) {
      fail('La anulación dejaría el efectivo esperado de la caja en negativo.', 409);
    }
    await client.query('UPDATE turnos_caja SET version=version+1 WHERE id=$1', [turn.id]);
  } else if (sale.caja_id !== null) {
    const turn = (await client.query('SELECT id,cerrado_en FROM turnos_caja WHERE id=$1 FOR UPDATE', [sale.caja_id])).rows[0];
    if (turn?.cerrado_en !== null && turn?.cerrado_en !== undefined) {
      closedTurnAt = turn.cerrado_en;
      if (occurredAt && new Date(occurredAt).getTime() <= new Date(closedTurnAt).getTime()) {
        fail('No se puede registrar una anulación con fecha anterior o igual al cierre de su turno de caja.', 409);
      }
    } else if (turn) {
      await client.query('UPDATE turnos_caja SET version=version+1 WHERE id=$1', [turn.id]);
    }
  }

  const details = (await client.query('SELECT * FROM venta_detalles WHERE venta_id=$1 ORDER BY producto_id, id', [saleId])).rows;
  const productIds = [...new Set(details.map(d => Number(d.producto_id)))].sort((a, b) => a - b);
  const products = new Map((await client.query('SELECT * FROM productos WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE', [productIds]))
    .rows.map(p => [Number(p.id), { ...p, stock: quantityUnits(p.stock, 'las existencias') }]));

  await client.query(
    `UPDATE ventas SET estado='anulada',
      anulada_en=CASE WHEN $5::timestamptz IS NOT NULL AND $2::timestamptz IS NULL
        THEN GREATEST(clock_timestamp(), $5::timestamptz + interval '1 millisecond')
        ELSE COALESCE($2::timestamptz,clock_timestamp()) END,
      anulada_por=$3, motivo_anulacion=$4, version=version+1 WHERE id=$1`,
    [saleId, occurredAt, user, reason, closedTurnAt],
  );

  for (const detail of details) {
    const product = products.get(Number(detail.producto_id));
    if (!product) fail('Falta el producto asociado a la factura.', 409);
    const qty = quantityUnits(detail.cantidad, 'la cantidad', 0.01);
    product.stock += qty;
    const stockText = quantityText(product.stock);
    await client.query('UPDATE productos SET stock=$2, version=version+1, actualizado_en=now() WHERE id=$1', [product.id, stockText]);
    const movement = await client.query(
      `INSERT INTO movimientos_inventario(producto_id,cantidad,existencia_posterior,tipo,venta_detalle_id,compra_detalle_id,motivo,creado_en)
       VALUES($1,$2,$3,'anulacion',NULL,NULL,$4,COALESCE($5::timestamptz,clock_timestamp())) RETURNING id`,
      [product.id, quantityText(qty), stockText, `Anulación factura #${saleId}: ${reason}`.slice(0, 2000), occurredAt],
    );
    context?.createdMovements?.push(Number(movement.rows[0].id));
  }
  return { id: saleId, voided: true };
}

export async function returnSaleItems(client, saleId, body, actor, occurredAt = null, context = null) {
  const expectedVersion = id(body.version, 'la versión de la factura');
  const reason = text(body.motivo, 'el motivo de la devolución');
  const metodo = body.metodoReembolso;
  if (!['efectivo', 'tarjeta', 'transferencia', 'credito'].includes(metodo)) {
    fail('Selecciona un método de reembolso válido.');
  }
  const userName = text(actor?.name || actor?.id, 'el usuario');
  const userId = text(actor?.id || actor?.name, 'el usuario');
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 1000) {
    fail('Selecciona al menos un artículo para devolver.');
  }
  const seenDetails = new Set();
  const requested = body.items.map(item => {
    const detailId = id(item?.ventaDetalleId, 'la línea de factura');
    if (seenDetails.has(detailId)) fail('No repitas la misma línea en una devolución.');
    seenDetails.add(detailId);
    const qty = quantityUnits(item?.cantidad, 'la cantidad a devolver', 0.01);
    return { detailId, qty };
  });

  // Mantener orden global de bloqueo (caja antes de ventas y productos).
  await client.query('SELECT pg_advisory_xact_lock(74198233)');
  const sale = (await client.query('SELECT * FROM ventas WHERE id=$1 FOR UPDATE', [saleId])).rows[0];
  if (!sale) fail('La factura no existe.', 404);
  if (sale.estado !== 'activa') fail('No se pueden devolver piezas de una factura anulada.', 409);
  if (Number(sale.version) !== expectedVersion) fail('La factura cambió. Actualiza antes de registrar la devolución.', 409);

  if (metodo === 'credito' && sale.condicion !== 'Credito') {
    fail('Solo las facturas a crédito admiten rebaja en Cuentas por cobrar.');
  }
  if (metodo !== 'efectivo' && body.cajaId !== undefined && body.cajaId !== null) {
    fail('Solo las devoluciones en efectivo se vinculan a un turno de caja.');
  }

  const details = (await client.query('SELECT * FROM venta_detalles WHERE venta_id=$1 ORDER BY id', [saleId])).rows;
  if (!details.length || details.some(d => d.codigo === 'CXC-NETPOS')) {
    fail('Las cuentas históricas migradas no admiten devolución de piezas.', 409);
  }
  const detailById = new Map(details.map(d => [Number(d.id), d]));

  const prevItemsRows = (await client.query(
    `SELECT i.venta_detalle_id, COALESCE(sum(i.cantidad), 0)::text AS cantidad
     FROM devoluciones_venta_items i
     JOIN devoluciones_venta d ON d.id = i.devolucion_id
     WHERE d.venta_id = $1
     GROUP BY i.venta_detalle_id`,
    [saleId],
  )).rows;
  const prevQtyByDetail = new Map(prevItemsRows.map(r => [Number(r.venta_detalle_id), quantityUnits(r.cantidad, 'la cantidad devuelta')]));

  const prevTotals = (await client.query(
    `SELECT COALESCE(sum(total), 0)::text AS total,
            COALESCE(sum(CASE WHEN metodo_reembolso='credito' THEN total ELSE 0 END), 0)::text AS credito
     FROM devoluciones_venta WHERE venta_id=$1`,
    [saleId],
  )).rows[0];
  const prevReturnedTotalCents = cents(prevTotals.total);
  const prevReturnedCreditCents = cents(prevTotals.credito);
  const paidRow = (await client.query('SELECT COALESCE(sum(monto),0)::text AS pagado FROM abonos_cuentas WHERE venta_id=$1', [saleId])).rows[0];
  const paidCents = cents(paidRow.pagado);

  const saleTotalCents = cents(sale.total);
  const grossTotalCents = details.reduce((sum, d) => sum + cents(d.total), 0n);
  const remainingTotalPool = saleTotalCents - prevReturnedTotalCents;
  if (remainingTotalPool <= 0n) fail('Esta factura ya fue devuelta en su totalidad.', 409);

  // Validar disponibilidad de unidades en cada línea y comprobar si se devuelve todo lo restante
  const resolved = [];
  const reqQtyByDetail = new Map();
  for (const item of requested) {
    const detail = detailById.get(item.detailId);
    if (!detail) fail('Uno de los artículos no pertenece a esta factura.', 404);
    const soldQty = quantityUnits(detail.cantidad, 'la cantidad vendida', 0.01);
    const already = prevQtyByDetail.get(item.detailId) ?? 0n;
    const avail = soldQty - already;
    if (item.qty > avail) {
      fail(`La cantidad a devolver de «${detail.nombre}» supera las unidades disponibles en esta factura.`, 409);
    }
    reqQtyByDetail.set(item.detailId, item.qty);
    const detailTotalCents = cents(detail.total);
    let rawPart = (item.qty === soldQty && already === 0n)
      ? detailTotalCents
      : (detailTotalCents * item.qty + soldQty / 2n) / soldQty;
    if (grossTotalCents > 0n && saleTotalCents !== grossTotalCents) {
      rawPart = (rawPart * saleTotalCents + grossTotalCents / 2n) / grossTotalCents;
    }
    resolved.push({ detail, qty: item.qty, refundCents: rawPart });
  }

  const returningAllRemaining = details.every(d => {
    const soldQty = quantityUnits(d.cantidad, 'la cantidad vendida', 0.01);
    const already = prevQtyByDetail.get(Number(d.id)) ?? 0n;
    const req = reqQtyByDetail.get(Number(d.id)) ?? 0n;
    return already + req === soldQty;
  });

  let refundTotalCents = resolved.reduce((sum, r) => sum + r.refundCents, 0n);
  if (returningAllRemaining) {
    const diff = remainingTotalPool - refundTotalCents;
    resolved[resolved.length - 1].refundCents += diff;
    if (resolved[resolved.length - 1].refundCents < 0n) resolved[resolved.length - 1].refundCents = 0n;
    refundTotalCents = resolved.reduce((sum, r) => sum + r.refundCents, 0n);
  } else if (refundTotalCents > remainingTotalPool) {
    const excess = refundTotalCents - remainingTotalPool;
    resolved[resolved.length - 1].refundCents = resolved[resolved.length - 1].refundCents > excess
      ? resolved[resolved.length - 1].refundCents - excess
      : 0n;
    refundTotalCents = resolved.reduce((sum, r) => sum + r.refundCents, 0n);
  }
  if (refundTotalCents <= 0n) fail('El monto a devolver debe ser mayor que cero.', 409);

  if (metodo === 'credito') {
    const unpaidBalance = saleTotalCents - paidCents - prevReturnedCreditCents;
    if (refundTotalCents > unpaidBalance) {
      fail('El reembolso a crédito supera el saldo pendiente de esta factura. Usa efectivo o transferencia para devolver el monto ya abonado.', 409);
    }
  }

  let turn = null;
  let cashMoveId = null;
  if (metodo === 'efectivo') {
    turn = await lockCash(client, body.cajaId, undefined, occurredAt);
    const cashSummary = await turnTotals(client, turn);
    if (refundTotalCents > cashSummary.rawExpected) {
      fail('La devolución en efectivo supera el efectivo esperado en caja.', 409);
    }
    const moveConcept = `Devolución Fac. #${saleId}: ${reason}`.slice(0, 2000);
    const moveRow = (await client.query(
      `INSERT INTO movimientos_caja(caja_id,tipo,monto,concepto,usuario,creado_en)
       VALUES($1,'salida',$2,$3,$4,COALESCE($5::timestamptz,clock_timestamp())) RETURNING id`,
      [turn.id, money(refundTotalCents), moveConcept, userId, occurredAt],
    )).rows[0];
    cashMoveId = Number(moveRow.id);
    await client.query('UPDATE turnos_caja SET version=version+1 WHERE id=$1', [turn.id]);
  }

  const productIds = [...new Set(resolved.map(r => Number(r.detail.producto_id)))].sort((a, b) => a - b);
  const products = new Map((await client.query('SELECT * FROM productos WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE', [productIds]))
    .rows.map(p => [Number(p.id), { ...p, stock: quantityUnits(p.stock, 'las existencias') }]));

  const devHeader = (await client.query(
    `INSERT INTO devoluciones_venta(venta_id,caja_id,movimiento_caja_id,metodo_reembolso,motivo,total,usuario,creado_en)
     VALUES($1,$2,$3,$4,$5,$6,$7,COALESCE($8::timestamptz,clock_timestamp())) RETURNING id`,
    [saleId, turn?.id ?? null, cashMoveId, metodo, reason, money(refundTotalCents), userName, occurredAt],
  )).rows[0];
  const devId = Number(devHeader.id);

  for (const r of resolved) {
    const product = products.get(Number(r.detail.producto_id));
    if (!product) fail('Falta el producto asociado a la factura.', 409);
    await client.query(
      `INSERT INTO devoluciones_venta_items(devolucion_id,venta_detalle_id,producto_id,codigo,nombre,cantidad,precio,total)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [devId, r.detail.id, product.id, r.detail.codigo, r.detail.nombre, quantityText(r.qty), r.detail.precio, money(r.refundCents)],
    );
    product.stock += r.qty;
    const stockText = quantityText(product.stock);
    await client.query('UPDATE productos SET stock=$2, version=version+1, actualizado_en=now() WHERE id=$1', [product.id, stockText]);
    const movement = await client.query(
      `INSERT INTO movimientos_inventario(producto_id,cantidad,existencia_posterior,tipo,venta_detalle_id,compra_detalle_id,motivo,creado_en)
       VALUES($1,$2,$3,'anulacion',NULL,NULL,$4,COALESCE($5::timestamptz,clock_timestamp())) RETURNING id`,
      [product.id, quantityText(r.qty), stockText, `Devolución parcial Fac. #${saleId}: ${reason}`.slice(0, 2000), occurredAt],
    );
    context?.createdMovements?.push(Number(movement.rows[0].id));
  }

  await client.query('UPDATE ventas SET version=version+1 WHERE id=$1', [saleId]);
  return {
    id: devId,
    ventaId: saleId,
    total: Number(money(refundTotalCents)),
    ...(cashMoveId ? { movimientoCajaId: cashMoveId } : {}),
  };
}

export async function voidPurchase(client, purchaseId, body, actor, occurredAt = null, context = null) {
  const expectedVersion = id(body.version, 'la versión de la compra');
  const reason = text(body.motivo, 'el motivo de anulación');
  const user = text(actor?.name || actor?.id, 'el usuario');

  const purchase = (await client.query('SELECT * FROM compras WHERE id=$1 FOR UPDATE', [purchaseId])).rows[0];
  if (!purchase) fail('La compra no existe.', 404);
  if (purchase.estado === 'anulada') fail('Esta compra ya fue anulada.', 409);
  if (Number(purchase.version) !== expectedVersion) fail('La compra cambió. Actualiza antes de anular.', 409);

  const payments = (await client.query('SELECT 1 FROM abonos_cuentas WHERE compra_id=$1 LIMIT 1', [purchaseId])).rowCount;
  if (payments) fail('Esta compra tiene pagos registrados y no puede anularse.', 409);

  const details = (await client.query('SELECT * FROM compra_detalles WHERE compra_id=$1 ORDER BY producto_id, id', [purchaseId])).rows;
  const needed = new Map();
  for (const d of details) {
    const pid = Number(d.producto_id);
    const qty = quantityUnits(d.cantidad, 'la cantidad', 0.01);
    needed.set(pid, (needed.get(pid) ?? 0n) + qty);
  }
  const productIds = [...needed.keys()].sort((a, b) => a - b);
  const products = new Map((await client.query('SELECT * FROM productos WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE', [productIds]))
    .rows.map(p => [Number(p.id), { ...p, stock: quantityUnits(p.stock, 'las existencias') }]));

  for (const [pid, qty] of needed) {
    const product = products.get(pid);
    if (!product) fail('Falta un producto asociado a la compra.', 409);
    if (product.stock < qty) {
      fail(`No hay existencias suficientes de «${product.nombre}» para revertir esta compra (parte de la mercancía ya salió del inventario).`, 409);
    }
  }

  await client.query(
    `UPDATE compras SET estado='anulada',
      anulada_en=COALESCE($2::timestamptz,clock_timestamp()),
      anulada_por=$3, motivo_anulacion=$4, version=version+1 WHERE id=$1`,
    [purchaseId, occurredAt, user, reason],
  );

  for (const detail of details) {
    const product = products.get(Number(detail.producto_id));
    const qty = quantityUnits(detail.cantidad, 'la cantidad', 0.01);
    product.stock -= qty;
    const stockText = quantityText(product.stock);
    await client.query('UPDATE productos SET stock=$2, version=version+1, actualizado_en=now() WHERE id=$1', [product.id, stockText]);
    const movement = await client.query(
      `INSERT INTO movimientos_inventario(producto_id,cantidad,existencia_posterior,tipo,venta_detalle_id,compra_detalle_id,motivo,creado_en)
       VALUES($1,$2,$3,'anulacion_compra',NULL,NULL,$4,COALESCE($5::timestamptz,clock_timestamp())) RETURNING id`,
      [product.id, quantityText(-qty), stockText, `Anulación compra #${purchaseId}: ${reason}`.slice(0, 2000), occurredAt],
    );
    context?.createdMovements?.push(Number(movement.rows[0].id));
  }
  return { id: purchaseId, voided: true };
}

export async function accountPayment(client, kind, body, actor, occurredAt = null) {
  if (!['cobro', 'pago'].includes(kind)) fail('Tipo de abono inválido.');
  if (!['efectivo', 'tarjeta', 'transferencia'].includes(body.metodoPago)) fail('Selecciona un método de pago válido.');
  const isCash = body.metodoPago === 'efectivo';
  const amount = isCash ? wholePesos(body.monto, 'el monto') : cents(body.monto, 'el monto');
  if (!amount) fail('El abono debe ser mayor que cero.');
  const reference = text(body.referencia ?? '', 'la referencia', false);
  const note = text(body.nota ?? '', 'la nota', false);
  const user = text(actor?.id, 'el usuario');
  if (!isCash && body.cajaId !== undefined && body.cajaId !== null) fail('Solo los abonos en efectivo se vinculan a un turno de caja.');

  let turn = null, cashSummary = null;
  if (isCash) {
    turn = await lockCash(client, body.cajaId, undefined, occurredAt);
    cashSummary = await turnTotals(client, turn);
  }

  let docId;
  if (kind === 'cobro') {
    docId = id(body.ventaId, 'la factura');
    const expectedVersion = id(body.version, 'la versión de la factura');
    const sale = (await client.query('SELECT id,total,condicion,estado,version FROM ventas WHERE id=$1 FOR UPDATE', [docId])).rows[0];
    if (!sale) fail('La factura no existe.', 404);
    if (sale.estado !== 'activa' || sale.condicion !== 'Credito') fail('Solo se pueden registrar cobros en facturas activas a crédito.', 409);
    if (Number(sale.version) !== expectedVersion) fail('La factura cambió. Actualiza antes de registrar el cobro.', 409);
    const paidRow = (await client.query('SELECT COALESCE(sum(monto),0)::text AS pagado FROM abonos_cuentas WHERE venta_id=$1', [docId])).rows[0];
    const returnedCreditRow = (await client.query(
      "SELECT COALESCE(sum(total),0)::text AS devuelto FROM devoluciones_venta WHERE venta_id=$1 AND metodo_reembolso='credito'",
      [docId],
    )).rows[0];
    const remaining = cents(sale.total) - cents(paidRow.pagado) - cents(returnedCreditRow.devuelto);
    if (amount > remaining) fail('El abono supera el saldo pendiente de esta factura.', 409);
    if (isCash) money(cashSummary.rawExpected + amount);
    await client.query('UPDATE ventas SET version=version+1 WHERE id=$1', [docId]);
  } else {
    docId = id(body.compraId, 'la compra');
    const expectedVersion = id(body.version, 'la versión de la compra');
    const purchase = (await client.query('SELECT id,total,condicion,estado,version FROM compras WHERE id=$1 FOR UPDATE', [docId])).rows[0];
    if (!purchase) fail('La compra no existe.', 404);
    if (purchase.estado !== 'activa' || purchase.condicion !== 'Credito') fail('Solo se pueden registrar pagos en compras activas a crédito.', 409);
    if (Number(purchase.version) !== expectedVersion) fail('La compra cambió. Actualiza antes de registrar el pago.', 409);
    const paidRow = (await client.query('SELECT COALESCE(sum(monto),0)::text AS pagado FROM abonos_cuentas WHERE compra_id=$1', [docId])).rows[0];
    const remaining = cents(purchase.total) - cents(paidRow.pagado);
    if (amount > remaining) fail('El pago supera el saldo pendiente de esta compra.', 409);
    if (isCash && amount > cashSummary.rawExpected) fail('El pago en efectivo supera el efectivo esperado en caja.', 409);
    await client.query('UPDATE compras SET version=version+1 WHERE id=$1', [docId]);
  }

  const row = (await client.query(
    `INSERT INTO abonos_cuentas(tipo,venta_id,compra_id,caja_id,metodo_pago,monto,referencia,nota,usuario,creado_en)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($10::timestamptz,clock_timestamp())) RETURNING id`,
    [kind, kind === 'cobro' ? docId : null, kind === 'pago' ? docId : null, turn?.id ?? null, body.metodoPago, money(amount), reference, note, user, occurredAt],
  )).rows[0];
  if (turn) await client.query('UPDATE turnos_caja SET version=version+1 WHERE id=$1', [turn.id]);
  return { id: Number(row.id) };
}

export async function ncfSequenceOperation(client, body) {
  const allowed = new Set(['databaseId', 'tipo', 'inicio', 'fin', 'actual', 'vencimiento', 'activa', 'version']);
  if (Object.keys(body).some(key => !allowed.has(key))) fail('El formulario de NCF contiene campos no admitidos.');
  const tipo = body.tipo;
  if (!['B01', 'B02', 'B14'].includes(tipo)) fail('Tipo de comprobante NCF inválido.');
  const inicio = Number(body.inicio), fin = Number(body.fin), actual = Number(body.actual);
  if (!Number.isSafeInteger(inicio) || inicio < 1 || inicio > 99999999) fail('Revisa el número inicial de la secuencia NCF.');
  if (!Number.isSafeInteger(fin) || fin < inicio || fin > 99999999) fail('Revisa el número final de la secuencia NCF.');
  if (!Number.isSafeInteger(actual) || actual < inicio - 1 || actual > fin) fail('La secuencia actual debe estar entre inicio - 1 y fin.');
  const vencimiento = validDate(body.vencimiento, 'la fecha de vencimiento del NCF');
  if (typeof body.activa !== 'boolean') fail('Indica si la secuencia NCF está activa.');

  const existing = (await client.query('SELECT * FROM secuencias_ncf WHERE tipo=$1 FOR UPDATE', [tipo])).rows[0];
  if (existing) {
    const version = id(body.version, 'la versión de la secuencia NCF');
    if (Number(existing.version) !== version) fail('La secuencia NCF cambió. Actualiza antes de guardar.', 409);
    const updated = (await client.query(
      `UPDATE secuencias_ncf SET inicio=$2,fin=$3,actual=$4,vencimiento=$5,activa=$6,version=version+1,actualizado_en=now()
       WHERE id=$1 RETURNING id`,
      [existing.id, inicio, fin, actual, vencimiento, body.activa],
    )).rows[0];
    return { id: Number(updated.id), tipo };
  }
  if (body.version !== undefined && body.version !== null) fail('La secuencia NCF ya no coincide. Actualiza antes de guardar.', 409);
  const inserted = (await client.query(
    `INSERT INTO secuencias_ncf(tipo,prefijo,inicio,fin,actual,vencimiento,activa)
     VALUES($1,$1,$2,$3,$4,$5,$6) RETURNING id`,
    [tipo, inicio, fin, actual, vencimiento, body.activa],
  )).rows[0];
  return { id: Number(inserted.id), tipo };
}

export async function nextNcfIfActive(client, tipo, saleDateIso) {
  const seq = (await client.query('SELECT id,prefijo,fin,actual,vencimiento::text AS vencimiento FROM secuencias_ncf WHERE tipo=$1 AND activa FOR UPDATE', [tipo])).rows[0];
  if (!seq) return null;
  if (saleDateIso > seq.vencimiento) fail(`La secuencia NCF ${tipo} está vencida (${seq.vencimiento}). Actualízala en Configuración.`, 409);
  const next = Number(seq.actual) + 1;
  if (next > Number(seq.fin)) fail(`La secuencia NCF ${tipo} está agotada. Configura un nuevo rango en Configuración.`, 409);
  const ncf = seq.prefijo + String(next).padStart(8, '0');
  const exists = (await client.query('SELECT 1 FROM ventas WHERE ncf=$1 LIMIT 1', [ncf])).rowCount;
  if (exists) fail(`El comprobante ${ncf} ya fue emitido. Revisa la secuencia NCF en Configuración.`, 409);
  await client.query('UPDATE secuencias_ncf SET actual=$2, version=version+1, actualizado_en=now() WHERE id=$1', [seq.id, next]);
  return ncf;
}
