import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { buildOperational } from '../scripts/build-operational.mjs';
import { migrateDatabase } from '../src/db/migrations.js';
import { createApp } from '../src/server.js';
import { readSnapshot, writeOperation } from '../src/pos/store.js';
import { addDaysIso } from '../src/pos/account-operations.js';
import { readSyncBootstrap, writeSyncOperation } from '../src/pos/sync-operations.js';
import { DesktopLedger } from '../src/desktop/ledger.js';
import { DesktopEngine } from '../src/desktop/engine.js';
import { temporaryPostgres } from './postgres.js';

const ownerActor = { id: randomUUID(), name: 'Dueño', role: 'owner' };

test('API + Windows offline SQLite: crédito vence en 15 días y abono inicial atómico impacta caja, CxC y límite de crédito', { timeout: 120000 }, async t => {
  const database = await temporaryPostgres();
  const cloud = new pg.Pool({ connectionString: database.connectionString });
  const dir = await mkdtemp(path.join(tmpdir(), 'felix-v1254-sync-'));
  let server, engine, appPool;
  t.after(async () => {
    await engine?.close();
    if (server) {
      server.closeAllConnections?.();
      await new Promise(done => server.close(done));
    }
    await appPool?.end();
    await cloud.end();
    await database.stop();
    await rm(dir, { recursive: true, force: true });
  });

  await migrateDatabase(cloud);
  const init = await readSnapshot(cloud, 'Prueba');
  const dbId = init.databaseId;
  const write = (method, p, body) =>
    writeOperation(cloud, method, p, { databaseId: dbId, ...body }, randomUUID(), 'Prueba', ownerActor);

  const turn = await write('POST', '/api/caja/abrir', { monto: '1000', nota: 'Inicio' });
  const prod = await write('POST', '/api/productos', {
    codigo: 'CRD-15', nombre: 'Kit embrague Honda', costo: '400', precio1: '1000', precio2: '900', precio3: '900', stock: '20',
  });
  // Cliente con límite RD$ 900: una factura de RD$ 1000 sin abono excede, pero CON abono inicial RD$ 200 solo suma RD$ 800 -> debe pasar!
  const cust = await write('POST', '/api/clientes', {
    nombre: 'Taller El Maestro', limiteCredito: '900',
  });
  const snap0 = await readSnapshot(cloud, 'Prueba');
  const p0 = snap0.state.productos.find(p => p.id === prod.result.id);

  // 1. Factura a crédito de RD$ 1000 sin abono debe rechazarse por límite (900)
  await assert.rejects(
    write('POST', '/api/ventas', {
      cajaId: turn.result.id, clienteId: cust.result.id, versionConfiguracion: snap0.state.configuracionVersion,
      condicion: 'Credito', tipoComprobante: 'B02', metodoPago: 'credito',
      items: [{ productoId: p0.id, versionProducto: p0.version, nivelPrecio: 'precio1', cantidad: '1' }],
    }),
    err => err.status === 409 && /crédito disponible/i.test(err.message),
  );

  // 2. Factura a crédito CON abono inicial >= total (1000) debe rechazarse (debe ser Contado)
  await assert.rejects(
    write('POST', '/api/ventas', {
      cajaId: turn.result.id, clienteId: cust.result.id, versionConfiguracion: snap0.state.configuracionVersion,
      condicion: 'Credito', tipoComprobante: 'B02', metodoPago: 'credito',
      abonoInicial: '1000', metodoAbono: 'efectivo',
      items: [{ productoId: p0.id, versionProducto: p0.version, nivelPrecio: 'precio1', cantidad: '1' }],
    }),
    err => err.status === 400 && /menor que el total/i.test(err.message),
  );

  // 3. Factura a crédito CON abono inicial RD$ 200 en efectivo: pasa límite (800 <= 900), vence en 15 días, entra +200 a caja
  const saleWithAbono = await write('POST', '/api/ventas', {
    cajaId: turn.result.id, clienteId: cust.result.id, versionConfiguracion: snap0.state.configuracionVersion,
    condicion: 'Credito', tipoComprobante: 'B02', metodoPago: 'credito',
    abonoInicial: '200', metodoAbono: 'efectivo',
    items: [{ productoId: p0.id, versionProducto: p0.version, nivelPrecio: 'precio1', cantidad: '1' }],
  });
  assert.ok(saleWithAbono.result.initialPaymentId > 0, 'Debe retornar initialPaymentId');
  const inv1 = saleWithAbono.state.facturas.find(f => f.id === saleWithAbono.result.id);
  assert.equal(inv1.vencimiento, addDaysIso(inv1.fechaISO, 15), 'El vencimiento debe ser exactamente 15 días');
  const abono1 = saleWithAbono.state.abonos.find(a => a.id === saleWithAbono.result.initialPaymentId);
  assert.equal(abono1.ventaId, inv1.id);
  assert.equal(abono1.monto, 200);
  assert.equal(abono1.metodoPago, 'efectivo');
  assert.equal(saleWithAbono.state.clientes.find(c => c.id === cust.result.id).deuda, 800);
  assert.equal(saleWithAbono.state.caja.summary.expected, 1200, 'Fondo 1000 + abono inicial efectivo 200 = 1200');
  assert.equal(saleWithAbono.state.caja.summary.cobros, 200, 'El abono inicial en efectivo suma en cobros de caja');

  // 4. Cuenta de taller facturada a crédito también vence en 15 días
  const pAfter1 = saleWithAbono.state.productos.find(p => p.id === prod.result.id);
  const cust2 = await write('POST', '/api/clientes', { nombre: 'Taller Sin Tope' });
  const ws = await write('POST', '/api/taller', {
    clienteId: cust2.result.id, mecanico: 'Carlos', vehiculo: 'CG200',
    items: [{ productoId: pAfter1.id, versionProducto: pAfter1.version, nivelPrecio: 'precio1', cantidad: '1' }],
  });
  const wsBilled = await write('POST', `/api/taller/${ws.result.id}/facturar`, {
    version: 1, cajaId: turn.result.id, versionConfiguracion: ws.state.configuracionVersion,
    condicion: 'Credito', tipoComprobante: 'B02', metodoPago: 'credito',
  });
  const wsInvoice = wsBilled.state.facturas.find(f => f.id === wsBilled.result.ventaId);
  assert.equal(wsInvoice.vencimiento, addDaysIso(wsInvoice.fechaISO, 15), 'Factura de taller a crédito debe vencer en 15 días');

  // 5. Windows offline SQLite: venta a crédito con abono inicial offline sincroniza sin duplicados ni conflicto
  const remote = (pathUrl, options = {}) => pathUrl === '/api/sync/bootstrap'
    ? readSyncBootstrap(cloud, 'Prueba')
    : writeSyncOperation(cloud, options.body, 'Prueba', ownerActor);
  engine = new DesktopEngine(new DesktopLedger(dir));
  await engine.adopt(await remote('/api/sync/bootstrap'));
  const localSnap = await engine.snapshot();
  const localProd = localSnap.state.productos.find(p => p.codigo === 'CRD-15');
  const localCust = localSnap.state.clientes.find(c => c.nombre === 'Taller Sin Tope');
  const offlineRes = await engine.write('POST', '/api/ventas', {
    databaseId: localSnap.databaseId,
    cajaId: localSnap.state.caja.session.id,
    clienteId: localCust.id,
    versionConfiguracion: localSnap.state.configuracionVersion,
    condicion: 'Credito',
    tipoComprobante: 'B02',
    metodoPago: 'credito',
    abonoInicial: '350',
    metodoAbono: 'transferencia',
    items: [{ productoId: localProd.id, versionProducto: localProd.version, nivelPrecio: 'precio1', cantidad: '1' }],
  }, randomUUID(), ownerActor);
  assert.ok(offlineRes.result.initialPaymentId > 0);

  await engine.synchronize(remote, ownerActor);
  const statusAfterSync = engine.status();
  assert.equal(statusAfterSync.pending, 0, JSON.stringify(statusAfterSync));
  const cloudAfter = await readSnapshot(cloud, 'Prueba');
  const syncedAbono = cloudAfter.state.abonos.find(a => a.monto === 350 && a.metodoPago === 'transferencia');
  assert.ok(syncedAbono, 'El abono inicial offline debe persistirse en la nube');
});

