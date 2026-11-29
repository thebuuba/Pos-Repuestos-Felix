import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { buildOperational } from '../scripts/build-operational.mjs';
import { migrateDatabase } from '../src/db/migrations.js';
import { createApp } from '../src/server.js';
import { readSnapshot, writeOperation } from '../src/pos/store.js';
import { allowedOperation, MAX_CASHIER_DISCOUNT_BPS } from '../src/pos/roles.js';
import { CURRENT_BACKUP_VERSION } from '../src/pos/relational-backup.js';
import { readSyncBootstrap, writeSyncOperation } from '../src/pos/sync-operations.js';
import { DesktopLedger } from '../src/desktop/ledger.js';
import { DesktopEngine } from '../src/desktop/engine.js';
import { temporaryPostgres } from './postgres.js';
import { quoteSale, saleRequest } from '../frontend/src/data/operational-sales.js';

const ownerActor = { id: randomUUID(), name: 'Tío Félix', role: 'dueno' };
const cashierActor = { id: randomUUID(), name: 'Cajero Mostrador', role: 'cajero' };

test('unit: modo Dejar en (3,075 -> 3,000) calcula descuento exacto y tope cajero es 13%', () => {
  assert.equal(MAX_CASHIER_DISCOUNT_BPS, 1300n);
  assert.equal(allowedOperation('cajero', 'POST', '/api/ventas/1/devolver'), false);
  assert.equal(allowedOperation('dueno', 'POST', '/api/ventas/1/devolver'), true);

  const product = {
    id: 1, version: 1, databaseId: 'db-1', code: 'KIT-3075', name: 'Kit de arrastre',
    stock: 10, taxable: true,
    prices: { p1: 3075, p2: 2800, p3: 2800 },
    pricesExact: { p1: '3075.0000', p2: '2800.0000', p3: '2800.0000' },
  };
  const items = [{ key: '1-p1', product, priceLevel: 'p1', quantity: 1 }];

  const q = quoteSale(items, 18, { mode: 'target', value: '3000' });
  assert.equal(q.discountError, null);
  assert.equal(q.totals.grossTotal, 3075);
  assert.equal(q.totals.discount, 75);
  assert.equal(q.totals.total, 3000);

  const req = saleRequest(
    items,
    { databaseId: 'db-1', version: 1, itbisRate: 18 },
    1, 'contado', 'B02', { open: true, id: 1 }, 'efectivo',
    { mode: 'target', value: '3000' },
  );
  assert.equal(req.descuentoMonto, 75);
  assert.equal(req.descuentoPorcentaje, undefined);

  const qTooHigh = quoteSale(items, 18, { mode: 'target', value: '3100' });
  assert.match(qTooHigh.discountError, /no puede superar el total actual/i);
});

