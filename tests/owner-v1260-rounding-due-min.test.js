import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { buildOperational } from '../scripts/build-operational.mjs';
import { migrateDatabase } from '../src/db/migrations.js';
import { createApp } from '../src/server.js';
import { readSnapshot, writeOperation } from '../src/pos/store.js';
import { addMonthsIso } from '../src/pos/account-operations.js';
import { roundSaleTotalCents, saleDocumentTotals, saleLineAmounts } from '../src/domain/sale-pricing.js';
import { DesktopLedger } from '../src/desktop/ledger.js';
import { DesktopEngine } from '../src/desktop/engine.js';
import { CURRENT_BACKUP_VERSION } from '../src/pos/relational-backup.js';
import { readSyncBootstrap, writeSyncOperation } from '../src/pos/sync-operations.js';
import { temporaryPostgres } from './postgres.js';

const ownerActor = { id: 'owner-1260', name: 'Dueño Félix', role: 'dueno' };

test('v1.2.60 unidad: redondeo de 5 en 5 (42.49->40, 42.50->45) y vencimiento +2 meses calendario', () => {
  assert.equal(roundSaleTotalCents(0n), 0n);
  assert.equal(roundSaleTotalCents(1n), 500n);
  assert.equal(roundSaleTotalCents(249n), 500n);
  assert.equal(roundSaleTotalCents(250n), 500n);
  assert.equal(roundSaleTotalCents(4000n), 4000n);
  assert.equal(roundSaleTotalCents(4249n), 4000n);
  assert.equal(roundSaleTotalCents(4250n), 4500n);
  assert.equal(roundSaleTotalCents(4499n), 4500n);
  assert.equal(roundSaleTotalCents(4500n), 4500n);
  assert.equal(roundSaleTotalCents(4749n), 4500n);
  assert.equal(roundSaleTotalCents(4750n), 5000n);

  const l4249 = saleLineAmounts(424900n, 100n, 0n);
  const t4249 = saleDocumentTotals([l4249], 0n, 0n);
  assert.equal(t4249.total, 4000n);
  assert.equal(t4249.roundingAdjustment, -249n);

  const l4250 = saleLineAmounts(425000n, 100n, 0n);
  const t4250 = saleDocumentTotals([l4250], 0n, 0n);
  assert.equal(t4250.total, 4500n);
  assert.equal(t4250.roundingAdjustment, 250n);

  assert.equal(addMonthsIso('2026-12-05', 2), '2027-02-05');
  assert.equal(addMonthsIso('2026-12-31', 2), '2027-02-28');
  assert.equal(addMonthsIso('2027-12-31', 2), '2028-02-29');
  assert.equal(addMonthsIso('2026-01-31', 2), '2026-03-31');
});

