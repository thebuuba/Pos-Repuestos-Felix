import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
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
import { CURRENT_BACKUP_VERSION } from '../src/pos/relational-backup.js';
import { readSyncBootstrap, writeSyncOperation } from '../src/pos/sync-operations.js';
import { allowedOperation, redactBootstrapForRole, redactSnapshotForRole } from '../src/pos/roles.js';
import { DesktopLedger } from '../src/desktop/ledger.js';
import { DesktopEngine } from '../src/desktop/engine.js';
import { roundSaleTotalCents, saleDocumentTotals, saleLineAmounts } from '../src/domain/sale-pricing.js';
import { calculateCascadeFromCost, calculateFormula } from '../src/domain/pricing.js';
import { temporaryPostgres } from './postgres.js';

const ownerActor = { id: 'owner-1256', name: 'Dueño Prueba', role: 'dueno' };

test('redondeo de 5 en 5 en ventas (42.49->40, 42.50->45), fórmulas y respaldo v17', { timeout: 60000 }, async t => {
  // 1. Dominio ventas (de 5 en 5: residuo <= 2.49 baja, >= 2.50 sube)
  assert.equal(roundSaleTotalCents(0n), 0n);
  assert.equal(roundSaleTotalCents(1n), 500n);
  assert.equal(roundSaleTotalCents(249n), 500n);
  assert.equal(roundSaleTotalCents(250n), 500n);
  assert.equal(roundSaleTotalCents(4249n), 4000n);
  assert.equal(roundSaleTotalCents(4250n), 4500n);
  assert.equal(roundSaleTotalCents(4749n), 4500n);
  assert.equal(roundSaleTotalCents(4750n), 5000n);
  assert.equal(roundSaleTotalCents(10249n), 10000n);
  assert.equal(roundSaleTotalCents(10250n), 10500n);

  const lDown = saleLineAmounts(424900n, 100n, 0n); // RD$ 42.49 -> RD$ 40.00
  assert.equal(saleDocumentTotals([lDown], 0n, 0n).total, 4000n);
  const lUp = saleLineAmounts(425000n, 100n, 0n); // RD$ 42.50 -> RD$ 45.00
  assert.equal(saleDocumentTotals([lUp], 0n, 0n).total, 4500n);

  // 2. Dominio fórmulas de precios (pasos 1, 5, 10, 25)
  const flat = { costFactor: 1, margins: { p1: 0, p2: 0, p3: 0 } };
  assert.equal(calculateFormula('100.50', flat, 1).prices.p1, '100.00');
  assert.equal(calculateFormula('100.51', flat, 1).prices.p1, '101.00');
  assert.equal(calculateFormula('102.50', flat, 5).prices.p1, '100.00');
  assert.equal(calculateFormula('102.51', flat, 5).prices.p1, '105.00');
  assert.equal(calculateFormula('105.00', flat, 10).prices.p1, '100.00');
  assert.equal(calculateFormula('105.01', flat, 10).prices.p1, '110.00');
  assert.equal(calculateFormula('112.50', flat, 25).prices.p1, '100.00');
  assert.equal(calculateFormula('112.51', flat, 25).prices.p1, '125.00');
  const casc = calculateCascadeFromCost('100.50', { costFactor: 1, margins: { p2: 0, p1: 0, p3: 0 } }, 1);
  assert.equal(casc.prices.p2, '100.00');
  assert.equal(casc.prices.p1, '100.00');

  // 3. API transaccional + restore round-trip con ventas .50 abajo y .51 arriba
  const database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  let pool;
  t.after(async () => {
    await pool?.end();
    await admin.end();
    await database.stop();
  });
  await migrateDatabase(admin);
  pool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  const init = await readSnapshot(pool, 'Prueba');
  const write = (method, p, body) =>
    writeOperation(pool, method, p, { databaseId: init.databaseId, ...body }, randomUUID(), 'Prueba', ownerActor);

  const turn = await write('POST', '/api/caja/abrir', { monto: '1000', nota: 'Turno' });
  const cashCustomer = init.state.clientes.find(c => c.esContado);
  const pDown = await write('POST', '/api/productos', {
    codigo: 'RND-DOWN', nombre: 'Pieza 42.49', costo: '20', precio1: '42.49', precio2: '42.49', precio3: '42.49', stock: '10', gravado: false,
  });
  const pUp = await write('POST', '/api/productos', {
    codigo: 'RND-UP', nombre: 'Pieza 42.50', costo: '20', precio1: '42.50', precio2: '42.50', precio3: '42.50', stock: '10', gravado: false,
  });

  const sDown = await write('POST', '/api/ventas', {
    clienteId: cashCustomer.id, condicion: 'Contado', tipoComprobante: 'B02',
    cajaId: turn.result.id, metodoPago: 'efectivo',
    items: [{ productoId: pDown.result.id, cantidad: 1, nivelPrecio: 'precio1' }],
  });
  assert.equal(sDown.state.facturas.find(f => f.id === sDown.result.id).total, 40);

  const sUp = await write('POST', '/api/ventas', {
    clienteId: cashCustomer.id, condicion: 'Contado', tipoComprobante: 'B02',
    cajaId: turn.result.id, metodoPago: 'efectivo',
    items: [{ productoId: pUp.result.id, cantidad: 1, nivelPrecio: 'precio1' }],
  });
  assert.equal(sUp.state.facturas.find(f => f.id === sUp.result.id).total, 45);

  const backup = await readSnapshot(pool, 'Prueba', true);
  assert.equal(backup.version, CURRENT_BACKUP_VERSION);
  assert.ok(backup.version >= 17);
  const latestSnap = await readSnapshot(pool, 'Prueba');
  const restored = await writeOperation(pool, 'POST', '/api/restore', {
    databaseId: latestSnap.databaseId, revision: latestSnap.revision, backup,
  }, randomUUID(), 'Prueba', ownerActor);
  assert.ok(restored.databaseId);
});