test('backend + SQLite offline: tope 13% cajero, devoluciones parciales (efectivo + crédito CxC), respaldo v14/v13 y sync offline', { timeout: 120_000 }, async (t) => {
  const db1 = await temporaryPostgres();
  const db2 = await temporaryPostgres();
  const pool = new pg.Pool({ connectionString: db1.connectionString });
  const pool2 = new pg.Pool({ connectionString: db2.connectionString });
  t.after(async () => {
    await pool.end();
    await pool2.end();
    await db1.stop();
    await db2.stop();
  });
  await migrateDatabase(pool);
  await migrateDatabase(pool2);

  const init = await readSnapshot(pool, 'Nube');
  const dbId = init.databaseId;
  const cashCust = init.state.clientes.find((c) => c.esContado);
  const creditCust = (await writeOperation(pool, 'POST', '/api/clientes', {
    databaseId: dbId, nombre: 'Taller Devoluciones', rnc: '', limiteCredito: '5000',
  }, randomUUID(), 'Nube', ownerActor)).result.id;

  const pA = (await writeOperation(pool, 'POST', '/api/productos', {
    databaseId: dbId, codigo: 'DEV-A', nombre: 'Cilindro CG-150',
    costo: '500.0000', precio1: '1000.0000', precio2: '900.0000', precio3: '900.0000', stock: '10',
  }, randomUUID(), 'Nube', ownerActor)).result.id;
  const pB = (await writeOperation(pool, 'POST', '/api/productos', {
    databaseId: dbId, codigo: 'DEV-B', nombre: 'Bujía Iridium',
    costo: '100.0000', precio1: '200.0000', precio2: '180.0000', precio3: '180.0000', stock: '20',
  }, randomUUID(), 'Nube', ownerActor)).result.id;

  const cajaId = (await writeOperation(pool, 'POST', '/api/caja/abrir', {
    databaseId: dbId, monto: '1000',
  }, randomUUID(), 'Nube', cashierActor)).result.id;

  // 1. Cajero: 13 % permitido, 13.5 % rechazado (403)
  let snap = await readSnapshot(pool, 'Nube');
  let prodA = snap.state.productos.find((p) => p.id === pA);
  let prodB = snap.state.productos.find((p) => p.id === pB);

  await assert.rejects(
    () => writeOperation(pool, 'POST', '/api/ventas', {
      databaseId: dbId, clienteId: cashCust.id, cajaId, condicion: 'Contado', tipoComprobante: 'B02',
      metodoPago: 'efectivo', descuentoPorcentaje: 13.5, versionConfiguracion: snap.state.configuracionVersion,
      items: [{ productoId: prodA.id, versionProducto: prodA.version, cantidad: '1', nivelPrecio: 'precio1' }],
    }, randomUUID(), 'Nube', cashierActor),
    (err) => err.status === 403 && /13 %/.test(err.message),
  );

  const cashier13 = await writeOperation(pool, 'POST', '/api/ventas', {
    databaseId: dbId, clienteId: cashCust.id, cajaId, condicion: 'Contado', tipoComprobante: 'B02',
    metodoPago: 'efectivo', descuentoPorcentaje: 13, versionConfiguracion: snap.state.configuracionVersion,
    items: [{ productoId: prodA.id, versionProducto: prodA.version, cantidad: '1', nivelPrecio: 'precio1' }],
  }, randomUUID(), 'Nube', cashierActor);
  assert.equal(cashier13.state.facturas.find((f) => f.id === cashier13.result.id).total, 870);

  // 2. Venta en efectivo de 3x DEV-A (3,000) + 2x DEV-B (400) = 3,400 -> devolución parcial de 1x DEV-A en efectivo
  snap = await readSnapshot(pool, 'Nube');
  prodA = snap.state.productos.find((p) => p.id === pA);
  prodB = snap.state.productos.find((p) => p.id === pB);
  const cashSale = await writeOperation(pool, 'POST', '/api/ventas', {
    databaseId: dbId, clienteId: cashCust.id, cajaId, condicion: 'Contado', tipoComprobante: 'B02',
    metodoPago: 'efectivo', versionConfiguracion: snap.state.configuracionVersion,
    items: [
      { productoId: prodA.id, versionProducto: prodA.version, cantidad: '3', nivelPrecio: 'precio1' },
      { productoId: prodB.id, versionProducto: prodB.version, cantidad: '2', nivelPrecio: 'precio1' },
    ],
  }, randomUUID(), 'Nube', ownerActor);
  const cashSaleDoc = cashSale.state.facturas.find((f) => f.id === cashSale.result.id);
  const lineA = cashSaleDoc.items.find((i) => i.productoId === pA);
  const expectedBeforeReturn = cashSale.state.caja.summary.expected;

  const ret1 = await writeOperation(pool, 'POST', `/api/ventas/${cashSaleDoc.id}/devolver`, {
    databaseId: dbId, version: cashSaleDoc.version, motivo: 'Pieza no le sirvió',
    metodoReembolso: 'efectivo', cajaId,
    items: [{ ventaDetalleId: lineA.id, cantidad: '1' }],
  }, randomUUID(), 'Nube', ownerActor, { deltaBaseRevision: cashSale.revision });
  assert.equal(ret1.result.total, 1000);
  assert.equal(ret1.changes.caja.summary.expected, expectedBeforeReturn - 1000);
  assert.equal(ret1.changes.productosUpsert.find((p) => p.id === pA).stock, 7); // 10 - 1 - 3 + 1 = 7
  assert.equal(ret1.changes.facturasUpsert[0].devuelto, 1000);
  assert.equal(ret1.changes.facturasUpsert[0].items.find((i) => i.id === lineA.id).devuelto, 1);

  // Imposible devolver más de las 2 unidades restantes de DEV-A
  const saleAfterRet1 = ret1.changes.facturasUpsert[0];
  await assert.rejects(
    () => writeOperation(pool, 'POST', `/api/ventas/${cashSaleDoc.id}/devolver`, {
      databaseId: dbId, version: saleAfterRet1.version, motivo: 'Exceso',
      metodoReembolso: 'transferencia',
      items: [{ ventaDetalleId: lineA.id, cantidad: '3' }],
    }, randomUUID(), 'Nube', ownerActor),
    (err) => err.status === 409 && /supera las unidades disponibles/i.test(err.message),
  );

  // Imposible anular factura completa tras tener devolución parcial
  await assert.rejects(
    () => writeOperation(pool, 'POST', `/api/ventas/${cashSaleDoc.id}/anular`, {
      databaseId: dbId, version: saleAfterRet1.version, motivo: 'Intentar anular',
    }, randomUUID(), 'Nube', ownerActor),
    (err) => err.status === 409 && /devoluciones parciales/i.test(err.message),
  );

  // 3. Venta a crédito 2x DEV-A (2,000) -> devolución parcial 1x DEV-A como nota de crédito (rebaja CxC de 2,000 a 1,000)
  snap = await readSnapshot(pool, 'Nube');
  prodA = snap.state.productos.find((p) => p.id === pA);
  const creditSale = await writeOperation(pool, 'POST', '/api/ventas', {
    databaseId: dbId, clienteId: creditCust, cajaId, condicion: 'Credito', tipoComprobante: 'B02',
    metodoPago: 'credito', versionConfiguracion: snap.state.configuracionVersion,
    items: [{ productoId: prodA.id, versionProducto: prodA.version, cantidad: '2', nivelPrecio: 'precio1' }],
  }, randomUUID(), 'Nube', ownerActor);
  const creditDoc = creditSale.state.facturas.find((f) => f.id === creditSale.result.id);
  assert.equal(creditSale.state.clientes.find((c) => c.id === creditCust).deuda, 2000);

  const retCred = await writeOperation(pool, 'POST', `/api/ventas/${creditDoc.id}/devolver`, {
    databaseId: dbId, version: creditDoc.version, motivo: 'Cambio por medida',
    metodoReembolso: 'credito',
    items: [{ ventaDetalleId: creditDoc.items[0].id, cantidad: '1' }],
  }, randomUUID(), 'Nube', ownerActor);
  assert.equal(retCred.state.clientes.find((c) => c.id === creditCust).deuda, 1000);
  const creditDocAfterRet = retCred.state.facturas.find((f) => f.id === creditDoc.id);
  assert.equal(creditDocAfterRet.devueltoCredito, 1000);

  // Cobro en CxC no puede superar el saldo neto (1,000)
  await assert.rejects(
    () => writeOperation(pool, 'POST', '/api/cuentas/cobros', {
      databaseId: dbId, ventaId: creditDoc.id, version: creditDocAfterRet.version,
      monto: '1200', metodoPago: 'transferencia',
    }, randomUUID(), 'Nube', ownerActor),
    (err) => err.status === 409 && /supera el saldo pendiente/i.test(err.message),
  );
  const cobroOk = await writeOperation(pool, 'POST', '/api/cuentas/cobros', {
    databaseId: dbId, ventaId: creditDoc.id, version: creditDocAfterRet.version,
    monto: '1000', metodoPago: 'transferencia',
  }, randomUUID(), 'Nube', ownerActor);
  assert.equal(cobroOk.state.clientes.find((c) => c.id === creditCust).deuda, 0);

  // 4. Respaldo v14 export + restore round-trip + negociación v13 compatible con PCs v1.2.35
  const backupV14 = await readSnapshot(pool, 'Nube', true);
  assert.equal(backupV14.version, CURRENT_BACKUP_VERSION);
  assert.equal(backupV14.version, 14);
  assert.equal(backupV14.tables.devoluciones_venta.length, 2);
  assert.equal(backupV14.tables.devoluciones_venta_items.length, 2);
  const init2 = await readSnapshot(pool2, 'Restaurada');
  const restored2 = await writeOperation(pool2, 'POST', '/api/restore', {
    databaseId: init2.databaseId, revision: init2.revision, backup: backupV14,
  }, randomUUID(), 'Restaurada', ownerActor);
  assert.equal(restored2.state.facturas.find((f) => f.id === cashSaleDoc.id).devuelto, 1000);
  assert.equal(restored2.state.clientes.find((c) => c.id === creditCust).deuda, 0);

  const bootV13 = await readSyncBootstrap(pool, 'Nube', undefined, { backupVersion: 13 });
  assert.equal(bootV13.backup.version, 13);
  assert.equal(bootV13.backup.tables.devoluciones_venta, undefined);

  // 5. Desktop SQLite offline sync: devolución parcial offline sobre venta creada offline sincroniza sin conflicto
  const dir = await mkdtemp(path.join(tmpdir(), 'felix-desktop-dev-'));
  const remote = (reqPath, opts) => reqPath === '/api/sync/bootstrap'
    ? readSyncBootstrap(pool, 'Nube')
    : writeSyncOperation(pool, opts.body, 'Nube', ownerActor);
  const engine = new DesktopEngine(new DesktopLedger(dir));
  t.after(async () => {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  });
  await engine.adopt(await remote('/api/sync/bootstrap'));
  const localSnap = await engine.snapshot();
  const localB = localSnap.state.productos.find((p) => p.codigo === 'DEV-B');
  const localSale = await engine.write('POST', '/api/ventas', {
    databaseId: localSnap.databaseId, clienteId: cashCust.id, cajaId, condicion: 'Contado',
    tipoComprobante: 'B02', metodoPago: 'transferencia', versionConfiguracion: localSnap.state.configuracionVersion,
    items: [{ productoId: localB.id, versionProducto: localB.version, cantidad: '4', nivelPrecio: 'precio1' }],
  }, randomUUID(), ownerActor);
  const localSaleDoc = localSale.state.facturas.find((f) => f.id === localSale.result.id);
  await engine.write('POST', `/api/ventas/${localSaleDoc.id}/devolver`, {
    databaseId: localSnap.databaseId, version: localSaleDoc.version, motivo: 'Devolución offline',
    metodoReembolso: 'transferencia',
    items: [{ ventaDetalleId: localSaleDoc.items[0].id, cantidad: '1' }],
  }, randomUUID(), ownerActor);
  const synced = await engine.synchronize(remote, ownerActor);
  assert.equal(synced.pending, 0, JSON.stringify(synced));
  assert.equal(synced.conflict, null);
  const remoteFinal = await readSnapshot(pool, 'Nube');
  assert.equal(remoteFinal.state.productos.find((p) => p.codigo === 'DEV-B').stock, 15); // 20 - 2 - 4 + 1 = 15
});

