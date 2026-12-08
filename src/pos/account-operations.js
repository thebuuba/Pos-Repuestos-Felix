import { cents, decimalUnits, fail, id, money, quantityUnits, signedCents, text, wholePesos } from './operation-fields.js';
import { lockCash, turnTotals } from './cash-operations.js';
import { reconcileReturnAmounts } from '../domain/sale-pricing.js';

const quantityText = value => decimalUnits(value, 2);

export async function hasAccountV18Columns(client) {
  const res = await client.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='abonos_cuentas' AND column_name='ajuste_centavos' LIMIT 1",
  );
  return res.rowCount > 0;
}

export async function hasPurchaseReturnsTables(client) {
  const res = await client.query(
    "SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='devoluciones_compra' LIMIT 1",
  );
  return res.rowCount > 0;
}

export async function hasSalePaymentReferenceColumn(client) {
  const res = await client.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='ventas' AND column_name='referencia_pago' LIMIT 1",
  );
  return res.rowCount > 0;
}

/**
 * Reparte un objetivo exacto de efectivo en pesos enteros (targetCashCents) entre uno o varios montos
 * (itemsCents) de modo que:
 * - Cada fila cumpla |ajuste_i| <= 99n (centavos)
 * - Cada fila tenga (itemsCents[i] + ajuste_i) en pesos enteros >= 0n
 * - La suma de (itemsCents[i] + ajuste_i) sea exactamente targetCashCents.
 */
export function distributeCashCentsAdjustments(itemsCents, targetCashCents) {
  if (!Array.isArray(itemsCents) || !itemsCents.length) fail('Indica al menos una factura para cobrar o pagar.');
  if (targetCashCents < 0n || targetCashCents % 100n !== 0n) {
    fail('En efectivo, el monto final en caja debe ser en pesos enteros sin centavos.');
  }
  const bases = itemsCents.map(m => (m / 100n) * 100n);
  const fracs = itemsCents.map(m => m % 100n);
  const minCash = bases.reduce((s, v) => s + v, 0n);
  const maxCash = bases.reduce((s, v, i) => s + v + (fracs[i] > 0n ? 100n : 0n), 0n);
  if (targetCashCents < minCash || targetCashCents > maxCash) {
    fail('El ajuste de centavos en efectivo debe quedar entre el peso entero inferior y superior.');
  }
  let extraPesos = Number((targetCashCents - minCash) / 100n);
  const fractionalIndices = fracs
    .map((f, index) => ({ f, index }))
    .filter(entry => entry.f > 0n)
    .sort((a, b) => (b.f > a.f ? 1 : b.f < a.f ? -1 : a.index - b.index));
  const roundUp = new Set();
  for (let i = 0; i < extraPesos; i++) {
    roundUp.add(fractionalIndices[i].index);
  }
  return itemsCents.map((m, idx) => {
    const cashRow = bases[idx] + (roundUp.has(idx) ? 100n : 0n);
    return cashRow - m;
  });
}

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