test('v1.2.60 API + Windows SQLite offline: compra con vencimiento +2 meses y stockMinimo editable', { timeout: 90000 }, async (t) => {
  const database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  const dir = await mkdtemp(path.join(tmpdir(), 'felix-v1260-sync-'));
  let cloud;
  let ledger;
  let engine;
  t.after(async () => {
    await engine?.pool?.end();
    ledger?.close();
    await cloud?.end();
    await admin.end();
    await database.stop();
    await rm(dir, { recursive: true, force: true });
  });

  await migrateDatabase(admin);
  cloud = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  const init = await readSnapshot(cloud, 'Prueba v1.2.60');
  const write = (method, p, body) =>
    writeOperation(cloud, method, p, { databaseId: init.databaseId, ...body }, randomUUID(), 'Prueba v1.2.60', ownerActor);

  const sup = await write('POST', '/api/suplidores', { nombre: 'Suplidor Sin Días', diasCredito: null });
  const prod = await write('POST', '/api/productos', {
    codigo: 'MIN-01', nombre: 'Bujía Prueba', costo: '100', precio1: '150', precio2: '130', precio3: '130',
    stock: '5', stockMinimo: '2', gravado: false,
  });

  // Compra a crédito sin vencimiento explícito ni diasCredito -> +2 meses exactos; actualiza stockMinimo a 7 y crea nuevo con 12
  const buy = await write('POST', '/api/compras', {
    suplidorId: sup.result.id,
    numero: 'FAC-2M-001',
    fecha: '2026-12-05',
    condicion: 'Credito',
    items: [
      {
        productoId: prod.result.id,
        versionProducto: prod.state.productos.find((p) => p.id === prod.result.id).version,
        codigo: 'MIN-01',
        nombre: 'Bujía Prueba',
        cantidad: '4',
        costo: '100',
        precio1: '150',
        precio2: '130',
        precio3: '130',
        stockMinimo: '7',
      },
      {
        productoId: null,
        versionProducto: null,
        codigo: 'MIN-NEW',
        nombre: 'Filtro Nuevo Min',
        cantidad: '10',
        costo: '50',
        precio1: '80',
        precio2: '70',
        precio3: '70',
        stockMinimo: '12',
      },
    ],
  });
  const savedBuy = buy.state.compras.find((c) => c.id === buy.result.id);
  assert.equal(savedBuy.vencimiento, '2027-02-05');
  assert.equal(buy.state.productos.find((p) => p.codigo === 'MIN-01').stockMinimo, 7);
  assert.equal(buy.state.productos.find((p) => p.codigo === 'MIN-NEW').stockMinimo, 12);

  // Verificar SQLite offline -> sync hacia nube conservando stockMinimo y vencimiento +2 meses
  ledger = new DesktopLedger(dir);
  engine = new DesktopEngine(ledger);
  const remote = async (p, options = {}) => {
    if (p === '/api/sync/bootstrap') return readSyncBootstrap(cloud, 'Prueba v1.2.60', undefined, { backupVersion: CURRENT_BACKUP_VERSION });
    if (p === '/api/sync/operations') {
      return writeSyncOperation(cloud, options.body, 'Prueba v1.2.60', ownerActor, {
        receiptOnly: options.receiptOnly,
        backupVersion: options.backupVersion ?? CURRENT_BACKUP_VERSION,
      });
    }
    throw new Error('Unexpected remote path: ' + p);
  };
  await engine.synchronize(remote, ownerActor);

  const localSnap = await engine.snapshot();
  const localProd = localSnap.state.productos.find((p) => p.codigo === 'MIN-01');
  const offRes = await engine.write('POST', '/api/compras', {
    databaseId: localSnap.databaseId,
    suplidorId: sup.result.id,
    numero: 'FAC-OFF-2M',
    fecha: '2026-12-31',
    condicion: 'Credito',
    items: [{
      productoId: localProd.id,
      versionProducto: localProd.version,
      codigo: 'MIN-01',
      nombre: 'Bujía Prueba',
      cantidad: '3',
      costo: '100',
      precio1: '150',
      precio2: '130',
      precio3: '130',
      stockMinimo: '9',
    }],
  }, randomUUID(), ownerActor);
  assert.equal(offRes.state.productos.find((p) => p.codigo === 'MIN-01').stockMinimo, 9);
  assert.equal(offRes.state.compras.find((c) => c.numero === 'FAC-OFF-2M').vencimiento, '2027-02-28');

  assert.equal(engine.status().pending, 1);
  const syncStatus = await engine.synchronize(remote, ownerActor);
  assert.equal(syncStatus.pending, 0, JSON.stringify(syncStatus));
  assert.equal(syncStatus.conflict, null);
  const cloudAfterSync = await readSnapshot(cloud, 'Prueba v1.2.60');
  assert.equal(cloudAfterSync.state.productos.find((p) => p.codigo === 'MIN-01').stockMinimo, 9);
  assert.equal(cloudAfterSync.state.compras.find((c) => c.numero === 'FAC-OFF-2M').vencimiento, '2027-02-28');
});