test('E2E navegador: 15 días, abono inicial + gaveta en Ventas/CxC, y flechas ↑↓ en tablas y diálogos', { timeout: 120000 }, async t => {
  const database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  await migrateDatabase(admin);
  await admin.end();
  const pool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  const assets = await mkdtemp(path.join(tmpdir(), 'felix-v1254-ui-'));
  let server, browser;
  t.after(async () => {
    await browser?.close();
    if (server) {
      server.closeAllConnections?.();
      await new Promise(done => server.close(done));
    }
    await pool.end();
    await database.stop();
    await rm(assets, { recursive: true, force: true });
  });

  await buildOperational(assets);
  server = await createApp(pool, { assetsDirectory: pathToFileURL(assets + path.sep) });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const dbId = (await (await fetch(origin + '/api/state')).json()).databaseId;

  const apiWrite = async (resource, payload) => {
    const r = await fetch(origin + '/api/' + resource, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ databaseId: dbId, ...payload }),
    });
    assert.equal(r.status, 200, await r.clone().text());
    return r.json();
  };

  await apiWrite('productos', { codigo: 'PIEZA-01', nombre: 'Bujía NGK Original', costo: '100', precio1: '1000', precio2: '900', precio3: '900', stock: '15' });
  await apiWrite('productos', { codigo: 'PIEZA-02', nombre: 'Filtro de aire Civic', costo: '150', precio1: '500', precio2: '450', precio3: '450', stock: '10' });
  await apiWrite('clientes', { nombre: 'Carlos Mecánica' });

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1366, height: 820 } });
  t.after(() => page.close());

  // Simular escritorio Windows y espiar llamadas reales de apertura de gaveta física RJ11
  let drawerOpens = 0;
  await page.addInitScript(() => { window.__FELIX_DESKTOP__ = true; });
  await page.route('**/api/desktop/printers', route =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ available: true, printers: ['POS-80'], defaultPrinter: 'POS-80', config: { printer: 'POS-80', pin: 'both', autoOpenOnCash: true } }),
    }),
  );
  await page.route('**/api/desktop/drawer/open', route => {
    drawerOpens += 1;
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, printer: 'POS-80' }) });
  });

  // 1. Abrir Caja probando flechas ↑↓ entre las 6 denominaciones precargadas
  await page.goto(origin + '/caja');
  const denom5 = page.getByLabel('Cantidad de RD$ 5', { exact: true });
  await denom5.waitFor({ state: 'visible' });
  await denom5.focus();
  await page.keyboard.press('ArrowDown');
  const activeAfterDown = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
  assert.equal(activeAfterDown, 'Cantidad de RD$ 10', '↓ debe bajar a la siguiente denominación');
  await page.keyboard.press('ArrowUp');
  const activeAfterUp = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
  assert.equal(activeAfterUp, 'Cantidad de RD$ 5', '↑ debe volver a RD$ 5');
  await page.getByRole('button', { name: 'Abrir caja' }).click();
  await page.getByText('Caja abierta').first().waitFor({ state: 'visible' });

  // 2. Ir a Ventas: agregar 2 artículos, probar ↓ desde buscador vacío hacia el carrito
  await page.goto(origin + '/ventas');
  const search = page.locator('[data-sale-search]');
  await search.fill('PIEZA-01');
  await search.press('Enter');
  await search.fill('PIEZA-02');
  await search.press('Enter');
  await page.locator('.sale-cart-qty-input').nth(1).waitFor({ state: 'visible' });
  await search.focus();
  await page.keyboard.press('ArrowDown');
  const inFirstQty = await page.evaluate(() => document.activeElement?.classList.contains('sale-cart-qty-input'));
  assert.equal(inFirstQty, true, '↓ en buscador vacío debe bajar a las líneas del carrito');

  // 3. Seleccionar cliente registrado -> cambia automático a Crédito y muestra 15 días + Abono inicial visible
  await page.getByRole('combobox', { name: 'Cliente' }).click();
  await page.getByRole('option', { name: /Carlos Mecánica/i }).click();
  await page.getByText(/con vencimiento a 15 días/i).waitFor({ state: 'visible' });
  const receivedInput = page.locator('[data-sale-received]');
  await receivedInput.waitFor({ state: 'visible' });

  // 3a. Factura a crédito SIN abono -> NO abre gaveta
  const drawerBeforePureCredit = drawerOpens;
  await page.locator('.sale-checkout-btn').click();
  await page.getByRole('dialog').getByText('F-000001', { exact: true }).waitFor({ state: 'visible' });
  await page.waitForTimeout(150);
  assert.equal(drawerOpens, drawerBeforePureCredit, 'Venta a crédito sin abono NO debe abrir la gaveta');
  await page.getByRole('button', { name: 'Nueva venta' }).click();

  // 3b. Factura a crédito CON abono inicial RD$ 200 en efectivo -> SÍ abre gaveta y muestra abono en recibo
  await search.fill('PIEZA-01');
  await search.press('Enter');
  await page.getByRole('combobox', { name: 'Cliente' }).click();
  await page.getByRole('option', { name: /Carlos Mecánica/i }).click();
  await receivedInput.fill('200');
  await page.getByText('Pendiente en CxC (15 días)').waitFor({ state: 'visible' });
  await page.getByText('RD$ 800.00').first().waitFor({ state: 'visible' });
  const drawerBeforeCreditAbono = drawerOpens;
  await page.locator('.sale-checkout-btn').click();
  const receiptDlg = page.getByRole('dialog');
  await receiptDlg.getByText('Abono inicial (Efectivo)').waitFor({ state: 'visible' });
  await receiptDlg.getByText('RD$ 200.00').first().waitFor({ state: 'visible' });
  await receiptDlg.getByText('RD$ 800.00').first().waitFor({ state: 'visible' });
  await page.waitForTimeout(150);
  assert.equal(drawerOpens, drawerBeforeCreditAbono + 1, 'Venta a crédito con abono inicial SÍ debe abrir la gaveta');
  await page.getByRole('button', { name: 'Nueva venta' }).click();

  // 4. Ir a Cuentas x cobrar: 2 facturas -> probar ↑↓ + Enter para abrir Cobrar y verificar que transferencia abre gaveta
  await page.goto(origin + '/cuentas-por-cobrar');
  await page.locator('tbody > tr').nth(1).waitFor({ state: 'visible' });
  await page.getByRole('main').locator('[data-shortcut-search]').first().focus();
  await page.keyboard.press('ArrowDown');
  const focusedRow1 = await page.evaluate(() => document.activeElement?.tagName === 'TR' && document.activeElement?.getAttribute('data-arrow-focus') === 'true');
  assert.equal(focusedRow1, true, '↓ en Cuentas x cobrar debe enfocar la primera fila');
  await page.keyboard.press('ArrowDown');
  const secondRowText = await page.evaluate(() => document.activeElement?.textContent || '');
  assert.match(secondRowText, /F-00000[12]/, 'Segundo ↓ debe bajar a la segunda factura');
  await page.keyboard.press('Enter');
  const payDialog = page.getByRole('dialog');
  await payDialog.getByText(/Cobrar F-00000/i).waitFor({ state: 'visible' });

  // Cobrar en Transferencia -> también debe abrir la gaveta física
  await payDialog.getByRole('button', { name: 'Transferencia' }).click();
  await payDialog.getByRole('spinbutton').fill('100');
  const drawerBeforeCxc = drawerOpens;
  await payDialog.locator('[data-shortcut-submit="true"]').click();
  await page.getByText('Cobro registrado').waitFor({ state: 'visible' });
  await page.waitForTimeout(150);
  assert.equal(drawerOpens, drawerBeforeCxc + 1, 'Cualquier abono en Cuentas x cobrar (incluso Transferencia) debe abrir la gaveta');

  // 5. Ir a Inventario: probar ↑↓ entre 2 productos + Enter abre modal Editar
  await page.goto(origin + '/inventario');
  await page.locator('tbody > tr').nth(1).waitFor({ state: 'visible' });
  await page.getByRole('main').locator('[data-shortcut-search]').first().focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const invRowText = await page.evaluate(() => document.activeElement?.textContent || '');
  assert.match(invRowText, /PIEZA-0[12]/, '↑↓ en Inventario debe recorrer los productos');
  await page.keyboard.press('Enter');
  await page.getByRole('dialog').getByRole('heading', { name: /Editar/i }).waitFor({ state: 'visible' });
});
