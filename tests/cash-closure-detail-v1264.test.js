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
import { readCashClosureDetail, readSnapshot, writeOperation } from '../src/pos/store.js';
import { CURRENT_BACKUP_VERSION } from '../src/pos/relational-backup.js';
import { readSyncBootstrap, writeSyncOperation } from '../src/pos/sync-operations.js';
import {
  breakdownToRows,
  formatCashBreakdown,
  normalizeCashBreakdown,
  parseCashBreakdownFromDetalle,
} from '../src/pos/cash-operations.js';
import { DesktopLedger } from '../src/desktop/ledger.js';
import { DesktopEngine } from '../src/desktop/engine.js';
import { temporaryPostgres } from './postgres.js';

const ownerActor = { id: 'owner-1264', name: 'Dueño Félix', role: 'dueno' };

test('unidad: desglose de billetes y monedas valida total, formatea y parsea con exactitud', () => {
  const clean = normalizeCashBreakdown({ '2000': 3, '500': 4, '25': 2, '1': 0 }, 805000n);
  assert.deepEqual(clean, { '2000': 3, '500': 4, '25': 2 });
  const text = formatCashBreakdown(clean);
  assert.equal(text, '2000×3, 500×4, 25×2');
  const parsed = parseCashBreakdownFromDetalle(`Esperado: RD$ 8,050.00 · Cuadre exacto · Desglose: ${text}`);
  assert.deepEqual(parsed, clean);
  assert.deepEqual(breakdownToRows(parsed), [
    { denom: 2000, kind: 'billete', qty: 3, subtotal: 6000 },
    { denom: 500, kind: 'billete', qty: 4, subtotal: 2000 },
    { denom: 25, kind: 'moneda', qty: 2, subtotal: 50 },
  ]);
  assert.throws(() => normalizeCashBreakdown({ '2000': 1 }, 500000n), /no coincide/);
  assert.throws(() => normalizeCashBreakdown({ '999': 1 }), /no admitida/);
});