test('v1.2.60 E2E navegador: redondeo 5 en 5 en Ventas, vencimiento +2 meses y Mínimo editable en Compras', { timeout: 120000 }, async (t) => {
  const database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  const assets = await mkdtemp(path.join(tmpdir(), 'felix-v1260-e2e-'));
  let pool;
  let server;
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server) {
      server.closeAllConnections?.();
      await new Promise((done) => server.close(done));
    }
    await pool?.end();
    await admin.end();
    await database.stop();
    await rm(assets, { recursive: true, force: true });
  });

  await buildOperational(assets);
  await migrateDatabase(admin);
  pool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  const init = await readSnapshot(pool, 'E2E v1.2.60');
  const write = (method, p, body) =>
    writeOperation(pool, method, p, { databaseId: init.databaseId, ...body }, randomUUID(), 'E2E v1.2.60', ownerActor);

  await write('POST', '/api/caja/abrir', { monto: '1000', nota: 'Turno' });
  await write('POST', '/api/suplidores', { nombre: '01 IMPORTADORA CENTRAL', diasCredito: null });
  await write('POST', '/api/productos', {
    codigo: 'P-4249', nombre: 'Arandela 42.49', costo: '20', precio1: '42.49', precio2: '42.49', precio3: '42.49',
    stock: '20', stockMinimo: '4', gravado: false,
  });
  await write('POST', '/api/productos', {
    codigo: 'P-4250', nombre: 'Tornillo 42.50', costo: '20', precio1: '42.50', precio2: '42.50', precio3: '42.50',
    stock: '20', stockMinimo: '3', gravado: false,
  });

  server = await createApp(pool, {
    assetsDirectory: pathToFileURL(path.resolve(assets) + path.sep),
    databaseLabel: 'E2E v1.2.60',
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const shotsDir = path.join(process.cwd(), 'dist', 'verification', 'owner-v1260');
  await mkdir(shotsDir, { recursive: true });

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 }, locale: 'es-DO' });
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  // 1. Ventas: verificar 42.49 -> RD$ 40.00 y 42.50 -> RD$ 45.00
  await page.goto(origin + '/ventas');
  const search = page.locator('[data-sale-search]');
  await search.waitFor();
  await search.fill('P-4249');
  await search.press('Enter');
  await page.locator('.sale-summary').getByText(/40\.00/).first().waitFor();

  await page.getByRole('button', { name: /Nueva venta|Limpiar/i }).click();
  await search.fill('P-4250');
  await search.press('Enter');
  await page.locator('.sale-summary').getByText(/45\.00/).first().waitFor();

  // 2. Compras: vencimiento a +2 meses y casilla Mínimo prellenada + editable en tabla
  await page.goto(origin + '/compras');
  const main = page.getByRole('main');
  await main.getByRole('combobox', { name: 'Suplidor', exact: true }).click();
  await page.getByRole('option', { name: '01 IMPORTADORA CENTRAL' }).click();
  await main.getByLabel('No. factura del suplidor').fill('FAC-2M-E2E');
  await main.getByLabel('Fecha de factura').fill('2026-12-05');
  assert.equal(await main.locator('#purchase-due-date').inputValue(), '2027-02-05');

  // Seleccionar artículo existente P-4249 -> prellena Mínimo = 4
  const codeInput = main.getByLabel('Código', { exact: true });
  await codeInput.fill('P-4249');
  await codeInput.press('Enter');
  assert.equal(await main.getByLabel('Existencia mínima', { exact: true }).inputValue(), '4');
  await main.getByLabel('Cantidad', { exact: true }).fill('5');
  await main.getByRole('button', { name: 'Agregar', exact: true }).click();

  // Editar Mínimo directo en la fila de la tabla: 4 -> 11
  const rowMinInput = main.getByLabel('Mínimo de la línea').first();
  await rowMinInput.waitFor();
  assert.equal(await rowMinInput.inputValue(), '4');
  await rowMinInput.fill('11');

  // Revisar 0px desbordamiento horizontal en 1366px y tomar captura
  await page.mouse.move(0, 0);
  await page.waitForTimeout(200);
  const overflow1366 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow1366 <= 1, `Compras en 1366px no debe desbordar (overflow=${overflow1366}px)`);
  await page.screenshot({ path: path.join(shotsDir, 'compras-min-2m-1366-light.png') });

  // Subir factura al inventario y confirmar que el mínimo quedó en 11 y el vencimiento en 2027-02-05
  await main.getByRole('button', { name: 'Subir factura al inventario' }).click();
  await page.getByText(/Compra registrada|subida al inventario/i).first().waitFor({ timeout: 15000 });

  const after = await (await fetch(origin + '/api/state')).json();
  const updatedProd = after.state.productos.find((p) => p.codigo === 'P-4249');
  const savedPurchase = after.state.compras.find((c) => c.numero === 'FAC-2M-E2E');
  assert.equal(updatedProd.stockMinimo, 11);
  assert.equal(updatedProd.stock, 25);
  assert.equal(savedPurchase.vencimiento, '2027-02-05');

  assert.deepEqual(errors, [], `Errores inesperados: ${errors.join('; ')}`);
});