export function addMonthsIso(isoDate, months) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const totalMonths = y * 12 + (m - 1) + months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = totalMonths % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  return new Date(Date.UTC(targetYear, targetMonth, Math.min(d, lastDay))).toISOString().slice(0, 10);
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
  if (!['efectivo', 'tarjeta', 'transferencia', 'cheque', 'credito'].includes(metodo)) {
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

  const refundTotalCents = reconcileReturnAmounts(resolved, remainingTotalPool, returningAllRemaining);
  if (refundTotalCents <= 0n) fail('El monto a devolver debe ser mayor que cero.', 409);
  if (refundTotalCents > remainingTotalPool) fail('El monto a devolver supera el saldo restante de la factura.', 409);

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
  if (await hasPurchaseReturnsTables(client)) {
    const partialReturns = (await client.query('SELECT 1 FROM devoluciones_compra WHERE compra_id=$1 LIMIT 1', [purchaseId])).rowCount;
    if (partialReturns) fail('Esta compra ya tiene devoluciones parciales registradas. Devuelve las piezas restantes desde Devolución.', 409);
  }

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

export async function returnPurchaseItems(client, purchaseId, body, actor, occurredAt = null, context = null) {
  if (!(await hasPurchaseReturnsTables(client))) {
    fail('La tabla de devoluciones de compra aún no está migrada en la base de datos.', 503);
  }
  const expectedVersion = id(body.version, 'la versión de la compra');
  const reason = text(body.motivo, 'el motivo de la devolución');
  const metodo = body.metodoReembolso;
  if (!['efectivo', 'tarjeta', 'transferencia', 'cheque', 'credito'].includes(metodo)) {
    fail('Selecciona un método de reembolso válido.');
  }
  const userName = text(actor?.name || actor?.id, 'el usuario');
  const userId = text(actor?.id || actor?.name, 'el usuario');
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 1000) {
    fail('Selecciona al menos un artículo para devolver al suplidor.');
  }
  const seenDetails = new Set();
  const requested = body.items.map(item => {
    const detailId = id(item?.compraDetalleId, 'la línea de compra');
    if (seenDetails.has(detailId)) fail('No repitas la misma línea en una devolución.');
    seenDetails.add(detailId);
    const qty = quantityUnits(item?.cantidad, 'la cantidad a devolver', 0.01);
    return { detailId, qty };
  });

  // Mantener orden global de bloqueo (caja antes de compras y productos).
  await client.query('SELECT pg_advisory_xact_lock(74198233)');
  const purchase = (await client.query('SELECT * FROM compras WHERE id=$1 FOR UPDATE', [purchaseId])).rows[0];
  if (!purchase) fail('La compra no existe.', 404);
  if (purchase.estado !== 'activa') fail('No se pueden devolver piezas de una compra anulada.', 409);
  if (Number(purchase.version) !== expectedVersion) fail('La compra cambió. Actualiza antes de registrar la devolución.', 409);

  if (metodo === 'credito' && purchase.condicion !== 'Credito') {
    fail('Solo las compras a crédito admiten rebaja en Cuentas por pagar.');
  }
  if (metodo !== 'efectivo' && body.cajaId !== undefined && body.cajaId !== null) {
    fail('Solo las devoluciones en efectivo se vinculan a un turno de caja.');
  }

  const details = (await client.query('SELECT * FROM compra_detalles WHERE compra_id=$1 ORDER BY id', [purchaseId])).rows;
  if (!details.length) fail('La compra no tiene líneas para devolver.', 409);
  const detailById = new Map(details.map(d => [Number(d.id), d]));

  const prevItemsRows = (await client.query(
    `SELECT i.compra_detalle_id, COALESCE(sum(i.cantidad), 0)::text AS cantidad
     FROM devoluciones_compra_items i
     JOIN devoluciones_compra d ON d.id = i.devolucion_id
     WHERE d.compra_id = $1
     GROUP BY i.compra_detalle_id`,
    [purchaseId],
  )).rows;
  const prevQtyByDetail = new Map(prevItemsRows.map(r => [Number(r.compra_detalle_id), quantityUnits(r.cantidad, 'la cantidad devuelta')]));

  const prevTotals = (await client.query(
    `SELECT COALESCE(sum(total), 0)::text AS total,
            COALESCE(sum(CASE WHEN metodo_reembolso='credito' THEN total ELSE 0 END), 0)::text AS credito
     FROM devoluciones_compra WHERE compra_id=$1`,
    [purchaseId],
  )).rows[0];
  const prevReturnedTotalCents = cents(prevTotals.total);
  const prevReturnedCreditCents = cents(prevTotals.credito);
  const paidRow = (await client.query('SELECT COALESCE(sum(monto),0)::text AS pagado FROM abonos_cuentas WHERE compra_id=$1', [purchaseId])).rows[0];
  const paidCents = cents(paidRow.pagado);

  const purchaseTotalCents = cents(purchase.total);
  const grossTotalCents = details.reduce((sum, d) => sum + cents(d.total), 0n);
  const remainingTotalPool = purchaseTotalCents - prevReturnedTotalCents;
  if (remainingTotalPool <= 0n) fail('Esta compra ya fue devuelta en su totalidad.', 409);

  const resolved = [];
  const reqQtyByDetail = new Map();
  const neededStock = new Map();
  for (const item of requested) {
    const detail = detailById.get(item.detailId);
    if (!detail) fail('Uno de los artículos no pertenece a esta compra.', 404);
    const boughtQty = quantityUnits(detail.cantidad, 'la cantidad comprada', 0.01);
    const already = prevQtyByDetail.get(item.detailId) ?? 0n;
    const avail = boughtQty - already;
    if (item.qty > avail) {
      fail(`La cantidad a devolver de «${detail.nombre}» supera las unidades disponibles en esta compra.`, 409);
    }
    reqQtyByDetail.set(item.detailId, item.qty);
    const pid = Number(detail.producto_id);
    neededStock.set(pid, (neededStock.get(pid) ?? 0n) + item.qty);
    const detailTotalCents = cents(detail.total);
    let rawPart = (item.qty === boughtQty && already === 0n)
      ? detailTotalCents
      : (detailTotalCents * item.qty + boughtQty / 2n) / boughtQty;
    if (grossTotalCents > 0n && purchaseTotalCents !== grossTotalCents) {
      rawPart = (rawPart * purchaseTotalCents + grossTotalCents / 2n) / grossTotalCents;
    }
    resolved.push({ detail, qty: item.qty, refundCents: rawPart });
  }

  const returningAllRemaining = details.every(d => {
    const boughtQty = quantityUnits(d.cantidad, 'la cantidad comprada', 0.01);
    const already = prevQtyByDetail.get(Number(d.id)) ?? 0n;
    const req = reqQtyByDetail.get(Number(d.id)) ?? 0n;
    return already + req === boughtQty;
  });

  let refundTotalCents;
  if (metodo === 'efectivo') {
    refundTotalCents = reconcileReturnAmounts(resolved, remainingTotalPool, returningAllRemaining);
  } else {
    refundTotalCents = resolved.reduce((s, r) => s + r.refundCents, 0n);
    if (returningAllRemaining && refundTotalCents !== remainingTotalPool && resolved.length) {
      const diff = remainingTotalPool - refundTotalCents;
      const last = resolved[resolved.length - 1];
      if (last.refundCents + diff >= 0n) {
        last.refundCents += diff;
        refundTotalCents = remainingTotalPool;
      }
    } else if (refundTotalCents > remainingTotalPool && resolved.length) {
      const over = refundTotalCents - remainingTotalPool;
      const last = resolved[resolved.length - 1];
      if (last.refundCents >= over) {
        last.refundCents -= over;
        refundTotalCents = remainingTotalPool;
      }
    }
  }
  if (refundTotalCents <= 0n) fail('El monto a devolver debe ser mayor que cero.', 409);
  if (refundTotalCents > remainingTotalPool) fail('El monto a devolver supera el saldo restante de la compra.', 409);

  if (metodo === 'credito') {
    const unpaidBalance = purchaseTotalCents - paidCents - prevReturnedCreditCents;
    if (refundTotalCents > unpaidBalance) {
      fail('El crédito por devolución supera el saldo pendiente de esta compra. Usa efectivo, cheque o transferencia para reembolsos ya pagados.', 409);
    }
  }

  let turn = null;
  let cashMoveId = null;
  if (metodo === 'efectivo') {
    turn = await lockCash(client, body.cajaId, undefined, occurredAt);
    const cashSummary = await turnTotals(client, turn);
    money(cashSummary.rawExpected + refundTotalCents);
    const moveConcept = `Devolución Compra #${purchaseId}: ${reason}`.slice(0, 2000);
    const moveRow = (await client.query(
      `INSERT INTO movimientos_caja(caja_id,tipo,monto,concepto,usuario,creado_en)
       VALUES($1,'entrada',$2,$3,$4,COALESCE($5::timestamptz,clock_timestamp())) RETURNING id`,
      [turn.id, money(refundTotalCents), moveConcept, userId, occurredAt],
    )).rows[0];
    cashMoveId = Number(moveRow.id);
    await client.query('UPDATE turnos_caja SET version=version+1 WHERE id=$1', [turn.id]);
  }

  const productIds = [...neededStock.keys()].sort((a, b) => a - b);
  const products = new Map((await client.query('SELECT * FROM productos WHERE id=ANY($1::bigint[]) ORDER BY id FOR UPDATE', [productIds]))
    .rows.map(p => [Number(p.id), { ...p, stock: quantityUnits(p.stock, 'las existencias') }]));

  for (const [pid, qty] of neededStock) {
    const product = products.get(pid);
    if (!product) fail('Falta un producto asociado a la compra.', 409);
    if (product.stock < qty) {
      fail(`No hay existencias suficientes de «${product.nombre}» para devolver al suplidor (parte de la mercancía ya salió del inventario).`, 409);
    }
  }

  const devHeader = (await client.query(
    `INSERT INTO devoluciones_compra(compra_id,caja_id,movimiento_caja_id,metodo_reembolso,motivo,total,usuario,creado_en)
     VALUES($1,$2,$3,$4,$5,$6,$7,COALESCE($8::timestamptz,clock_timestamp())) RETURNING id`,
    [purchaseId, turn?.id ?? null, cashMoveId, metodo, reason, money(refundTotalCents), userName, occurredAt],
  )).rows[0];
  const devId = Number(devHeader.id);

  for (const r of resolved) {
    const product = products.get(Number(r.detail.producto_id));
    await client.query(
      `INSERT INTO devoluciones_compra_items(devolucion_id,compra_detalle_id,producto_id,codigo,nombre,cantidad,costo,total)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [devId, r.detail.id, product.id, r.detail.codigo, r.detail.nombre, quantityText(r.qty), r.detail.costo, money(r.refundCents)],
    );
    product.stock -= r.qty;
    const stockText = quantityText(product.stock);
    await client.query('UPDATE productos SET stock=$2, version=version+1, actualizado_en=now() WHERE id=$1', [product.id, stockText]);
    const movement = await client.query(
      `INSERT INTO movimientos_inventario(producto_id,cantidad,existencia_posterior,tipo,venta_detalle_id,compra_detalle_id,motivo,creado_en)
       VALUES($1,$2,$3,'anulacion_compra',NULL,NULL,$4,COALESCE($5::timestamptz,clock_timestamp())) RETURNING id`,
      [product.id, quantityText(-r.qty), stockText, `Devolución parcial Compra #${purchaseId}: ${reason}`.slice(0, 2000), occurredAt],
    );
    context?.createdMovements?.push(Number(movement.rows[0].id));
  }

  await client.query('UPDATE compras SET version=version+1 WHERE id=$1', [purchaseId]);
  return {
    id: devId,
    compraId: purchaseId,
    total: Number(money(refundTotalCents)),
    ...(cashMoveId ? { movimientoCajaId: cashMoveId } : {}),
  };
}

