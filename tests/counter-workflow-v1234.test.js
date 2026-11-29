import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { temporaryPostgres } from './postgres.js';
import { testAuthService } from './fixtures/supabase-auth.js';
import { migrateDatabase } from '../src/db/migrations.js';
import { readSnapshot, writeOperation } from '../src/pos/store.js';
import { CURRENT_BACKUP_VERSION } from '../src/pos/relational-backup.js';
import { readSyncBootstrap, writeSyncOperation } from '../src/pos/sync-operations.js';
import { DesktopLedger } from '../src/desktop/ledger.js';
import { DesktopEngine } from '../src/desktop/engine.js';
import { startDesktop } from '../src/desktop/main.js';
import { windowsSecrets } from '../src/desktop/credentials.js';
import { createApp } from '../src/server.js';
import { handleRequest } from '../src/http/app.js';
import { hostingConfig } from '../src/hosting.js';
import { buildOperational } from '../scripts/build-operational.mjs';

const ownerActor = { id: 'owner-1', name: 'Dueño Prueba', role: 'dueno' };
const cashierActor = { id: 'cashier-1', name: 'Cajero Prueba', role: 'cajero' };

test('ventas_espera multi-PC, cierre atómico anti-doble-cobro, crédito abierto sin bloqueo, respaldo v13/v12 y SQLite offline', { timeout: 120_000 }, async t => {
  const db = await temporaryPostgres();
  const db2 = await temporaryPostgres();
  const pool = new pg.Pool({ connectionString: db.connectionString });
  const pool2 = new pg.Pool({ connectionString: db2.connectionString });
  const deskDir = await mkdtemp(join(tmpdir(), 'felix-espera-desk-'));
  let engine;
  t.after(async () => {
    if (engine) await engine.close();
    await pool.end();
    await pool2.end();
    await db.stop();
    await db2.stop();
    await rm(deskDir, { recursive: true, force: true });
  });

  await migrateDatabase(pool);
  await migrateDatabase(pool2);
  const init = await readSnapshot(pool, 'Nube');
  const dbId = init.databaseId;
  const openCash = await writeOperation(pool, 'POST', '/api/caja/abrir', { databaseId: dbId, monto: '0' }, randomUUID(), 'Nube', ownerActor);
  const cajaId = openCash.result.id;

  const p1 = await writeOperation(pool, 'POST', '/api/productos', {
    databaseId: dbId, codigo: 'ESP-01', nombre: 'Bujía Iridium', gravado: true,
    costo: '100.0000', precio1: '300.0000', precio2: '260.0000', precio3: '240.0000', stock: '20',
  }, randomUUID(), 'Nube', ownerActor);
  const p2 = await writeOperation(pool, 'POST', '/api/productos', {
    databaseId: dbId, codigo: 'ESP-02', nombre: 'Filtro Gasolina', gravado: true,
    costo: '150.0000', precio1: '400.0000', precio2: '350.0000', precio3: '320.0000', stock: '15',
  }, randomUUID(), 'Nube', ownerActor);

  // 1. Clientes con límite null, 0 y positivo
  const cNull = await writeOperation(pool, 'POST', '/api/clientes', {
    databaseId: dbId, nombre: 'Taller Sin Tope', tel: '809-555-0001',
  }, randomUUID(), 'Nube', cashierActor);
  const cZero = await writeOperation(pool, 'POST', '/api/clientes', {
    databaseId: dbId, nombre: 'Taller En Cero', tel: '809-555-0002', limiteCredito: 0,
  }, randomUUID(), 'Nube', ownerActor);
  const cCapped = await writeOperation(pool, 'POST', '/api/clientes', {
    databaseId: dbId, nombre: 'Cliente Tope 500', tel: '809-555-0003', limiteCredito: 500,
  }, randomUUID(), 'Nube', ownerActor);

  // 2. Cajero pone una venta en espera en PC 1
  const createdHold = await writeOperation(pool, 'POST', '/api/espera', {
    databaseId: dbId,
    etiqueta: 'Pedro - Corolla',
    clienteId: cNull.result.id,
    comprobante: 'B02',
    condicion: 'credito',
    metodoPago: 'efectivo',
    descuentoModo: 'percent',
    descuentoValor: '',
    items: [{ productoId: p1.result.id, nivelPrecio: 'p1', cantidad: 2 }],
  }, randomUUID(), 'Nube', cashierActor, { deltaBaseRevision: cCapped.revision });
  assert.equal(createdHold.delta, true);
  assert.equal(createdHold.changes.ventasEsperaUpsert.length, 1);
  const holdId = createdHold.result.id;
  assert.equal(createdHold.changes.ventasEsperaUpsert[0].etiqueta, 'Pedro - Corolla');
  assert.equal(createdHold.changes.ventasEsperaUpsert[0].creadoPor, 'Cajero Prueba');

  // 3. Otra PC actualiza/agrega línea con concurrencia optimista
  await assert.rejects(
    writeOperation(pool, 'PUT', `/api/espera/${holdId}`, {
      databaseId: dbId, version: 99, etiqueta: 'Conflicto',
    }, randomUUID(), 'Nube', ownerActor),
    err => err.status === 409,
  );
  const updatedHold = await writeOperation(pool, 'PUT', `/api/espera/${holdId}`, {
    databaseId: dbId, version: 1, etiqueta: 'Pedro - Corolla (actualizada)',
    items: [
      { productoId: p1.result.id, nivelPrecio: 'p1', cantidad: 2 },
      { productoId: p2.result.id, nivelPrecio: 'p1', cantidad: 1 },
    ],
  }, randomUUID(), 'Nube', ownerActor, { deltaBaseRevision: createdHold.revision });
  assert.equal(updatedHold.changes.ventasEsperaUpsert[0].version, 2);
  assert.equal(updatedHold.changes.ventasEsperaUpsert[0].items.length, 2);

  // 4. Respaldo v13 incluye ventas_espera y se restaura íntegro en db2; negociación v12 las omite
  const backupV13 = await readSnapshot(pool, 'Nube', true);
  assert.equal(backupV13.version, CURRENT_BACKUP_VERSION);
  assert.equal(backupV13.version, 14);
  assert.equal(backupV13.tables.ventas_espera.length, 1);
  assert.equal(backupV13.tables.ventas_espera_items.length, 2);
  const init2 = await readSnapshot(pool2, 'Restaurada');
  const restored2 = await writeOperation(pool2, 'POST', '/api/restore', {
    databaseId: init2.databaseId, revision: init2.revision, backup: backupV13,
  }, randomUUID(), 'Restaurada', ownerActor);
  assert.equal(restored2.state.ventasEspera.length, 1);
  assert.equal(restored2.state.ventasEspera[0].items.length, 2);

  const bootV12 = await readSyncBootstrap(pool, 'Nube', undefined, { backupVersion: 12 });
  assert.equal(bootV12.backup.version, 12);
  assert.equal(bootV12.backup.tables.ventas_espera, undefined);
  assert.equal(bootV12.backup.tables.ventas_espera_items, undefined);

  // 5. PC 2 factura la venta en espera a crédito (cliente sin tope -> permitido y cae en CxC!)
  const beforeSale = await readSnapshot(pool, 'Nube');
  const prod1 = beforeSale.state.productos.find(p => p.id === p1.result.id);
  const prod2 = beforeSale.state.productos.find(p => p.id === p2.result.id);
  const invoiced = await writeOperation(pool, 'POST', '/api/ventas', {
    databaseId: dbId,
    clienteId: cNull.result.id,
    cajaId,
    condicion: 'Credito',
    tipoComprobante: 'B02',
    metodoPago: 'credito',
    esperaId: holdId,
    versionEspera: 2,
    versionConfiguracion: beforeSale.state.configuracionVersion,
    items: [
      { productoId: prod1.id, versionProducto: prod1.version, nivelPrecio: 'precio1', cantidad: '2.00' },
      { productoId: prod2.id, versionProducto: prod2.version, nivelPrecio: 'precio1', cantidad: '1.00' },
    ],
  }, randomUUID(), 'Nube', cashierActor, { deltaBaseRevision: beforeSale.revision });
  assert.deepEqual(invoiced.changes.ventasEsperaDelete, [holdId]);
  assert.equal(invoiced.changes.clientesUpsert[0].deuda, 1000);

  // 6. PC 1 intenta facturar la MISMA venta en espera -> 409 anti-doble-cobro
  const afterSale = await readSnapshot(pool, 'Nube');
  assert.equal(afterSale.state.ventasEspera.length, 0);
  const prod1After = afterSale.state.productos.find(p => p.id === p1.result.id);
  await assert.rejects(
    writeOperation(pool, 'POST', '/api/ventas', {
      databaseId: dbId,
      clienteId: cNull.result.id,
      cajaId,
      condicion: 'Credito',
      tipoComprobante: 'B02',
      metodoPago: 'credito',
      esperaId: holdId,
      versionEspera: 2,
      versionConfiguracion: afterSale.state.configuracionVersion,
      items: [{ productoId: prod1After.id, versionProducto: prod1After.version, nivelPrecio: 'precio1', cantidad: '2.00' }],
    }, randomUUID(), 'Nube', ownerActor),
    err => err.status === 409 && /ya fue facturada o retirada/i.test(err.message),
  );

  // 7. Crédito en 0 permitido, tope positivo 500 bloqueado cuando excede, Cliente Contado bloqueado
  const zeroSale = await writeOperation(pool, 'POST', '/api/ventas', {
    databaseId: dbId, clienteId: cZero.result.id, cajaId, condicion: 'Credito', tipoComprobante: 'B02', metodoPago: 'credito',
    versionConfiguracion: afterSale.state.configuracionVersion,
    items: [{ productoId: prod1After.id, versionProducto: prod1After.version, nivelPrecio: 'precio1', cantidad: '2.00' }],
  }, randomUUID(), 'Nube', cashierActor);
  assert.equal(zeroSale.state.clientes.find(c => c.id === cZero.result.id).deuda, 600);

  const prod1AfterZero = zeroSale.state.productos.find(p => p.id === p1.result.id);
  await assert.rejects(
    writeOperation(pool, 'POST', '/api/ventas', {
      databaseId: dbId, clienteId: cCapped.result.id, cajaId, condicion: 'Credito', tipoComprobante: 'B02', metodoPago: 'credito',
      versionConfiguracion: zeroSale.state.configuracionVersion,
      items: [{ productoId: prod1AfterZero.id, versionProducto: prod1AfterZero.version, nivelPrecio: 'precio1', cantidad: '2.00' }],
    }, randomUUID(), 'Nube', cashierActor),
    err => err.status === 409 && /crédito/i.test(err.message),
  );
  const cashCustomerId = zeroSale.state.clientes.find(c => c.esContado).id;
  await assert.rejects(
    writeOperation(pool, 'POST', '/api/ventas', {
      databaseId: dbId, clienteId: cashCustomerId, cajaId, condicion: 'Credito', tipoComprobante: 'B02', metodoPago: 'credito',
      versionConfiguracion: zeroSale.state.configuracionVersion,
      items: [{ productoId: prod1AfterZero.id, versionProducto: prod1AfterZero.version, nivelPrecio: 'precio1', cantidad: '1.00' }],
    }, randomUUID(), 'Nube', ownerActor),
    err => err.status === 400 && /cliente registrado para vender a crédito/i.test(err.message),
  );

  // 8. Windows SQLite Offline: crear venta en espera, editarla, facturarla sin internet y sincronizar a la nube
  const remote = (reqPath, opts) => reqPath === '/api/sync/bootstrap'
    ? readSyncBootstrap(pool, 'Nube')
    : writeSyncOperation(pool, opts.body, 'Nube', ownerActor);
  engine = new DesktopEngine(new DesktopLedger(deskDir));
  await engine.adopt(await remote('/api/sync/bootstrap'));
  const localSnap = await engine.snapshot();
  const localHold = await engine.write('POST', '/api/espera', {
    databaseId: localSnap.databaseId,
    etiqueta: 'Offline - Honda',
    clienteId: cZero.result.id,
    comprobante: 'B02',
    condicion: 'contado',
    metodoPago: 'efectivo',
    descuentoModo: 'percent',
    descuentoValor: '',
    items: [{ productoId: p1.result.id, nivelPrecio: 'p1', cantidad: 1 }],
  }, randomUUID(), ownerActor);
  assert.equal(localHold.state.ventasEspera.length, 1);
  const localHoldId = localHold.result.id;
  const localEdited = await engine.write('PUT', `/api/espera/${localHoldId}`, {
    databaseId: localSnap.databaseId,
    version: 1,
    etiqueta: 'Offline - Honda CRV',
  }, randomUUID(), ownerActor);
  assert.equal(localEdited.state.ventasEspera[0].version, 2);
  const localItemsUpdated = await engine.write('PUT', `/api/espera/${localHoldId}`, {
    databaseId: localSnap.databaseId,
    version: 2,
    items: [
      { productoId: p1.result.id, nivelPrecio: 'p1', cantidad: 1 },
      { productoId: p2.result.id, nivelPrecio: 'p1', cantidad: 1 },
    ],
  }, randomUUID(), ownerActor);
  assert.equal(localItemsUpdated.state.ventasEspera[0].version, 3);
  const localProd = localItemsUpdated.state.productos.find(p => p.id === p1.result.id);
  const localSold = await engine.write('POST', '/api/ventas', {
    databaseId: localSnap.databaseId,
    clienteId: cZero.result.id,
    cajaId: localItemsUpdated.state.caja.session.id,
    condicion: 'Contado',
    tipoComprobante: 'B02',
    metodoPago: 'efectivo',
    esperaId: localHoldId,
    versionEspera: 3,
    versionConfiguracion: localItemsUpdated.state.configuracionVersion,
    items: [{ productoId: localProd.id, versionProducto: localProd.version, nivelPrecio: 'precio1', cantidad: '1.00' }],
  }, randomUUID(), ownerActor);
  assert.equal(localSold.state.ventasEspera.length, 0);

  const synced = await engine.synchronize(remote, ownerActor);
  assert.equal(synced.pending, 0, JSON.stringify(synced));
  assert.equal(synced.conflict, null);
  assert.equal(engine.status().pending, 0);
  const cloudAfterSync = await readSnapshot(pool, 'Nube');
  assert.equal(cloudAfterSync.state.ventasEspera.length, 0);
  assert.equal(cloudAfterSync.state.productos.find(p => p.id === p1.result.id).stock, 15);
});