test('compras en espera: API, roles de cajero y sincronización offline Windows SQLite', { timeout: 90000 }, async t => {
  const database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  const dir = await mkdtemp(path.join(tmpdir(), 'felix-held-purchase-'));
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
  const init = await readSnapshot(cloud, 'Nube');
  const writeCloud = (method, p, body) =>
    writeOperation(cloud, method, p, { databaseId: init.databaseId, ...body }, randomUUID(), 'Nube', ownerActor);

  const sup = await writeCloud('POST', '/api/suplidores', { nombre: 'Suplidor Nacional', diasCredito: 30 });
  const prod = await writeCloud('POST', '/api/productos', {
    codigo: 'CMP-01', nombre: 'Banda Freno Trasera', costo: '200', precio1: '350', precio2: '300', precio3: '300', stock: '5',
  });

  // 1. Permisos y redacción de cajero
  assert.equal(allowedOperation('cajero', 'POST', '/api/compras-espera'), false);
  assert.equal(allowedOperation('cajero', 'PUT', '/api/compras-espera/1'), false);
  assert.equal(allowedOperation('cajero', 'DELETE', '/api/compras-espera/1'), false);
  assert.equal(allowedOperation('dueno', 'POST', '/api/compras-espera'), true);

  // 2. CRUD online + timestamp actualizadoEn
  const created = await writeCloud('POST', '/api/compras-espera', {
    etiqueta: 'Pedido Lunes',
    suplidorId: sup.result.id,
    numeroFactura: 'FAC-100',
    fechaFactura: '2026-12-03',
    condicion: 'credito',
    vencimiento: '2027-01-02',
    totalPapel: '1200.00',
    ajuste: '-50.00',
    notaAjuste: 'Desc. pronto pago',
    items: [
      {
        productoId: prod.result.id, codigo: 'CMP-01', referencia: 'REF-1', nombre: 'Banda Freno Trasera',
        categoria: 'Frenos', cantidad: 4, precioLista: '200', precioListaAuto: true, costo: '200', costoManual: false,
        precio1: '', precio2: '', precio3: '',
      },
    ],
  });
  const held1 = created.state.comprasEspera.find(h => h.id === created.result.id);
  assert.ok(held1);
  assert.equal(held1.etiqueta, 'Pedido Lunes');
  assert.equal(held1.items.length, 1);
  assert.ok(held1.actualizadoEn);

  // Cajero recibe lista vacía en snapshot y bootstrap
  const cashierSnap = redactSnapshotForRole(created, 'cajero');
  assert.deepEqual(cashierSnap.state.comprasEspera, []);
  const rawBoot = await readSyncBootstrap(cloud, 'Nube');
  const cashierBoot = redactBootstrapForRole(rawBoot, 'cajero');
  assert.deepEqual(cashierBoot.backup.tables.compras_espera, []);
  assert.deepEqual(cashierBoot.backup.tables.compras_espera_items, []);

  // 3. Windows offline SQLite: crear, editar, reiniciar proceso, facturar compra cerrando espera, sincronizar
  ledger = new DesktopLedger(dir);
  engine = new DesktopEngine(ledger);
  const remote = async (p, options = {}) => {
    if (p === '/api/sync/bootstrap') return readSyncBootstrap(cloud, 'Nube', undefined, { backupVersion: CURRENT_BACKUP_VERSION });
    if (p === '/api/sync/operations') {
      return writeSyncOperation(cloud, options.body, 'Nube', ownerActor, {
        receiptOnly: options.receiptOnly,
        backupVersion: options.backupVersion ?? CURRENT_BACKUP_VERSION,
      });
    }
    throw new Error('Unexpected remote path: ' + p);
  };
  await engine.synchronize(remote, ownerActor);
  let localSnap = await engine.snapshot();
  assert.equal(localSnap.state.comprasEspera.length, 1);

  const localSup = localSnap.state.suplidores.find(s => s.nombre === 'Suplidor Nacional');
  const localProd = localSnap.state.productos.find(p => p.codigo === 'CMP-01');

  // Offline: crear nueva compra en espera
  const offHold = await engine.write('POST', '/api/compras-espera', {
    databaseId: localSnap.databaseId,
    etiqueta: 'Compra Offline #1',
    suplidorId: localSup.id,
    numeroFactura: 'OFF-900',
    fechaFactura: '2026-12-03',
    condicion: 'contado',
    vencimiento: null,
    totalPapel: '',
    ajuste: '',
    notaAjuste: '',
    items: [
      {
        productoId: localProd.id, codigo: 'CMP-01', referencia: '', nombre: 'Banda Freno Trasera',
        categoria: 'Frenos', cantidad: 2, precioLista: '200', precioListaAuto: true, costo: '200', costoManual: false,
        precio1: '', precio2: '', precio3: '',
      },
    ],
  }, randomUUID(), ownerActor);

  // Offline: auto-guardar agregando un artículo nuevo a esa compra en espera
  const offHoldRow = offHold.state.comprasEspera.find(h => h.id === offHold.result.id);
  const offHoldUpd = await engine.write('PUT', `/api/compras-espera/${offHoldRow.id}`, {
    databaseId: localSnap.databaseId,
    version: offHoldRow.version,
    etiqueta: 'Compra Offline #1',
    suplidorId: localSup.id,
    numeroFactura: 'OFF-900',
    fechaFactura: '2026-12-03',
    condicion: 'contado',
    vencimiento: null,
    totalPapel: '',
    ajuste: '',
    notaAjuste: '',
    items: [
      {
        productoId: localProd.id, codigo: 'CMP-01', referencia: '', nombre: 'Banda Freno Trasera',
        categoria: 'Frenos', cantidad: 2, precioLista: '200', precioListaAuto: true, costo: '200', costoManual: false,
        precio1: '', precio2: '', precio3: '',
      },
      {
        productoId: null, codigo: 'NUEVO-99', referencia: 'R99', nombre: 'Retén Nuevo Offline',
        categoria: 'Motor', cantidad: 3, precioLista: '80', precioListaAuto: false, costo: '80', costoManual: true,
        precio1: '150', precio2: '130', precio3: '130',
      },
    ],
  }, randomUUID(), ownerActor);
  assert.equal(offHoldUpd.state.comprasEspera.find(h => h.id === offHoldRow.id).items.length, 2);

  // Simular cierre y reapertura de la app Windows
  await engine.pool.end();
  ledger.close();
  ledger = new DesktopLedger(dir);
  engine = new DesktopEngine(ledger);
  await engine.rebuild();
  localSnap = await engine.snapshot();
  const survived = localSnap.state.comprasEspera.find(h => h.etiqueta === 'Compra Offline #1');
  assert.ok(survived, 'La compra en espera offline debe sobrevivir a cerrar y reabrir Windows');
  assert.equal(survived.items.length, 2);

  // Offline: subir la compra cerrando la compra en espera automáticamente
  const offBuy = await engine.write('POST', '/api/compras', {
    databaseId: localSnap.databaseId,
    suplidorId: localSup.id,
    numero: 'OFF-900',
    fecha: '2026-12-03',
    condicion: 'Contado',
    esperaCompraId: survived.id,
    versionEsperaCompra: survived.version,
    items: [
      {
        productoId: localProd.id, versionProducto: localProd.version, codigo: 'CMP-01',
        nombre: 'Banda Freno Trasera', cantidad: '2', costo: '200', precio1: '350', precio2: '300', precio3: '300',
      },
      {
        productoId: null, versionProducto: null, codigo: 'NUEVO-99', referencia: 'R99',
        nombre: 'Retén Nuevo Offline', cantidad: '3', costo: '80', precio1: '150', precio2: '130', precio3: '130',
      },
    ],
  }, randomUUID(), ownerActor);
  assert.equal(offBuy.state.comprasEspera.some(h => h.id === survived.id), false, 'Al subir la compra debe cerrarse su compra en espera');
  assert.equal(engine.status().pending, 3);

  // Sincronizar con la nube
  const syncResult = await engine.synchronize(remote, ownerActor);
  assert.equal(syncResult.pending, 0, JSON.stringify(syncResult));
  assert.equal(syncResult.conflict, null);
  const cloudFinal = await readSnapshot(cloud, 'Nube');
  assert.ok(cloudFinal.state.compras.some(c => c.numero === 'OFF-900'));
  assert.equal(cloudFinal.state.comprasEspera.some(h => h.etiqueta === 'Compra Offline #1'), false);
  assert.equal(cloudFinal.state.comprasEspera.length, 1, 'La compra en espera anterior sigue activa');
});