export async function accountPayment(client, kind, body, actor, occurredAt = null) {
  if (!['cobro', 'pago'].includes(kind)) fail('Tipo de abono inválido.');
  if (!['efectivo', 'tarjeta', 'transferencia', 'cheque'].includes(body.metodoPago)) fail('Selecciona un método de pago válido.');
  const isCash = body.metodoPago === 'efectivo';
  const reference = text(body.referencia ?? '', 'la referencia', false);
  const note = text(body.nota ?? '', 'la nota', false);
  const user = text(actor?.id, 'el usuario');
  if (!isCash && body.cajaId !== undefined && body.cajaId !== null) fail('Solo los abonos en efectivo se vinculan a un turno de caja.');

  const withV18Cols = await hasAccountV18Columns(client);
  const withPurchaseReturns = kind === 'pago' && await hasPurchaseReturnsTables(client);

  const hasAdjust = body.ajusteCentavos !== undefined && body.ajusteCentavos !== null && body.ajusteCentavos !== '';
  const totalAdjustCents = hasAdjust ? signedCents(body.ajusteCentavos, 'el ajuste de centavos') : 0n;
  if (totalAdjustCents < -99n || totalAdjustCents > 99n) {
    fail('El ajuste de centavos debe estar entre -0.99 y +0.99.');
  }
  if (!isCash && totalAdjustCents !== 0n) {
    fail('El ajuste de centavos solo aplica cuando la forma de pago es Efectivo.');
  }
  if (totalAdjustCents !== 0n && !withV18Cols) {
    fail('El ajuste de centavos requiere aplicar la migración de base de datos pendiente.', 503);
  }
  if (body.metodoPago === 'cheque' && !withV18Cols) {
    fail('La forma de pago Cheque requiere aplicar la migración de base de datos pendiente.', 503);
  }

  const idKey = kind === 'cobro' ? 'ventaId' : 'compraId';
  const docLabel = kind === 'cobro' ? 'la factura' : 'la compra';
  const isBatch = Array.isArray(body.documentos);
  let entries;
  if (isBatch) {
    if (body.documentos.length < 1 || body.documentos.length > 200) {
      fail('Selecciona entre 1 y 200 documentos para el pago múltiple.');
    }
    if (Object.hasOwn(body, idKey) || Object.hasOwn(body, 'version') || Object.hasOwn(body, 'monto')) {
      fail('Usa documentos para pago múltiple o campos individuales para un solo documento, no ambos.');
    }
    const seen = new Set();
    entries = body.documentos.map(entry => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail('Documento inválido en el pago múltiple.');
      const docId = id(entry[idKey], docLabel);
      if (seen.has(docId)) fail('No repitas la misma factura en un pago múltiple.');
      seen.add(docId);
      const expectedVersion = id(entry.version, `la versión de ${docLabel}`);
      const amount = cents(entry.monto, 'el monto');
      if (amount <= 0n) fail('Cada abono debe ser mayor que cero.');
      return { docId, expectedVersion, amount };
    });
  } else {
    const docId = id(body[idKey], docLabel);
    const expectedVersion = id(body.version, `la versión de ${docLabel}`);
    const amount = (isCash && totalAdjustCents === 0n)
      ? wholePesos(body.monto, 'el monto')
      : cents(body.monto, 'el monto');
    if (amount <= 0n) fail('El abono debe ser mayor que cero.');
    entries = [{ docId, expectedVersion, amount }];
  }

  const loteId = typeof body.loteId === 'string' && body.loteId.trim()
    ? text(body.loteId, 'el lote de pago', false).slice(0, 80)
    : '';
  if (loteId && !withV18Cols) {
    fail('El pago múltiple con lote requiere aplicar la migración de base de datos pendiente.', 503);
  }

  const totalAppliedCents = entries.reduce((sum, e) => sum + e.amount, 0n);
  const totalCashCents = isCash ? totalAppliedCents + totalAdjustCents : 0n;
  let perRowAdjustments = entries.map(() => 0n);
  if (isCash) {
    if (totalCashCents < 0n || totalCashCents % 100n !== 0n) {
      fail('En efectivo, el monto final en caja debe ser en pesos enteros sin centavos.');
    }
    if (totalAdjustCents === 0n && entries.some(e => e.amount % 100n !== 0n)) {
      // Múltiples facturas cuyos centavos suman un peso entero exacto (ej. 100.40 + 100.60 = 201.00)
      perRowAdjustments = distributeCashCentsAdjustments(entries.map(e => e.amount), totalCashCents);
      if (perRowAdjustments.some(a => a !== 0n) && !withV18Cols) {
        fail('El ajuste de centavos requiere aplicar la migración de base de datos pendiente.', 503);
      }
    } else if (totalAdjustCents !== 0n) {
      perRowAdjustments = distributeCashCentsAdjustments(entries.map(e => e.amount), totalCashCents);
    }
  }

  let turn = null, cashSummary = null;
  if (isCash) {
    turn = await lockCash(client, body.cajaId, undefined, occurredAt);
    cashSummary = await turnTotals(client, turn);
    if (kind === 'cobro') {
      money(cashSummary.rawExpected + totalCashCents);
    } else if (totalCashCents > cashSummary.rawExpected) {
      fail('El pago en efectivo supera el efectivo esperado en caja.', 409);
    }
  }

  // Bloquear los documentos siempre ordenados por ID ascendente para evitar interbloqueos.
  const sortedEntries = [...entries].sort((a, b) => a.docId - b.docId);
  for (const entry of sortedEntries) {
    if (kind === 'cobro') {
      const sale = (await client.query('SELECT id,total,condicion,estado,version FROM ventas WHERE id=$1 FOR UPDATE', [entry.docId])).rows[0];
      if (!sale) fail('La factura no existe.', 404);
      if (sale.estado !== 'activa' || sale.condicion !== 'Credito') fail('Solo se pueden registrar cobros en facturas activas a crédito.', 409);
      if (Number(sale.version) !== entry.expectedVersion) fail('La factura cambió. Actualiza antes de registrar el cobro.', 409);
      const paidRow = (await client.query('SELECT COALESCE(sum(monto),0)::text AS pagado FROM abonos_cuentas WHERE venta_id=$1', [entry.docId])).rows[0];
      const returnedCreditRow = (await client.query(
        "SELECT COALESCE(sum(total),0)::text AS devuelto FROM devoluciones_venta WHERE venta_id=$1 AND metodo_reembolso='credito'",
        [entry.docId],
      )).rows[0];
      const remaining = cents(sale.total) - cents(paidRow.pagado) - cents(returnedCreditRow.devuelto);
      if (entry.amount > remaining) fail('El abono supera el saldo pendiente de esta factura.', 409);
    } else {
      const purchase = (await client.query('SELECT id,total,condicion,estado,version FROM compras WHERE id=$1 FOR UPDATE', [entry.docId])).rows[0];
      if (!purchase) fail('La compra no existe.', 404);
      if (purchase.estado !== 'activa' || purchase.condicion !== 'Credito') fail('Solo se pueden registrar pagos en compras activas a crédito.', 409);
      if (Number(purchase.version) !== entry.expectedVersion) fail('La compra cambió. Actualiza antes de registrar el pago.', 409);
      const paidRow = (await client.query('SELECT COALESCE(sum(monto),0)::text AS pagado FROM abonos_cuentas WHERE compra_id=$1', [entry.docId])).rows[0];
      const returnedCreditRow = withPurchaseReturns
        ? (await client.query(
            "SELECT COALESCE(sum(total),0)::text AS devuelto FROM devoluciones_compra WHERE compra_id=$1 AND metodo_reembolso='credito'",
            [entry.docId],
          )).rows[0]
        : { devuelto: '0' };
      const remaining = cents(purchase.total) - cents(paidRow.pagado) - cents(returnedCreditRow.devuelto);
      if (entry.amount > remaining) fail('El pago supera el saldo pendiente de esta compra.', 409);
    }
  }

  const insertedIds = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const rowAdj = perRowAdjustments[i];
    await client.query(
      kind === 'cobro' ? 'UPDATE ventas SET version=version+1 WHERE id=$1' : 'UPDATE compras SET version=version+1 WHERE id=$1',
      [entry.docId],
    );
    const row = withV18Cols
      ? (await client.query(
          `INSERT INTO abonos_cuentas(tipo,venta_id,compra_id,caja_id,metodo_pago,monto,ajuste_centavos,lote_id,referencia,nota,usuario,creado_en)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,COALESCE($12::timestamptz,clock_timestamp())) RETURNING id`,
          [
            kind,
            kind === 'cobro' ? entry.docId : null,
            kind === 'pago' ? entry.docId : null,
            turn?.id ?? null,
            body.metodoPago,
            money(entry.amount),
            decimalUnits(rowAdj, 2),
            loteId,
            reference,
            note,
            user,
            occurredAt,
          ],
        )).rows[0]
      : (await client.query(
          `INSERT INTO abonos_cuentas(tipo,venta_id,compra_id,caja_id,metodo_pago,monto,referencia,nota,usuario,creado_en)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($10::timestamptz,clock_timestamp())) RETURNING id`,
          [
            kind,
            kind === 'cobro' ? entry.docId : null,
            kind === 'pago' ? entry.docId : null,
            turn?.id ?? null,
            body.metodoPago,
            money(entry.amount),
            reference,
            note,
            user,
            occurredAt,
          ],
        )).rows[0];
    insertedIds.push(Number(row.id));
  }
  if (turn) await client.query('UPDATE turnos_caja SET version=version+1 WHERE id=$1', [turn.id]);
  return {
    id: insertedIds[0],
    ids: insertedIds,
    ...(loteId ? { loteId } : {}),
    totalMonto: Number(money(totalAppliedCents)),
    ...(isCash ? { totalEfectivo: Number(money(totalCashCents)), ajusteCentavos: Number(decimalUnits(totalAdjustCents, 2)) } : {}),
  };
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