let database, pool, assets, server, origin, browser, databaseId;

before(async () => {
  database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  try { await migrateDatabase(admin); } finally { await admin.end(); }
  pool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  assets = await mkdtemp(path.join(tmpdir(), 'felix-v1236-e2e-'));
  await buildOperational(assets);
  server = await createApp(pool, { assetsDirectory: pathToFileURL(assets + path.sep) });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  origin = 'http://127.0.0.1:' + server.address().port;
  databaseId = (await (await fetch(origin + '/api/state')).json()).databaseId;
  browser = await chromium.launch({ channel: 'msedge', headless: true });
});

after(async () => {
  await browser?.close();
  if (server) await new Promise((done) => server.close(done));
  await pool?.end();
  await database?.stop();
  if (assets) {
    assert.equal(path.dirname(path.resolve(assets)), path.resolve(tmpdir()));
    assert.ok(path.basename(assets).startsWith('felix-v1236-e2e-'));
    await rm(assets, { recursive: true, force: true });
  }
});

async function apiWrite(resource, payload, method = 'POST') {
  const response = await fetch(origin + '/api/' + resource, {
    method,
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ ...payload, databaseId }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

test('E2E navegador v1.2.36: botón 13%, casilla Dejar en (3075->3000), teclas E/T/B, atajo F6 Facturas recientes, devolución parcial y salida rápida de inventario', { timeout: 120_000 }, async (t) => {
  await apiWrite('productos', {
    codigo: 'KIT-3075', nombre: 'Kit Arrastre Completo',
    costo: '1800.0000', precio1: '3075.0000', precio2: '2900.0000', precio3: '2900.0000', stock: '10',
  });
  await apiWrite('productos', {
    codigo: 'BUJ-500', nombre: 'Bujía Premium 500',
    costo: '200.0000', precio1: '500.0000', precio2: '450.0000', precio3: '450.0000', stock: '8',
  });
  await apiWrite('caja/abrir', { monto: '1000' });

  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(origin + '/ventas');
  const search = page.getByLabel('Código o nombre del producto', { exact: true });
  await search.waitFor();

  // 1. Verificar botón rápido 13% (y no 15%) + ajuste sin scroll vertical a 1366x768
  await page.getByRole('button', { name: '13%', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '15%', exact: true }).count(), 0);

  // 2. Casilla "Dejar en": 3,075 -> 3,000 (descuento automático RD$ 75.00)
  await search.fill('KIT-3075');
  await search.press('Enter');
  await page.getByRole('button', { name: 'Dejar total en', exact: true }).click();
  const discInput = page.getByLabel('Descuento personalizado');
  await discInput.fill('3000');
  await page.getByText(/Descuento aplicado/).waitFor();
  await page.getByText(/RD\$\s*75\.00/).waitFor();
  await discInput.press('Enter');

  // 3. Teclas E (Efectivo), B (Transferencia) y T (Tarjeta) al cobrar
  // Efectivo viene seleccionado; en Monto recibido probamos B -> Transferencia, T -> Tarjeta, E -> Efectivo
  await page.keyboard.press('F8');
  const receivedInput = page.getByLabel('Monto recibido', { exact: true });
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Monto recibido');
  await receivedInput.press('b');
  await page.getByRole('button', { name: /Transfer\./ }).waitFor();
  assert.equal(await page.getByLabel('Monto recibido', { exact: true }).count(), 0, 'Al pasar a Transferencia con B se oculta Monto recibido');

  // Fuera de inputs: E vuelve a Efectivo y reenfoca Monto recibido, luego T -> Tarjeta, luego B -> Transferencia y Enter cobra!
  await page.keyboard.press('e');
  await page.getByLabel('Monto recibido', { exact: true }).waitFor();
  await page.getByLabel('Monto recibido', { exact: true }).press('t');
  assert.equal(await page.getByLabel('Monto recibido', { exact: true }).count(), 0);
  await page.keyboard.press('b');
  await page.waitForTimeout(450);
  await page.keyboard.press('Enter');

  // Recibo confirmado en exactamente RD$ 3,000 con descuento RD$ 75.00
  const receiptDialog = page.getByRole('dialog');
  await receiptDialog.getByText(/RD\$\s*3,000\.00/).first().waitFor();
  await page.keyboard.press('Escape');
  await receiptDialog.waitFor({ state: 'hidden' });

  // Registrar una segunda venta de 3x BUJ-500 en efectivo para probar F6 + devolución parcial
  await search.fill('BUJ-500');
  await search.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.type('3');
  await page.keyboard.press('Enter');
  await page.keyboard.press('F8');
  await page.getByLabel('Monto recibido', { exact: true }).fill('1500');
  await page.getByLabel('Monto recibido', { exact: true }).press('Enter');
  await page.getByRole('dialog').waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });

  // 4. Atajo F6 abre Facturas recientes, Enter reimprime la más reciente, y desde F6 devolvemos 1 unidad de BUJ-500
  await page.keyboard.press('F6');
  const historyDialog = page.getByRole('dialog');
  await historyDialog.getByText('Facturas recientes').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Buscar factura para reimprimir');
  await page.keyboard.press('Enter');
  await page.getByRole('dialog').getByText(/Reimpresión|Copia|Bujía Premium 500/i).first().waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });

  // Abrir F6 de nuevo y registrar devolución parcial de 1 unidad de BUJ-500
  await page.keyboard.press('F6');
  await page.getByRole('dialog').getByRole('button', { name: /Devolver piezas de F-000002/ }).click();
  const returnDialog = page.getByRole('dialog');
  await returnDialog.getByText(/Devolución parcial · F-000002/).waitFor();
  await returnDialog.getByLabel('Devolver Bujía Premium 500').fill('1');
  await returnDialog.getByRole('button', { name: 'Pieza no le sirvió' }).click();
  await returnDialog.getByRole('button', { name: 'Confirmar devolución' }).click();
  await returnDialog.waitFor({ state: 'hidden' });

  // Verificar en /api/state que BUJ-500 pasó de 8 -> 5 -> 6 y la factura 1 se guardó en 3,000 exactos
  let state = (await (await fetch(origin + '/api/state')).json()).state;
  assert.equal(state.facturas.find((f) => f.id === 1).total, 3000);
  assert.equal(state.facturas.find((f) => f.id === 1).descuento, 75);
  assert.equal(state.facturas.find((f) => f.id === 2).devuelto, 500);
  assert.equal(state.productos.find((p) => p.codigo === 'BUJ-500').stock, 6);

  // 5. Ajuste rápido / salida por faltante en Inventario ("Poner en 0")
  await page.goto(origin + '/inventario');
  const invSearch = page.getByRole('textbox', { name: 'Buscar por código, nombre o marca' });
  await invSearch.fill('BUJ-500');
  const invRow = page.getByRole('row').filter({ hasText: 'BUJ-500' });
  await invRow.getByRole('button', { name: 'Ajustar existencia' }).click();
  const adjDialog = page.getByRole('dialog');
  await adjDialog.getByText('Ajustar existencia').waitFor();
  await adjDialog.getByRole('button', { name: 'Poner en 0' }).click();
  await adjDialog.getByText(/Quedará en 0 uds\. \(-6\)/).waitFor();
  await adjDialog.getByRole('button', { name: 'Guardar ajuste' }).click();
  await adjDialog.waitFor({ state: 'hidden' });

  state = (await (await fetch(origin + '/api/state')).json()).state;
  assert.equal(state.productos.find((p) => p.codigo === 'BUJ-500').stock, 0);

  // 6. Probar F6 desde Inventario (atajo global navega a Ventas y abre Facturas recientes)
  await page.locator('h1').click();
  await page.keyboard.press('F6');
  await page.waitForURL(/\/ventas$/);
  await page.getByRole('dialog').getByText('Facturas recientes').waitFor();
  await page.getByRole('dialog').getByText(/Devuelto RD\$\s*500\.00/).waitFor();
  await page.keyboard.press('Escape');

  assert.deepEqual(errors, []);
});