test('E2E navegador: las 7 mejoras solicitadas por el dueño en vivo', { timeout: 150000 }, async t => {
  const assets = await mkdtemp(path.join(tmpdir(), 'felix-7feat-e2e-'));
  const database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  let pool;
  let server;
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server) {
      server.closeAllConnections?.();
      await new Promise(done => server.close(done));
    }
    await pool?.end();
    await admin.end();
    await database.stop();
    await rm(assets, { recursive: true, force: true });
  });

  await buildOperational(assets);
  await migrateDatabase(admin);
  pool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  const init = await readSnapshot(pool, 'Prueba 7 Mejoras');
  const write = (method, p, body) =>
    writeOperation(pool, method, p, { databaseId: init.databaseId, ...body }, randomUUID(), 'Prueba 7 Mejoras', ownerActor);

  await write('POST', '/api/caja/abrir', { monto: '2000', nota: 'Turno E2E' });
  await write('POST', '/api/suplidores', { nombre: 'Distribuidora del Cibao', diasCredito: 30 });
  // Insertar productos fuera de orden alfabético para comprobar el orden predeterminado A-Z
  await write('POST', '/api/productos', {
    codigo: 'ZAP-01', nombre: 'Zapata de freno trasera', costo: '100', precio1: '200', precio2: '180', precio3: '180', stock: '12', gravado: false,
  });
  await write('POST', '/api/productos', {
    codigo: 'ACE-01', nombre: 'Aceite 20W50 Galón', costo: '50', precio1: '100.50', precio2: '100.50', precio3: '100.50', stock: '20', gravado: false,
  });
  await write('POST', '/api/productos', {
    codigo: 'FIL-01', nombre: 'Filtro de aire estándar', costo: '50', precio1: '102.50', precio2: '102.50', precio3: '102.50', stock: '15', gravado: false,
  });

  server = await createApp(pool, {
    assetsDirectory: pathToFileURL(path.resolve(assets) + path.sep),
    databaseLabel: 'Prueba 7 Mejoras',
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  // === 1. Tiempo editable de PIN en Configuración y en el modal de PIN ===
  await page.goto(origin + '/configuracion');
  await page.getByRole('tab', { name: 'Facturación' }).click();
  await page.locator('#edit-pin-new').fill('3260');
  await page.locator('#edit-pin-confirm').fill('3260');
  await page.getByRole('button', { name: 'Activar PIN' }).click();
  await page.locator('[data-pin-status="active"]').waitFor();
  const defaultMinInput = page.locator('#edit-pin-default-minutes');
  await defaultMinInput.waitFor();
  await page.getByRole('button', { name: '15 min', exact: true }).click();
  assert.equal(await defaultMinInput.inputValue(), '15');

  // === 6a. Inventario ordenado A-Z por defecto ===
  await page.goto(origin + '/inventario');
  await page.getByRole('table').getByText('Aceite 20W50 Galón').waitFor();
  const invOrder = await page.locator('tbody tr').evaluateAll(rows =>
    rows.map(r => r.textContent || ''),
  );
  assert.match(invOrder[0], /Aceite 20W50 Galón/, 'Inventario debe abrir ordenado A-Z (Aceite primero)');
  assert.match(invOrder[1], /Filtro de aire estándar/);
  assert.match(invOrder[2], /Zapata de freno trasera/);

  // === 7 + 1b. Campo Existencia oculto (type=password) con PIN activo + duración editable en modal PIN ===
  await page.getByRole('table').getByRole('button', { name: 'Editar', exact: true }).first().click();
  const editSheet = page.getByRole('dialog');
  const stockInput = editSheet.getByLabel(/^Existencia/i);
  await stockInput.waitFor();
  assert.equal(await stockInput.getAttribute('type'), 'password', 'Existencia debe ocultarse con puntos cuando el PIN está activo');
  assert.match(await editSheet.textContent(), /actual:\s*20/i, 'Debe mostrar la existencia actual visible en el texto de la etiqueta');
  await editSheet.getByRole('button', { name: 'Mostrar existencia' }).click();
  assert.equal(await stockInput.getAttribute('type'), 'text');
  await editSheet.getByRole('button', { name: 'Ocultar existencia' }).click();
  assert.equal(await stockInput.getAttribute('type'), 'password');

  // Guardar cantidad+PIN directo sin abrir modal
  await stockInput.fill('173260');
  await stockInput.press('Enter');
  await editSheet.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#owner-edit-pin-input').count(), 0);
  await page.locator('tbody tr').first().getByText(/^17$/).waitFor();

  // Ajustar existencia -> Agregar unidades (reemplaza "Fijar cantidad real") -> sumar 2 unidades con Enter y confirmar PIN
  await page.getByRole('table').getByRole('button', { name: /Ajustar existencia/i }).first().click();
  const quickDlg = page.getByRole('dialog');
  await quickDlg.getByRole('button', { name: 'Agregar unidades' }).click();
  await quickDlg.locator('#quick-stock-qty').fill('2');
  await quickDlg.locator('#quick-stock-qty').press('Enter');
  await page.locator('#owner-edit-pin-input').waitFor();
  await page.locator('#owner-edit-pin-input').fill('3260');
  await page.getByRole('button', { name: 'Confirmar PIN' }).click();
  await quickDlg.waitFor({ state: 'hidden' });
  await page.locator('tbody tr').first().getByText(/^19$/).waitFor();

  // Cambiar precio -> abre modal PIN -> duración por defecto es 15 min, editable a 30 min
  await page.getByRole('table').getByRole('button', { name: 'Editar', exact: true }).first().click();
  const editSheetPrice = page.getByRole('dialog');
  await editSheetPrice.getByLabel('Ubicación').fill('A-01');
  await editSheetPrice.getByRole('button', { name: 'Guardar cambios' }).click();
  const pinInput = page.locator('#owner-edit-pin-input');
  await pinInput.waitFor();
  await page.getByText(/Recordar por 15 min en esta pestaña/).waitFor();
  await page.getByRole('switch', { name: /Recordar autorización temporalmente/i }).click();
  assert.equal(await page.locator('#owner-pin-duration-minutes').inputValue(), '15');
  await page.getByRole('button', { name: '30 min', exact: true }).click();
  assert.equal(await page.locator('#owner-pin-duration-minutes').inputValue(), '30');
  await page.getByText(/Recordar por 30 min en esta pestaña/).waitFor();
  await pinInput.fill('3260');
  await page.getByRole('button', { name: 'Confirmar PIN' }).click();
  await pinInput.waitFor({ state: 'hidden' });
  const pinBadge = page.getByRole('button', { name: /PIN libre (29|30):\d\d/i });
  await pinBadge.waitFor();
  await pinBadge.click();

  // === 6b. Catálogo F2 ordenado A-Z por defecto + selector visible en escritorio + alternar asc/desc ===
  await page.goto(origin + '/ventas');
  await page.getByRole('button', { name: /Catálogo/i }).click();
  const catalogDlg = page.getByRole('dialog');
  await catalogDlg.locator('[role="option"]').first().waitFor();
  const sortSelect = catalogDlg.getByLabel('Ordenar catálogo');
  assert.equal(await sortSelect.isVisible(), true, 'El selector de orden del catálogo debe verse en escritorio');
  const catRowsAsc = await catalogDlg.locator('[role="option"]').evaluateAll(rows => rows.map(r => r.textContent || ''));
  assert.match(catRowsAsc[0], /Aceite 20W50 Galón/);
  assert.match(catRowsAsc[2], /Zapata de freno trasera/);
  await catalogDlg.getByRole('button', { name: /Descripción/i }).click();
  const catRowsDesc = await catalogDlg.locator('[role="option"]').evaluateAll(rows => rows.map(r => r.textContent || ''));
  assert.match(catRowsDesc[0], /Zapata de freno trasera/);
  await page.keyboard.press('Escape');
  await catalogDlg.waitFor({ state: 'hidden' });

  // === 4. Redondeo en Ventas (.50 abajo -> RD$ 100.00, .51 arriba -> RD$ 101.00) ===
  const saleSearch = page.locator('[data-shortcut-search="true"]');
  await saleSearch.fill('ACE-01');
  await saleSearch.press('Enter');
  await page.locator('[data-sale-summary-trigger="true"]').click();
  await page.locator('.sale-summary').getByText(/100\.00/).first().waitFor();

  // === 2 + 5. Hora en ventas en espera + Guardado automático inmediato antes de F11 ===
  await page.getByRole('button', { name: /En espera/i }).click();
  const heldSaleDlg = page.getByRole('dialog');
  await heldSaleDlg.locator('#held-sale-name').fill('Taller Carlos');
  await heldSaleDlg.getByRole('button', { name: 'Poner en espera' }).click();
  await heldSaleDlg.waitFor({ state: 'hidden' });

  // Verificar hora del último artículo y que ninguna fila desborda el modal al reabrir F11
  await page.getByRole('button', { name: /En espera/i }).click();
  const heldSaleDlg2 = page.getByRole('dialog');
  const timeChip = heldSaleDlg2.locator('[data-hold-last-time="true"]').first();
  await timeChip.waitFor();
  assert.match(await timeChip.textContent(), /Últ\. art\./);
  const saleDlgBox = await heldSaleDlg2.boundingBox();
  const saleRowBox = await heldSaleDlg2.locator('.held-sale-row').first().boundingBox();
  const saleDlgOverflow = await heldSaleDlg2.evaluate(el => el.scrollWidth > el.clientWidth + 1);
  assert.equal(saleDlgOverflow, false, 'El modal de Ventas en espera no debe tener desbordamiento horizontal');
  assert.ok(saleRowBox.x + saleRowBox.width <= saleDlgBox.x + saleDlgBox.width - 4,
    'Las filas de Ventas en espera deben quedar contenidas dentro del borde derecho del modal');
  await heldSaleDlg2.getByRole('button', { name: 'Retomar' }).first().click();
  await heldSaleDlg2.waitFor({ state: 'hidden' });

  // Agregar segundo artículo (FIL-01, 100.51) SIN presionar F11 -> debe autoguardarse inmediato
  await saleSearch.fill('FIL-01');
  await saleSearch.press('Enter');
  await page.locator('[data-hold-autosave-status="saved"]').waitFor({ timeout: 10000 });
  const stateAfterAutoSave = await (await fetch(origin + '/api/state')).json();
  const autoSavedHold = stateAfterAutoSave.state.ventasEspera.find(h => h.etiqueta === 'Taller Carlos');
  assert.ok(autoSavedHold, 'La venta en espera debe existir en servidor');
  assert.equal(autoSavedHold.items.length, 2, 'El segundo artículo debe guardarse automáticamente antes de F11');
  // Verificar redondeo combinado de 5 en 5: 100.50 + 102.50 = 203.00 -> RD$ 205.00
  await page.locator('[data-sale-summary-trigger="true"]').click();
  await page.locator('.sale-summary').getByText(/205\.00/).first().waitFor();

  // Probar 102.50 solo -> redondea hacia arriba a RD$ 105.00
  await page.getByRole('button', { name: /Nueva venta|Limpiar/i }).click();
  await saleSearch.fill('FIL-01');
  await saleSearch.press('Enter');
  await page.locator('[data-sale-summary-trigger="true"]').click();
  await page.locator('.sale-summary').getByText(/105\.00/).first().waitFor();

  // === 3. Compras en espera: F11, hora último artículo, auto-guardado y cierre automático al subir ===
  await page.goto(origin + '/compras');
  const main = page.getByRole('main');
  await main.getByRole('combobox', { name: 'Suplidor', exact: true }).click();
  await page.getByRole('option', { name: 'Distribuidora del Cibao' }).click();
  await main.getByLabel('No. factura del suplidor').fill('FAC-ESP-1');
  await main.getByLabel('Código', { exact: true }).fill('ACE-01');
  await main.getByLabel('Cantidad', { exact: true }).fill('4');
  await main.getByRole('button', { name: 'Agregar', exact: true }).click();

  await main.getByRole('button', { name: /En espera/i }).click();
  const heldBuyDlg = page.getByRole('dialog');
  await heldBuyDlg.locator('#held-purchase-name').fill('Pedido Lubricantes');
  await heldBuyDlg.getByRole('button', { name: 'Poner en espera' }).click();
  await heldBuyDlg.waitFor({ state: 'hidden' });
  await main.getByText('Sin artículos en esta compra').waitFor();

  // Reabrir Compras en espera -> verificar hora Últ. art., sin desbordamiento horizontal y Retomar
  await main.getByRole('button', { name: /En espera/i }).click();
  const heldBuyDlg2 = page.getByRole('dialog');
  const buyTimeChip = heldBuyDlg2.locator('[data-hold-purchase-last-time="true"]').first();
  await buyTimeChip.waitFor();
  assert.match(await buyTimeChip.textContent(), /Últ\. art\./);
  const buyDlgBox = await heldBuyDlg2.boundingBox();
  const buyRowBox = await heldBuyDlg2.locator('.held-sale-row').first().boundingBox();
  const buyDlgOverflow = await heldBuyDlg2.evaluate(el => el.scrollWidth > el.clientWidth + 1);
  assert.equal(buyDlgOverflow, false, 'El modal de Compras en espera no debe tener desbordamiento horizontal');
  assert.ok(buyRowBox.x + buyRowBox.width <= buyDlgBox.x + buyDlgBox.width - 4,
    'Las filas de Compras en espera deben quedar contenidas dentro del borde derecho del modal');
  await heldBuyDlg2.getByRole('button', { name: 'Retomar' }).first().click();
  await heldBuyDlg2.waitFor({ state: 'hidden' });

  // Agregar segunda línea sin F11 -> auto-guardado inmediato
  await main.getByLabel('Código', { exact: true }).fill('FIL-01');
  await main.getByLabel('Cantidad', { exact: true }).fill('2');
  await main.getByRole('button', { name: 'Agregar', exact: true }).click();
  await main.locator('[data-hold-purchase-autosave-status="saved"]').waitFor({ timeout: 10000 });
  const stateAfterBuyAuto = await (await fetch(origin + '/api/state')).json();
  const autoSavedBuy = stateAfterBuyAuto.state.comprasEspera.find(h => h.etiqueta === 'Pedido Lubricantes');
  assert.ok(autoSavedBuy);
  assert.equal(autoSavedBuy.items.length, 2, 'La compra en espera debe autoguardar la segunda línea antes de F11');

  // Subir compra -> se cierra la compra en espera automáticamente
  await main.getByRole('button', { name: 'Subir factura al inventario' }).click();
  await main.getByText('Sin artículos en esta compra').waitFor();
  const stateFinal = await (await fetch(origin + '/api/state')).json();
  assert.equal(stateFinal.state.comprasEspera.length, 0, 'Al subir la compra debe cerrarse automáticamente de compras en espera');
  assert.ok(stateFinal.state.compras.some(c => c.numero === 'FAC-ESP-1'));

  assert.deepEqual(errors, [], `No deben ocurrir errores de consola/página: ${errors.join('; ')}`);
});