test('API + Windows SQLite offline + redacción cajero: detalle de cierre con billetes, entradas, salidas, cobros y pagos', { timeout: 90000 }, async (t) => {
  const database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  const dir = await mkdtemp(path.join(tmpdir(), 'felix-v1264-sqlite-'));
  let cloud;
  let ledger;
  let engine;
  t.after(async () => {
    if (engine) await engine.close();
    else ledger?.close();
    await cloud?.end();
    await admin.end();
    await database.stop();
    await rm(dir, { recursive: true, force: true });
  });

  await migrateDatabase(admin);
  cloud = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  const init = await readSnapshot(cloud, 'Prueba v1.2.64');
  const write = (method, routePath, body) =>
    writeOperation(cloud, method, routePath, { databaseId: init.databaseId, ...body }, randomUUID(), 'Prueba v1.2.64', ownerActor);

  const sup = await write('POST', '/api/suplidores', { nombre: '01 SUPLIDOR SECRETO SRL' });
  const prod = await write('POST', '/api/productos', {
    codigo: 'CAJ-01', nombre: 'Aceite 20W50', costo: '200', precio1: '500', precio2: '450', precio3: '450', stock: '20',
  });
  const buy = await write('POST', '/api/compras', {
    suplidorId: sup.result.id, numero: 'FAC-SUP-9', condicion: 'Credito',
    items: [{ productoId: prod.result.id, versionProducto: 1, codigo: 'CAJ-01', nombre: 'Aceite 20W50', cantidad: '2', costo: '200', precio1: '500', precio2: '450', precio3: '450' }],
  });

  // Abrir turno con desglose de fondo inicial RD$ 10,600
  const open = await write('POST', '/api/caja/abrir', {
    monto: '10600',
    desglose: { '500': 6, '100': 40, '50': 40, '25': 40, '10': 40, '5': 40 },
  });
  const cajaId = open.result.id;
  let cajaVer = 1;

  // Venta efectivo RD$ 500 + entrada RD$ 1,000 + salida RD$ 300 + pago a suplidor efectivo RD$ 200
  const snapNow = await readSnapshot(cloud, 'Prueba v1.2.64');
  const cashClient = snapNow.state.clientes.find((c) => c.esContado);
  const prodNow = snapNow.state.productos.find((p) => p.codigo === 'CAJ-01');
  const afterSale = await write('POST', '/api/ventas', {
    cajaId, clienteId: cashClient.id, condicion: 'Contado', tipoComprobante: 'B02', metodoPago: 'efectivo',
    versionConfiguracion: snapNow.state.configuracionVersion,
    items: [{ productoId: prodNow.id, versionProducto: prodNow.version, cantidad: 1, nivelPrecio: 'precio1' }],
  });
  cajaVer = afterSale.state.caja.session.version;
  await write('POST', '/api/caja/movimiento', { cajaId, version: cajaVer++, tipo: 'entrada', monto: '1000', concepto: 'Cambio adicional del dueño' });
  await write('POST', '/api/caja/movimiento', { cajaId, version: cajaVer++, tipo: 'salida', monto: '300', concepto: 'Compra de agua y café' });
  await write('POST', '/api/cuentas/pagos', {
    compraId: buy.result.id, version: 1, monto: '200', metodoPago: 'efectivo', cajaId, referencia: 'REC-77', nota: 'Abono mensajero',
  });
  // Esperado: 10600 + 500 + 1000 - 300 - 200 = 11600 -> Contado 11600 (2000x4 + 1000x3 + 500x1 + 100x1)
  const snapBeforeClose = await readSnapshot(cloud, 'Prueba v1.2.64');
  await write('POST', '/api/caja/cerrar', {
    cajaId,
    version: snapBeforeClose.state.caja.session.version,
    conteo: '11600',
    desglose: { '2000': 4, '1000': 3, '500': 1, '100': 1 },
  });

  // 1. Dueño ve billetes, entradas, salidas, pago con nombre del suplidor y desglose inicial
  const ownerDetail = await readCashClosureDetail(cloud, cajaId, { role: 'dueno' });
  assert.equal(ownerDetail.closure.expected, 11600);
  assert.equal(ownerDetail.closure.counted, 11600);
  assert.equal(ownerDetail.closure.difference, 0);
  assert.deepEqual(ownerDetail.closingBreakdown, [
    { denom: 2000, kind: 'billete', qty: 4, subtotal: 8000 },
    { denom: 1000, kind: 'billete', qty: 3, subtotal: 3000 },
    { denom: 500, kind: 'billete', qty: 1, subtotal: 500 },
    { denom: 100, kind: 'billete', qty: 1, subtotal: 100 },
  ]);
  assert.equal(ownerDetail.openingBreakdown.length, 6);
  assert.equal(ownerDetail.movements.length, 3);
  assert.ok(ownerDetail.movements.some((m) => m.type === 'entrada' && m.description === 'Cambio adicional del dueño' && m.amount === 1000));
  assert.ok(ownerDetail.movements.some((m) => m.type === 'salida' && m.description === 'Compra de agua y café' && m.amount === 300));
  assert.ok(ownerDetail.movements.some((m) => m.type === 'pago' && m.description.includes('01 SUPLIDOR SECRETO SRL') && m.amount === 200));

  // 2. Cajero NO ve nombre/referencia del suplidor en pagos
  const cashierDetail = await readCashClosureDetail(cloud, cajaId, { role: 'cajero' });
  const cashierPay = cashierDetail.movements.find((m) => m.type === 'pago');
  assert.equal(cashierPay.description, 'Pago a suplidor');

  // 3. Windows SQLite offline: sincronizar y leer detalle de cierre offline idéntico
  ledger = new DesktopLedger(dir);
  engine = new DesktopEngine(ledger);
  const remote = async (p, opts = {}) => {
    if (p === '/api/sync/bootstrap') return readSyncBootstrap(cloud, 'Prueba v1.2.64', undefined, { backupVersion: CURRENT_BACKUP_VERSION });
    return writeSyncOperation(cloud, opts.body, 'Prueba v1.2.64', ownerActor, { backupVersion: CURRENT_BACKUP_VERSION });
  };
  await engine.synchronize(remote, ownerActor);
  const offlineDetail = await engine.cashClosureDetail(cajaId, 'dueno');
  assert.equal(offlineDetail.closingBreakdown.length, 4);
  assert.equal(offlineDetail.movements.length, 3);
});