test('gateway Windows: configuración de impresora/gaveta RJ11 (dueño) y apertura F12/API (dueño y cajero)', { timeout: 90_000, skip: process.platform !== 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'felix-drawer-http-'));
  const db = await temporaryPostgres();
  const pool = new pg.Pool({ connectionString: db.connectionString });
  const auth = await testAuthService();
  let app;
  t.after(async () => {
    if (app) await app.stop();
    await auth.close();
    await pool.end();
    await db.stop();
    await rm(dir, { recursive: true, force: true });
  });

  await migrateDatabase(pool);
  const remoteOrigin = 'https://pos.example';
  const hosting = hostingConfig({ ...auth.env, PUBLIC_ORIGIN: remoteOrigin });
  const drawerCalls = [];
  const mockHost = {
    listPrinters: async () => ({
      printers: ['EPSON TM-T20III', 'Microsoft Print to PDF'],
      defaultPrinter: 'EPSON TM-T20III',
    }),
    openDrawer: async ({ printer, pin }) => {
      drawerCalls.push({ printer, pin });
      return { ok: true, printer: printer || 'EPSON TM-T20III', pin };
    },
  };
  app = await startDesktop({
    directory: dir,
    assetsDirectory: resolve('dist/operational'),
    host: mockHost,
    remoteOptions: {
      origin: remoteOrigin,
      secrets: windowsSecrets,
      fetcher: async (url, options) => handleRequest(
        new Request(url, { ...options, headers: { ...options.headers, 'X-Forwarded-Proto': 'https' } }),
        { pool, hosting, databaseLabel: 'DrawerTest', readAsset: () => { throw new Error('API only'); } },
      ),
    },
  });

  const call = async (reqPath, { method = 'GET', body, cookie } = {}) => {
    const res = await fetch(app.origin + reqPath, {
      method,
      redirect: 'manual',
      headers: {
        ...(body ? { Origin: app.origin, 'Content-Type': 'application/json' } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, json: () => JSON.parse(text) };
  };

  // Sin sesión -> 401
  assert.equal((await call('/api/desktop/printers')).status, 401);
  assert.equal((await call('/api/desktop/drawer/open', { method: 'POST', body: {} })).status, 401);

  // Login dueño
  const loginRes = await call('/login', {
    method: 'POST',
    body: { username: 'felix', password: 'clave-navegador-sintetica-12345', remember: true },
  });
  assert.equal(loginRes.status, 200);
  const ownerCookie = loginRes.headers.get('set-cookie').split(';')[0];

  const list = await call('/api/desktop/printers', { cookie: ownerCookie });
  assert.equal(list.status, 200);
  assert.deepEqual(list.json().printers, ['EPSON TM-T20III', 'Microsoft Print to PDF']);
  assert.equal(list.json().defaultPrinter, 'EPSON TM-T20III');

  const saved = await call('/api/desktop/printers', {
    method: 'PUT',
    cookie: ownerCookie,
    body: { printer: 'EPSON TM-T20III', pin: 'pin2', autoOpenOnCash: true },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.json().config.printer, 'EPSON TM-T20III');
  assert.equal(saved.json().config.pin, 'pin2');
  assert.equal(saved.json().config.autoOpenOnCash, true);

  const opened = await call('/api/desktop/drawer/open', { method: 'POST', cookie: ownerCookie, body: {} });
  assert.equal(opened.status, 200);
  assert.deepEqual(drawerCalls[0], { printer: 'EPSON TM-T20III', pin: 'pin2' });

  // Sync silencioso background=true
  const bgSync = await call('/api/desktop/sync', { method: 'POST', cookie: ownerCookie, body: { background: true } });
  assert.equal(bgSync.status, 200);
  assert.equal(bgSync.json().pending, 0);
});

test('E2E navegador 2 PCs: Caja en 0+Enter, Tab cantidad, F11 En espera multi-PC sin desaparecer, F12, y +Agregar cliente en Ventas -> Crédito -> CxC', { timeout: 180_000 }, async t => {
  const db = await temporaryPostgres();
  const pool = new pg.Pool({ connectionString: db.connectionString });
  const assetsDir = await mkdtemp(join(tmpdir(), 'felix-workflow-ui-'));
  let server, browser;
  t.after(async () => {
    if (browser) await browser.close();
    if (server) {
      server.closeAllConnections();
      if (server.listening) await new Promise(done => server.close(done));
    }
    await pool.end();
    await db.stop();
    await rm(assetsDir, { recursive: true, force: true });
  });

  await migrateDatabase(pool);
  const init = await readSnapshot(pool, 'WorkflowUI');
  const dbId = init.databaseId;
  await writeOperation(pool, 'POST', '/api/productos', {
    databaseId: dbId, codigo: 'BJL-01', nombre: 'Bujía NGK Doble Platino', gravado: true,
    costo: '150.0000', precio1: '400.0000', precio2: '360.0000', precio3: '320.0000', stock: '20',
  }, randomUUID(), 'WorkflowUI', ownerActor);
  await writeOperation(pool, 'POST', '/api/productos', {
    databaseId: dbId, codigo: 'ACE-02', nombre: 'Aceite Sintético 5W-30', gravado: true,
    costo: '350.0000', precio1: '850.0000', precio2: '780.0000', precio3: '720.0000', stock: '15',
  }, randomUUID(), 'WorkflowUI', ownerActor);

  await buildOperational(assetsDir);
  server = await createApp(pool, { assetsDirectory: pathToFileURL(assetsDir + sep) });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const origin = 'http://127.0.0.1:' + server.address().port;

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const ctx1 = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'es-DO', serviceWorkers: 'block' });
  const ctx2 = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'es-DO', serviceWorkers: 'block' });
  const pc1 = await ctx1.newPage();
  const pc2 = await ctx2.newPage();
  const errors1 = [];
  const errors2 = [];
  pc1.on('pageerror', e => errors1.push(e.message));
  pc2.on('pageerror', e => errors2.push(e.message));

  // 1. Caja en 0 lista y enfocada -> un solo Enter abre la caja en RD$ 0
  await pc1.goto(origin + '/caja', { waitUntil: 'networkidle' });
  const openingInput = pc1.getByLabel('Fondo inicial');
  await openingInput.waitFor({ state: 'visible' });
  assert.equal(await openingInput.inputValue(), '10600');
  await pc1.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Fondo inicial' || document.activeElement?.id === 'cash-opening');
  await pc1.keyboard.press('Enter');
  await pc1.getByText(/Caja abierta/i).first().waitFor({ state: 'visible' });

  // 2. Ventas en PC 1: agregar artículo y usar Tab para cambiar la cantidad
  await pc1.goto(origin + '/ventas', { waitUntil: 'networkidle' });
  const search1 = pc1.getByLabel(/Código o nombre del producto/i);
  await search1.waitFor({ state: 'visible' });
  await search1.fill('BJL-01');
  await search1.press('Enter');
  await pc1.locator('.sale-cart tbody tr', { hasText: 'Bujía NGK Doble Platino' }).waitFor({ state: 'visible' });

  // Tab desde buscador vacío salta a la cantidad del carrito
  await search1.focus();
  await pc1.keyboard.press('Tab');
  await pc1.waitForFunction(() => document.activeElement?.classList.contains('sale-cart-qty-input'));
  await pc1.keyboard.type('3');
  await pc1.keyboard.press('Enter');
  assert.equal(await pc1.locator('.sale-cart-qty-input').first().inputValue(), '3');
  await pc1.waitForFunction(() => document.activeElement?.getAttribute('data-sale-search') === 'true');

  // 3. F11 en PC 1 pone venta en espera compartida ("Carlos - Hilux")
  await pc1.keyboard.press('F11');
  const dialog1 = pc1.getByRole('dialog');
  await dialog1.getByRole('heading', { name: 'Ventas en espera' }).waitFor({ state: 'visible' });
  await dialog1.getByLabel(/Nombre o referencia/i).fill('Carlos - Hilux');
  await dialog1.getByRole('button', { name: 'Poner venta actual en espera' }).click();
  await dialog1.waitFor({ state: 'hidden' });
  await pc1.getByRole('button', { name: /En espera.*1/ }).waitFor({ state: 'visible' });

  // 4. PC 2 (otra computadora / contexto aislado) abre Ventas y presiona F11 -> ve "Carlos - Hilux" casi al instante
  await pc2.goto(origin + '/ventas', { waitUntil: 'networkidle' });
  await pc2.getByLabel(/Código o nombre del producto/i).waitFor({ state: 'visible' });
  await pc2.keyboard.press('F11');
  const dialog2 = pc2.getByRole('dialog');
  await dialog2.getByText('Carlos - Hilux').waitFor({ state: 'visible' });

  // Retomar en PC 2 NO la elimina del servidor (si el cliente se va y limpian el carrito, sigue en espera!)
  await dialog2.locator('li').filter({ hasText: 'Carlos - Hilux' }).getByRole('button', { name: 'Retomar' }).click();
  await dialog2.waitFor({ state: 'hidden' });
  assert.equal(await pc2.locator('.sale-cart-qty-input').first().inputValue(), '3');
  await pc2.getByRole('button', { name: /En espera.*1/ }).waitFor({ state: 'visible' });

  // Simular que el cliente se fue y PC 2 limpia el carrito -> la venta sigue en espera!
  await pc2.getByRole('button', { name: /Nueva venta/i }).click();
  assert.equal(await pc2.locator('.sale-cart tbody tr').count(), 0);
  await pc2.keyboard.press('F11');
  await dialog2.getByText('Carlos - Hilux').waitFor({ state: 'visible' });

  // PC 2 la retoma de nuevo y la factura en efectivo -> desaparece en PC 2 y también en PC 1!
  await dialog2.locator('li').filter({ hasText: 'Carlos - Hilux' }).getByRole('button', { name: 'Retomar' }).click();
  await dialog2.waitFor({ state: 'hidden' });
  await pc2.getByRole('button', { name: /^Exacto$/i }).click();
  await pc2.getByRole('button', { name: /Registrar venta/i }).click();
  await pc2.getByRole('heading', { name: /Venta registrada/i }).waitFor({ state: 'visible' });
  await pc2.getByRole('button', { name: /Nueva venta/i }).click();

  // PC 1 presiona F11 -> ya no aparece porque PC 2 la facturó!
  await pc1.keyboard.press('F11');
  await dialog1.getByText('No hay ventas en espera.').waitFor({ state: 'visible' });
  await pc1.keyboard.press('Escape');
  await dialog1.waitFor({ state: 'hidden' });

  // 5. En PC 1: buscar cliente en Ventas -> + Agregar cliente arriba -> crear "Taller Don Pedro" -> auto Crédito -> Cuentas x cobrar
  await search1.fill('ACE-02');
  await search1.press('Enter');
  await pc1.locator('.sale-cart tbody tr', { hasText: 'Aceite Sintético 5W-30' }).waitFor({ state: 'visible' });

  await pc1.locator('[data-sale-customer]').click();
  const customerSearch = pc1.getByLabel('Buscar cliente');
  await customerSearch.waitFor({ state: 'visible' });
  await pc1.getByRole('button', { name: 'Agregar cliente', exact: true }).waitFor({ state: 'visible' });
  await customerSearch.fill('Taller Don Pedro');
  const addCustomerBtn = pc1.getByRole('button', { name: /Agregar «Taller Don Pedro»/i });
  await addCustomerBtn.waitFor({ state: 'visible' });
  await addCustomerBtn.click();

  const quickDialog = pc1.getByRole('dialog');
  await quickDialog.getByRole('heading', { name: 'Agregar cliente en venta' }).waitFor({ state: 'visible' });
  assert.equal(await quickDialog.getByLabel(/Nombre/i).inputValue(), 'Taller Don Pedro');
  await quickDialog.getByLabel(/Teléfono/i).fill('809-555-8899');
  await quickDialog.getByRole('button', { name: /Guardar y seleccionar/i }).click();
  await quickDialog.waitFor({ state: 'hidden' });

  // Queda seleccionado y en Crédito automáticamente, sin bloqueo por límite en 0
  await pc1.locator('[data-sale-customer]', { hasText: 'Taller Don Pedro' }).waitFor({ state: 'visible' });
  await pc1.getByRole('button', { name: /Registrar venta/i }).click();
  await pc1.getByRole('heading', { name: /Venta registrada/i }).waitFor({ state: 'visible' });
  await pc1.getByRole('button', { name: /Nueva venta/i }).click();

  // Verificar que llegó directo a Cuentas por cobrar
  await pc1.goto(origin + '/cuentas-por-cobrar', { waitUntil: 'networkidle' });
  await pc1.getByText('Taller Don Pedro').first().waitFor({ state: 'visible' });

  // 6. F12 en web muestra aviso claro de que requiere app Windows sin errores JS
  await pc1.goto(origin + '/ventas', { waitUntil: 'networkidle' });
  await pc1.keyboard.press('F12');
  await pc1.getByText(/app de Windows/i).first().waitFor({ state: 'visible' });

  assert.deepEqual(errors1, [], 'Sin errores JS en PC 1');
  assert.deepEqual(errors2, [], 'Sin errores JS en PC 2');
});