test('E2E navegador 13" y móvil: abrir caja, movimientos, cerrar contando billetes y tocar cierre para ver todo el detalle', { timeout: 120000 }, async (t) => {
  const database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  const assets = await mkdtemp(path.join(tmpdir(), 'felix-v1264-e2e-'));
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
  server = await createApp(pool, {
    assetsDirectory: pathToFileURL(assets + path.sep),
    databaseLabel: 'Prueba v1.2.64',
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const origin = 'http://127.0.0.1:' + server.address().port;

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  const verifyDir = path.join(process.cwd(), 'dist', 'verification', 'cash-detail-v1264');
  await mkdir(verifyDir, { recursive: true });

  // 1. Por defecto en Abrir caja: solo las 6 denominaciones base (sin 200, 1,000 ni 2,000)
  await page.goto(origin + '/caja');
  await page.getByLabel('Cantidad de RD$ 500', { exact: true }).waitFor();
  assert.equal(await page.locator('.cash-open-denom-input').count(), 6);
  assert.equal(await page.getByLabel('Cantidad de RD$ 1,000').count(), 0);
  assert.equal(await page.getByLabel('Cantidad de RD$ 2,000').count(), 0);

  // 2. Activar RD$ 1,000 y RD$ 2,000 en Configuración -> Facturación -> Billetes al abrir caja
  await page.goto(origin + '/configuracion?tab=facturacion');
  await page.getByText('Billetes al abrir caja', { exact: true }).waitFor();
  const sw1000 = page.getByRole('switch', { name: 'Billete de RD$ 1,000' });
  const sw2000 = page.getByRole('switch', { name: 'Billete de RD$ 2,000' });
  await sw1000.scrollIntoViewIfNeeded();
  await sw1000.click();
  await page.getByText('+1 activo', { exact: true }).waitFor();
  await sw2000.click();
  await page.getByText('+2 activos', { exact: true }).waitFor();
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(verifyDir, 'config-billetes-apertura-1366.png'), animations: 'disabled' });

  // 3. Volver a Caja: ahora aparecen RD$ 1,000 y RD$ 2,000 en 0 (base intacta en 10,600)
  await page.goto(origin + '/caja');
  await page.getByLabel('Cantidad de RD$ 1,000', { exact: true }).waitFor();
  await page.getByLabel('Cantidad de RD$ 2,000', { exact: true }).waitFor();
  assert.equal(await page.locator('.cash-open-denom-input').count(), 8);
  assert.equal(await page.getByLabel('Fondo inicial', { exact: true }).inputValue(), '10600');
  await page.screenshot({ path: path.join(verifyDir, 'abrir-caja-opcionales-1366.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 1093, height: 640 });
  await page.waitForTimeout(100);
  await page.screenshot({ path: path.join(verifyDir, 'abrir-caja-opcionales-1093x640.png'), animations: 'disabled' });
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.waitForTimeout(100);

  // Abrir caja agregando 1 papeleta de 1,000 y 1 de 2,000 (10,600 + 3,000 = 13,600)
  await page.getByLabel('Cantidad de RD$ 1,000', { exact: true }).fill('1');
  await page.getByLabel('Cantidad de RD$ 2,000', { exact: true }).fill('1');
  assert.equal(await page.getByLabel('Fondo inicial', { exact: true }).inputValue(), '13600');
  await page.getByRole('button', { name: 'Abrir caja' }).click();
  await page.getByText('Caja abierta', { exact: true }).waitFor();

  // Registrar 1 entrada y 1 salida
  await page.getByRole('button', { name: 'Entrada / salida' }).click();
  let dlg = page.getByRole('dialog');
  await dlg.getByRole('button', { name: 'Entrada', exact: true }).click();
  await dlg.getByLabel(/Monto/i).fill('1000');
  await dlg.getByLabel(/Concepto/i).fill('Cambio sencillo banco');
  await dlg.getByRole('button', { name: /Registrar/i }).click();
  await dlg.waitFor({ state: 'hidden' });

  await page.getByRole('button', { name: 'Entrada / salida' }).click();
  dlg = page.getByRole('dialog');
  await dlg.getByRole('button', { name: 'Salida', exact: true }).click();
  await dlg.getByLabel(/Monto/i).fill('400');
  await dlg.getByLabel(/Concepto/i).fill('Pago combustible delivery');
  await dlg.getByRole('button', { name: /Registrar/i }).click();
  await dlg.waitFor({ state: 'hidden' });

  // Cerrar caja contando billetes y monedas: Esperado = 13,600 + 1,000 - 400 = 14,200
  // Conteo: 2000×5 (10000) + 1000×3 (3000) + 500×2 (1000) + 100×1 (100) + 25×4 (100) = 14,200 exactos
  await page.getByRole('button', { name: 'Cerrar caja' }).click();
  const countDlg = page.getByRole('dialog');
  await countDlg.getByLabel('Cantidad de 2000', { exact: true }).fill('5');
  await countDlg.getByLabel('Cantidad de 1000', { exact: true }).fill('3');
  await countDlg.getByLabel('Cantidad de 500', { exact: true }).fill('2');
  await countDlg.getByLabel('Cantidad de 100', { exact: true }).fill('1');
  await countDlg.getByLabel('Cantidad de 25', { exact: true }).fill('4');
  await countDlg.getByRole('button', { name: /Cerrar caja con RD\$\s*14,200/ }).click();
  await countDlg.waitFor({ state: 'hidden' });

  // Hacer clic en el cierre en "Cierres anteriores" -> abre el detalle completo
  const closureRow = page.locator('table tbody tr').first();
  await closureRow.waitFor();
  await closureRow.click();

  const detailDlg = page.getByRole('dialog');
  await detailDlg.getByRole('heading', { name: 'Detalle del cierre de caja' }).waitFor();
  await detailDlg.getByText('Billetes y monedas', { exact: true }).waitFor();
  await detailDlg.getByText('× 5').first().waitFor();
  await detailDlg.getByText('Cambio sencillo banco').waitFor();
  await detailDlg.getByText('Pago combustible delivery').waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0);

  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(verifyDir, 'cierre-detalle-1366-light.png'), animations: 'disabled' });

  // Cambiar a pestaña "Al inicio" y verificar tabla completa incluyendo los billetes de 1,000 y 2,000
  await detailDlg.getByRole('button', { name: 'Al inicio', exact: true }).click();
  await detailDlg.getByText('RD$ 2,000').first().waitFor();
  await detailDlg.getByText('RD$ 1,000').first().waitFor();
  await detailDlg.getByText('Total al inicio · 208 piezas').waitFor();
  await page.screenshot({ path: path.join(verifyDir, 'cierre-detalle-inicio-1366-light.png'), animations: 'disabled' });
  await detailDlg.getByRole('button', { name: 'Al cierre', exact: true }).click();

  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(verifyDir, 'cierre-detalle-1366-dark.png'), animations: 'disabled' });

  // Verificar laptop compacta de 13" a escala 125% (1093x640): todo visible sin scroll del diálogo
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await page.setViewportSize({ width: 1093, height: 640 });
  await page.waitForTimeout(150);
  const fit13 = await detailDlg.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0);
  assert.ok(fit13.scrollWidth <= fit13.clientWidth + 1, `desborde horizontal en 13" (1093x640): ${JSON.stringify(fit13)}`);
  assert.ok(fit13.scrollHeight <= fit13.clientHeight + 2, `requiere scroll vertical en 13" (1093x640): ${JSON.stringify(fit13)}`);
  await page.screenshot({ path: path.join(verifyDir, 'cierre-detalle-13in-1093x640.png'), animations: 'disabled' });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0);
  await page.screenshot({ path: path.join(verifyDir, 'cierre-detalle-mobile-390-light.png'), animations: 'disabled' });

  assert.deepEqual(pageErrors, []);
});
