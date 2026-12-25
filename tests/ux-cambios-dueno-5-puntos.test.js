import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import pg from 'pg';
import { buildOperational } from '../scripts/build-operational.mjs';
import { migrateDatabase } from '../src/db/migrations.js';
import { hostingConfig } from '../src/hosting.js';
import { readSnapshot, writeOperation } from '../src/pos/store.js';
import { readSyncBootstrap, writeSyncOperation } from '../src/pos/sync-operations.js';
import { redactBootstrapForRole } from '../src/pos/roles.js';
import { DesktopLedger } from '../src/desktop/ledger.js';
import { DesktopEngine } from '../src/desktop/engine.js';
import { createApp } from '../src/server.js';
import { temporaryPostgres } from './postgres.js';

const EVIDENCE_DIR = process.env.CAMBIOS5_EVIDENCE_DIR || '';
const BROWSER_CHANNEL = process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'darwin' ? 'chrome' : 'msedge');

test('Punto 2 backend + SQLite/sync: permiso de crédito persiste, valida rol dueño/cajero, bloquea ventas y taller a crédito, y sincroniza offline', { timeout: 120_000 }, async (t) => {
  const desktopDir = await mkdtemp(path.join(tmpdir(), 'felix-credit-desktop-'));
  const cashierDesktopDir = await mkdtemp(path.join(tmpdir(), 'felix-credit-cashier-'));
  let db, admin, pool, engine, cashierEngine;
  t.after(async () => {
    await Promise.all([engine?.close(), cashierEngine?.close()]);
    await Promise.all([pool?.end(), admin?.end()]);
    await db?.stop();
    await Promise.all([
      rm(desktopDir, { recursive: true, force: true }),
      rm(cashierDesktopDir, { recursive: true, force: true }),
    ]);
  });

  db = await temporaryPostgres();
  admin = new pg.Pool({ connectionString: db.connectionString });
  await migrateDatabase(admin);
  pool = new pg.Pool({ connectionString: db.connectionString, options: '-c role=pos_app' });
  const initial = await readSnapshot(pool, 'Pruebas crédito');
  const owner = { id: randomUUID(), name: 'Dueño', role: 'dueno' };
  const cashier = { id: randomUUID(), name: 'Cajero', role: 'cajero' };
  const write = (method, urlPath, payload, actor = owner) =>
    writeOperation(pool, method, urlPath, { databaseId: initial.databaseId, ...payload }, randomUUID(), 'Pruebas crédito', actor);

  const prod = await write('POST', '/api/productos', {
    codigo: 'CRD-01',
    nombre: 'BANDA DE FRENO DELANTERA',
    precio1: '1000.00',
    precio2: '900.00',
    precio3: '800.00',
    costo: '600.00',
    stock: '20',
    stockMinimo: '5',
    gravado: false,
  });
  const turn = await write('POST', '/api/caja/abrir', { monto: '5000' });

  // 1) Dueño crea cliente sin crédito autorizado
  const noCreditRes = await write('POST', '/api/clientes', {
    nombre: 'Juan Solo Contado',
    tel: '809-555-0001',
    rnc: '',
    limiteCredito: '50000',
    permiteCredito: false,
  });
  assert.equal(noCreditRes.result.permiteCredito, false);
  let snap = await readSnapshot(pool, 'Pruebas crédito');
  let juan = snap.state.clientes.find((c) => c.id === noCreditRes.result.id);
  assert.equal(juan.permiteCredito, false, 'Snapshot debe reportar permiteCredito=false');

  // 2) Cajero NO puede habilitar crédito ni crear cliente bloqueando crédito
  await assert.rejects(
    () => write('PUT', `/api/clientes/${juan.id}`, { nombre: juan.nombre, version: juan.version, permiteCredito: true }, cashier),
    (err) => err.status === 403,
    'Cajero no puede modificar permiso de crédito',
  );
  await assert.rejects(
    () => write('POST', '/api/clientes', { nombre: 'Cliente Cajero', permiteCredito: false }, cashier),
    (err) => err.status === 403,
    'Cajero no puede crear cliente con permiso de crédito personalizado',
  );

  // 3) Cajero SÍ puede editar teléfono del cliente SIN alterar su permiso de crédito
  await write('PUT', `/api/clientes/${juan.id}`, {
    nombre: juan.nombre,
    tel: '809-555-9999',
    version: juan.version,
  }, cashier);
  snap = await readSnapshot(pool, 'Pruebas crédito');
  juan = snap.state.clientes.find((c) => c.id === noCreditRes.result.id);
  assert.equal(juan.tel, '809-555-9999');
  assert.equal(juan.permiteCredito, false, 'Editar datos básicos como cajero debe conservar permiteCredito=false');

  // 4) Venta a crédito rechazada con 409, venta al contado permitida
  const prodRow = snap.state.productos.find((p) => p.id === prod.result.id);
  await assert.rejects(
    () => write('POST', '/api/ventas', {
      cajaId: turn.result.id,
      clienteId: juan.id,
      condicion: 'Credito',
      metodoPago: 'credito',
      tipoComprobante: 'B02',
      versionConfiguracion: snap.state.configuracion.version,
      items: [{ productoId: prodRow.id, versionProducto: prodRow.version, nivelPrecio: 'precio1', cantidad: '1' }],
    }),
    (err) => err.status === 409 && /crédito autorizado/i.test(err.message),
    'Venta a crédito debe rechazarse cuando permiteCredito=false',
  );

  const cashSale = await write('POST', '/api/ventas', {
    cajaId: turn.result.id,
    clienteId: juan.id,
    condicion: 'Contado',
    metodoPago: 'efectivo',
    tipoComprobante: 'B02',
    versionConfiguracion: snap.state.configuracion.version,
    items: [{ productoId: prodRow.id, versionProducto: prodRow.version, nivelPrecio: 'precio1', cantidad: '1' }],
  });
  assert.ok(cashSale.result.id > 0, 'Venta al contado para cliente solo contado debe permitirse');

  // 5) Cuenta de taller a crédito también debe rechazarse para este cliente
  snap = await readSnapshot(pool, 'Pruebas crédito');
  const prodRow2 = snap.state.productos.find((p) => p.id === prod.result.id);
  const ws = await write('POST', '/api/taller', {
    clienteId: juan.id,
    mecanico: 'Pedro',
    items: [{ productoId: prodRow2.id, versionProducto: prodRow2.version, nivelPrecio: 'precio1', cantidad: '1' }],
  });
  await assert.rejects(
    () => write('POST', `/api/taller/${ws.result.id}/facturar`, {
      version: 1,
      cajaId: turn.result.id,
      condicion: 'Credito',
      metodoPago: 'credito',
      tipoComprobante: 'B02',
      versionConfiguracion: snap.state.configuracion.version,
    }),
    (err) => err.status === 409 && /crédito autorizado/i.test(err.message),
    'Facturación de taller a crédito debe bloquearse si el cliente no tiene crédito autorizado',
  );

  // 6) Desktop SQLite + Sync offline preserva y sincroniza permiteCredito
  const ledger = new DesktopLedger(desktopDir);
  engine = new DesktopEngine(ledger);
  const remote = async (urlPath, opts = {}) => {
    if (urlPath === '/api/sync/bootstrap') {
      return readSyncBootstrap(pool, 'Pruebas crédito', opts.etag ? (v) => false : undefined);
    }
    if (urlPath === '/api/sync/operations') {
      return writeSyncOperation(pool, opts.body, 'Pruebas crédito', owner, { receiptOnly: Boolean(opts.receiptOnly) });
    }
    throw new Error(`Ruta remota no esperada: ${urlPath}`);
  };
  await engine.synchronize(remote, owner);
  const localSnap = await engine.snapshot();
  const localJuan = localSnap.state.clientes.find((c) => c.nombre === 'Juan Solo Contado');
  assert.equal(localJuan.permiteCredito, false, 'Desktop SQLite debe preservar permiteCredito=false tras bootstrap');

  // Crear nuevo cliente sin crédito offline en Desktop y validar bloqueo local + sync al servidor
  const offlineCust = await engine.write('POST', '/api/clientes', {
    databaseId: localSnap.databaseId,
    nombre: 'Offline Contado SRL',
    tel: '809-111-2222',
    rnc: '',
    limiteCredito: null,
    permiteCredito: false,
  }, randomUUID(), owner);
  assert.equal(offlineCust.result.permiteCredito, false);
  const localSnap2 = await engine.snapshot();
  const offlineRow = localSnap2.state.clientes.find((c) => c.id === offlineCust.result.id);
  const localProd = localSnap2.state.productos.find((p) => p.codigo === 'CRD-01');
  assert.equal(offlineRow.permiteCredito, false);

  await assert.rejects(
    () => engine.write('POST', '/api/ventas', {
      databaseId: localSnap2.databaseId,
      cajaId: localSnap2.state.caja.session.id,
      clienteId: offlineRow.id,
      condicion: 'Credito',
      metodoPago: 'credito',
      tipoComprobante: 'B02',
      versionConfiguracion: localSnap2.state.configuracion.version,
      items: [{ productoId: localProd.id, versionProducto: localProd.version, nivelPrecio: 'precio1', cantidad: '1' }],
    }, randomUUID(), owner),
    (err) => err.status === 409 && /crédito autorizado/i.test(err.message),
    'Motor offline Desktop debe bloquear crédito a cliente sin crédito autorizado',
  );

  // Sincronizar creación del cliente al servidor y comprobar que llega con permiteCredito=false
  const syncStatus = await engine.synchronize(remote, owner);
  assert.equal(syncStatus.pending, 0, 'Sync debe completar sin conflictos');
  const remoteAfterSync = await readSnapshot(pool, 'Pruebas crédito');
  const syncedCustomer = remoteAfterSync.state.clientes.find((c) => c.nombre === 'Offline Contado SRL');
  assert.ok(syncedCustomer, 'Cliente creado offline debe existir en servidor');
  assert.equal(syncedCustomer.permiteCredito, false, 'Servidor debe conservar permiteCredito=false tras sincronizar');

  // 6b) Desktop SQLite con rol CAJERO (bootstrap redactado SIN bitacora_actividad) también bloquea crédito offline
  const cashierLedger = new DesktopLedger(cashierDesktopDir);
  cashierEngine = new DesktopEngine(cashierLedger);
  const cashierRemote = async (urlPath, opts = {}) => {
    if (urlPath === '/api/sync/bootstrap') {
      const raw = await readSyncBootstrap(pool, 'Pruebas crédito', opts.etag ? () => false : undefined);
      return redactBootstrapForRole(raw, 'cajero');
    }
    if (urlPath === '/api/sync/operations') {
      return writeSyncOperation(pool, opts.body, 'Pruebas crédito', cashier, { receiptOnly: Boolean(opts.receiptOnly) });
    }
    throw new Error(`Ruta remota no esperada: ${urlPath}`);
  };
  await cashierEngine.synchronize(cashierRemote, cashier);
  const cashierSnap = await cashierEngine.snapshot();
  const cashierJuan = cashierSnap.state.clientes.find((c) => c.nombre === 'Juan Solo Contado');
  const cashierProd = cashierSnap.state.productos.find((p) => p.codigo === 'CRD-01');
  assert.equal(cashierJuan.permiteCredito, false, 'Snapshot offline de cajero debe reportar permiteCredito=false');
  await assert.rejects(
    () => cashierEngine.write('POST', '/api/ventas', {
      databaseId: cashierSnap.databaseId,
      cajaId: cashierSnap.state.caja.session.id,
      clienteId: cashierJuan.id,
      condicion: 'Credito',
      metodoPago: 'credito',
      tipoComprobante: 'B02',
      versionConfiguracion: cashierSnap.state.configuracion.version,
      items: [{ productoId: cashierProd.id, versionProducto: cashierProd.version, nivelPrecio: 'precio1', cantidad: '1' }],
    }, randomUUID(), cashier),
    (err) => err.status === 409 && /crédito autorizado/i.test(err.message),
    'Motor offline Desktop con rol cajero debe bloquear venta a crédito aunque bitacora_actividad esté redactada',
  );
  // Delta offline de cajero al editar teléfono también debe conservar permiteCredito=false
  const cashierDelta = await cashierEngine.write('PUT', `/api/clientes/${cashierJuan.id}`, {
    databaseId: cashierSnap.databaseId,
    nombre: cashierJuan.nombre,
    tel: '809-555-7777',
    version: cashierJuan.version,
  }, randomUUID(), cashier, { deltaBaseRevision: cashierSnap.revision });
  const updatedCashierCustomer = cashierDelta.changes?.clientesUpsert?.[0]
    ?? cashierDelta.state?.clientes?.find((c) => c.id === cashierJuan.id);
  assert.equal(updatedCashierCustomer?.permiteCredito, false, 'Delta offline de cajero debe conservar permiteCredito=false');

  // 7) Dueño habilita crédito a Juan -> ahora sí puede facturar a crédito
  const juanNow = remoteAfterSync.state.clientes.find((c) => c.id === noCreditRes.result.id);
  const prodNow = remoteAfterSync.state.productos.find((p) => p.id === prod.result.id);
  await write('PUT', `/api/clientes/${juanNow.id}`, {
    nombre: juanNow.nombre,
    version: juanNow.version,
    permiteCredito: true,
  });
  const creditSale = await write('POST', '/api/ventas', {
    cajaId: turn.result.id,
    clienteId: juanNow.id,
    condicion: 'Credito',
    metodoPago: 'credito',
    tipoComprobante: 'B02',
    versionConfiguracion: remoteAfterSync.state.configuracion.version,
    items: [{ productoId: prodNow.id, versionProducto: prodNow.version, nivelPrecio: 'precio1', cantidad: '1' }],
  });
  assert.ok(creditSale.result.id > 0, 'Tras habilitar crédito, la venta a crédito debe proceder');
});

test('E2E 5 puntos + audio del dueño: Inventario ancho/enteros/iconos, cotejo crédito Clientes/Ventas, tecla D + Dejar en->Monto recibido + botón verde exacto, flechas en recibo y Ventas en espera enumeradas', { timeout: 180_000 }, async (t) => {
  const assetsDir = await mkdtemp(path.join(tmpdir(), 'felix-5puntos-'));
  let db, admin, pool, server, browser;
  t.after(async () => {
    await browser?.close();
    if (server?.listening) await new Promise((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    await Promise.all([pool?.end(), admin?.end()]);
    await db?.stop();
    await rm(assetsDir, { recursive: true, force: true });
  });

  await buildOperational(assetsDir);
  db = await temporaryPostgres();
  admin = new pg.Pool({ connectionString: db.connectionString });
  await migrateDatabase(admin);
  pool = new pg.Pool({ connectionString: db.connectionString, options: '-c role=pos_app' });
  const initial = await readSnapshot(pool, 'Pruebas 5 puntos');
  const owner = { id: randomUUID(), name: 'Dueño', role: 'dueno' };
  const write = (urlPath, payload) =>
    writeOperation(pool, 'POST', urlPath, { databaseId: initial.databaseId, ...payload }, randomUUID(), 'Pruebas 5 puntos', owner);

  const productsToSeed = [
    { codigo: '7460375063812', referencia: 'JY TH0-04-17', nombre: '2 ARO 1.60-17 MAG DOBLE PESTAÑA GRIS TNK ORIGINAL LARGA DURACIÓN', precio1: '1600.75', precio2: '1357.40', precio3: '1197.25', costo: '1201.60', stock: '18', stockMinimo: '5' },
    { codigo: '9974601032945', referencia: 'RHYNO 300-18', nombre: 'PASTILLA DE FRENO DELANTERA HONDA CR-V 2012-2016 CERÁMICA PREMIUM', precio1: '2350.00', precio2: '2050.00', precio3: '1890.00', costo: '1320.00', stock: '7', stockMinimo: '4' },
    { codigo: '7460931262910', referencia: '1 TNK TH0-06', nombre: 'BUJÍA NGK CR7HSA MOTOCICLETA 110CC / 125CC CAJA ORIGINAL', precio1: '180.00', precio2: '150.00', precio3: '125.00', costo: '95.00', stock: '40', stockMinimo: '10' },
  ];
  for (const prod of productsToSeed) {
    await write('/api/productos', { ...prod, gravado: false });
  }
  await write('/api/clientes', { nombre: 'Taller El Primo', tel: '809-555-1001', rnc: '131000101', limiteCredito: '25000', permiteCredito: true });
  await write('/api/clientes', { nombre: 'Carlos Mecánica', tel: '809-555-2002', rnc: '', limiteCredito: '0', permiteCredito: true });
  await write('/api/caja/abrir', { monto: '5000' });

  const seededSnap = await readSnapshot(pool, 'Pruebas 5 puntos');
  const pFiltro = seededSnap.state.productos.find((p) => p.codigo === '7460375063812');
  const pPastilla = seededSnap.state.productos.find((p) => p.codigo === '9974601032945');
  const pBujia = seededSnap.state.productos.find((p) => p.codigo === '7460931262910');

  // Seed 3 ventas en espera para probar numeración y acceso directo por número
  await write('/api/espera', {
    etiqueta: 'Mecánico Pedro - Corolla',
    comprobante: 'B02',
    condicion: 'contado',
    metodoPago: 'efectivo',
    items: [{ productoId: pBujia.id, nivelPrecio: 'p1', cantidad: 2 }],
  });
  await write('/api/espera', {
    etiqueta: 'Taller Luis - CR-V',
    comprobante: 'B02',
    condicion: 'contado',
    metodoPago: 'efectivo',
    items: [{ productoId: pPastilla.id, nivelPrecio: 'p1', cantidad: 1 }],
  });
  await write('/api/espera', {
    etiqueta: 'Cliente Ana - Hilux',
    comprobante: 'B02',
    condicion: 'contado',
    metodoPago: 'efectivo',
    items: [{ productoId: pFiltro.id, nivelPrecio: 'p1', cantidad: 1 }],
  });

  server = await createApp(pool, {
    assetsDirectory: pathToFileURL(assetsDir + path.sep),
    hosting: hostingConfig({}),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  if (EVIDENCE_DIR) await mkdir(EVIDENCE_DIR, { recursive: true });

  browser = await chromium.launch({ channel: BROWSER_CHANNEL, headless: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 760 },
    colorScheme: 'light',
    locale: 'es-DO',
    timezoneId: 'America/Santo_Domingo',
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await page.addInitScript(() => {
    window.__printCalled = 0;
    window.print = () => { window.__printCalled += 1; };
  });

  // =========================================================================
  // PUNTO 1: Inventario — Producto ancho, sin RD$, sin decimales, iconos a la mitad
  // =========================================================================
  await page.goto(`${baseUrl}/inventario`, { waitUntil: 'networkidle' });
  await page.locator('.inv-desktop-table tbody tr[data-product-row]').first().waitFor();

  const invCheck1280 = await page.evaluate(() => {
    const table = document.querySelector('.inv-desktop-table');
    const firstRow = table.querySelector('tbody tr[data-product-row]');
    const cells = [...firstRow.children];
    const tableWidth = table.getBoundingClientRect().width;
    const prodCell = firstRow.querySelector('.inv-col-product');
    const actionsCell = firstRow.querySelector('.inv-col-actions');
    const numCells = [...firstRow.querySelectorAll('.inv-col-num')];
    const actionBtns = [...actionsCell.querySelectorAll('button')];
    const codes = [...table.querySelectorAll('.inv-product-code')];
    const refs = [...table.querySelectorAll('.inv-product-reference')];
    const sortArrowsVisibleAtRest = [...table.querySelectorAll('.inv-sort-flash-icon')].filter(
      (el) => getComputedStyle(el).visibility !== 'hidden' && Number(getComputedStyle(el).opacity) > 0,
    ).length;
    return {
      hasRd: document.querySelector('main').innerText.includes('RD$'),
      tableWidth,
      productWidth: prodCell.getBoundingClientRect().width,
      actionsWidth: actionsCell.getBoundingClientRect().width,
      actionBtnWidths: actionBtns.map((b) => Math.round(b.getBoundingClientRect().width)),
      numTexts: numCells.map((c) => c.innerText.trim()),
      numTitles: numCells.map((c) => c.getAttribute('title')),
      codesClipped: codes.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent),
      refsClipped: refs.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent),
      sortArrowsVisibleAtRest,
      docOverflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth,
    };
  });

  assert.equal(invCheck1280.hasRd, false, 'Inventario no debe mostrar RD$');
  assert.equal(invCheck1280.sortArrowsVisibleAtRest, 0, 'No debe haber flechas de orden fijas visibles en reposo');
  assert.deepEqual(invCheck1280.codesClipped, [], `Códigos 13 dígitos no deben recortarse en 1280px: ${JSON.stringify(invCheck1280.codesClipped)}`);
  assert.deepEqual(invCheck1280.refsClipped, [], `Referencias no deben recortarse en 1280px: ${JSON.stringify(invCheck1280.refsClipped)}`);
  assert.ok(invCheck1280.docOverflow <= 0, `Inventario 1280px sin desbordamiento: ${invCheck1280.docOverflow}px`);
  assert.ok(
    invCheck1280.productWidth >= 340,
    `Columna Producto en 1280px debe ser amplia (>=340px), fue ${Math.round(invCheck1280.productWidth)}px`,
  );
  assert.ok(
    invCheck1280.actionsWidth <= 56,
    `Columna Acciones en 1280px debe ser un único botón compacto (<=56px), fue ${Math.round(invCheck1280.actionsWidth)}px`,
  );
  assert.equal(invCheck1280.actionBtnWidths.length, 1, 'Cada fila de Inventario debe mostrar 1 solo botón desplegable de acciones');
  assert.ok(
    invCheck1280.actionBtnWidths[0] <= 28,
    `Botón desplegable de acciones en Inventario debe ser compacto (<=28px): ${JSON.stringify(invCheck1280.actionBtnWidths)}`,
  );
  // Verificar que al hacer clic en el botón de acciones se abre el menú con las 5 opciones
  const firstActionTrigger = page.locator('.inv-desktop-table tbody tr[data-product-row] [data-inv-actions-trigger]').first();
  await firstActionTrigger.click();
  const actionMenuPop = page.locator('[data-inv-actions-menu]');
  await actionMenuPop.waitFor();
  const menuItems = await actionMenuPop.getByRole('menuitem').allTextContents();
  assert.deepEqual(
    menuItems.map((t) => t.trim()),
    ['Imprimir etiqueta', 'Historial', 'Ajustar existencia', 'Editar', 'Eliminar'],
    `El menú de acciones debe mostrar las 5 opciones en orden: ${JSON.stringify(menuItems)}`,
  );
  await page.keyboard.press('Escape');
  await actionMenuPop.waitFor({ state: 'hidden' });
  // Ninguna columna numérica ni margen debe tener decimales (.)
  assert.ok(
    invCheck1280.numTexts.every((t) => !t.includes('.')),
    `Columnas numéricas/margen de Inventario no deben mostrar decimales: ${JSON.stringify(invCheck1280.numTexts)}`,
  );
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '01-inventario-1280-light.png') });

  // Verificar flash temporal de flecha al hacer clic en cabecera ordenable (reemplaza el nombre brevemente y vuelve)
  const codeSortBtn = page.locator('.inv-desktop-table thead button[data-sort-col="code"]');
  const widthBeforeClick = await codeSortBtn.evaluate((el) => Math.round(el.getBoundingClientRect().width));
  await codeSortBtn.click();
  const flashState = await codeSortBtn.evaluate((el) => ({
    flashing: el.getAttribute('data-sort-flashing'),
    labelVisibility: getComputedStyle(el.querySelector('.inv-sort-label')).visibility,
    iconVisibility: getComputedStyle(el.querySelector('.inv-sort-flash-icon')).visibility,
    widthDuring: Math.round(el.getBoundingClientRect().width),
  }));
  assert.equal(flashState.flashing, 'true', 'Al hacer clic debe activar el destello de flecha');
  assert.equal(flashState.labelVisibility, 'hidden', 'Durante el destello el nombre debe ocultarse en favor de la flecha');
  assert.equal(flashState.iconVisibility, 'visible', 'Durante el destello la flecha debe verse en el mismo lugar');
  assert.equal(flashState.widthDuring, widthBeforeClick, 'El ancho del botón no debe saltar al mostrar la flecha');
  await page.waitForTimeout(1150);
  const afterFlash = await codeSortBtn.evaluate((el) => ({
    flashing: el.getAttribute('data-sort-flashing'),
    labelVisibility: getComputedStyle(el.querySelector('.inv-sort-label')).visibility,
    iconVisibility: getComputedStyle(el.querySelector('.inv-sort-flash-icon')).visibility,
  }));
  assert.equal(afterFlash.flashing, 'false', 'Tras ~1s debe terminar el destello de flecha');
  assert.equal(afterFlash.labelVisibility, 'visible', 'Tras ~1s debe volver a verse el nombre de la columna');
  assert.equal(afterFlash.iconVisibility, 'hidden', 'Tras ~1s la flecha debe volver a ocultarse');

  // Verificar también en 1093×640 (13 pulgadas Windows/Chromebook) y 1440×900
  await page.setViewportSize({ width: 1093, height: 640 });
  await page.waitForTimeout(150);
  const invCheck1093 = await page.evaluate(() => {
    const scroller = document.querySelector('.inv-virtual-scroll');
    const table = document.querySelector('.inv-desktop-table');
    const firstRow = table.querySelector('tbody tr[data-product-row]');
    return {
      productWidth: firstRow.querySelector('.inv-col-product').getBoundingClientRect().width,
      actionsWidth: firstRow.querySelector('.inv-col-actions').getBoundingClientRect().width,
      codesClipped: [...table.querySelectorAll('.inv-product-code')].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent),
      refsClipped: [...table.querySelectorAll('.inv-product-reference')].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent),
      tableOverflow: scroller.scrollWidth - scroller.clientWidth,
      docOverflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth,
    };
  });
  assert.deepEqual(invCheck1093.codesClipped, [], `Códigos 13 dígitos no deben recortarse en 1093px: ${JSON.stringify(invCheck1093.codesClipped)}`);
  assert.deepEqual(invCheck1093.refsClipped, [], `Referencias no deben recortarse en 1093px: ${JSON.stringify(invCheck1093.refsClipped)}`);
  assert.ok(invCheck1093.productWidth >= 220, `Producto en 1093px debe ser >=220px, fue ${Math.round(invCheck1093.productWidth)}px`);
  assert.ok(invCheck1093.actionsWidth <= 105, `Acciones en 1093px debe ser <=105px, fue ${Math.round(invCheck1093.actionsWidth)}px`);
  assert.ok(invCheck1093.tableOverflow <= 0, `Tabla Inventario en 1093px no debe tener scroll horizontal: ${invCheck1093.tableOverflow}px`);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '02-inventario-1093-13inch.png') });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(150);
  const invCheck1440 = await page.evaluate(() => {
    const scroller = document.querySelector('.inv-virtual-scroll');
    const table = document.querySelector('.inv-desktop-table');
    const firstRow = table.querySelector('tbody tr[data-product-row]');
    return {
      productWidth: firstRow.querySelector('.inv-col-product').getBoundingClientRect().width,
      actionsWidth: firstRow.querySelector('.inv-col-actions').getBoundingClientRect().width,
      codesClipped: [...table.querySelectorAll('.inv-product-code')].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent),
      refsClipped: [...table.querySelectorAll('.inv-product-reference')].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent),
      tableOverflow: scroller.scrollWidth - scroller.clientWidth,
    };
  });
  assert.deepEqual(invCheck1440.codesClipped, [], `Códigos 13 dígitos no deben recortarse en 1440px: ${JSON.stringify(invCheck1440.codesClipped)}`);
  assert.deepEqual(invCheck1440.refsClipped, [], `Referencias no deben recortarse en 1440px: ${JSON.stringify(invCheck1440.refsClipped)}`);
  assert.ok(invCheck1440.productWidth >= 340, `Producto en 1440px (sidebar expandido) debe ser >=340px, fue ${Math.round(invCheck1440.productWidth)}px`);
  assert.ok(invCheck1440.actionsWidth <= 115, `Acciones en 1440px debe ser <=115px, fue ${Math.round(invCheck1440.actionsWidth)}px`);
  assert.ok(invCheck1440.tableOverflow <= 0, `Tabla Inventario en 1440px no debe recortar Acciones (overflow=${invCheck1440.tableOverflow}px)`);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '03-inventario-1440-light.png') });

  // Verificar también en 1920×1080 modo oscuro (códigos/referencias completos sin desbordamiento)
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.waitForTimeout(150);
  const invCheck1920 = await page.evaluate(() => {
    const scroller = document.querySelector('.inv-virtual-scroll');
    const table = document.querySelector('.inv-desktop-table');
    const firstRow = table.querySelector('tbody tr[data-product-row]');
    return {
      productWidth: firstRow.querySelector('.inv-col-product').getBoundingClientRect().width,
      codesClipped: [...table.querySelectorAll('.inv-product-code')].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent),
      refsClipped: [...table.querySelectorAll('.inv-product-reference')].filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent),
      tableOverflow: scroller.scrollWidth - scroller.clientWidth,
    };
  });
  assert.deepEqual(invCheck1920.codesClipped, [], `Códigos 13 dígitos no deben recortarse en 1920px: ${JSON.stringify(invCheck1920.codesClipped)}`);
  assert.deepEqual(invCheck1920.refsClipped, [], `Referencias no deben recortarse en 1920px: ${JSON.stringify(invCheck1920.refsClipped)}`);
  assert.ok(invCheck1920.productWidth >= 500, `Producto en 1920px debe ser amplio (>=500px), fue ${Math.round(invCheck1920.productWidth)}px`);
  assert.ok(invCheck1920.tableOverflow <= 0, `Tabla Inventario en 1920px sin scroll horizontal: ${invCheck1920.tableOverflow}px`);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '03b-inventario-1920-dark.png') });
  await page.evaluate(() => document.documentElement.classList.remove('dark'));

  await page.setViewportSize({ width: 1280, height: 760 });

  // =========================================================================
  // PUNTO 2: Clientes / Editar cliente — cotejo para dar crédito o no
  // =========================================================================
  await page.goto(`${baseUrl}/clientes`, { waitUntil: 'networkidle' });
  const carlosRow = page.locator('tbody tr', { hasText: 'Carlos Mecánica' });
  await carlosRow.waitFor();
  await carlosRow.getByRole('button', { name: 'Editar' }).click();
  const editDlg = page.getByRole('dialog');
  await editDlg.waitFor();
  const creditSwitch = editDlg.getByRole('switch', { name: /Autorizar crédito/i });
  await creditSwitch.waitFor();
  assert.equal(await creditSwitch.getAttribute('aria-checked'), 'true', 'Por defecto el cliente existente tiene crédito autorizado');
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '04-clientes-editar-cotejo-credito.png'), animations: 'disabled' });

  // Desmarcar crédito -> Límite de crédito se deshabilita -> Guardar
  await creditSwitch.click();
  assert.equal(await creditSwitch.getAttribute('aria-checked'), 'false');
  const limitInput = editDlg.locator('#party-creditLimit');
  assert.equal(await limitInput.isDisabled(), true, 'Límite de crédito debe deshabilitarse al quitar el permiso de crédito');
  await editDlg.getByRole('button', { name: 'Guardar cambios' }).click();
  await editDlg.waitFor({ state: 'hidden' });

  // Recargar para confirmar persistencia real (no solo useState)
  await page.reload({ waitUntil: 'networkidle' });
  const carlosRowAfter = page.locator('tbody tr', { hasText: 'Carlos Mecánica' });
  await carlosRowAfter.waitFor();
  assert.match(await carlosRowAfter.innerText(), /Solo contado/, 'Tabla de Clientes debe mostrar Solo contado tras recargar');
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '05-clientes-solo-contado-persistido.png') });

  // Ir a Ventas y comprobar que Carlos Mecánica NO pasa a crédito y bloquea si intentan forzar Crédito
  await page.goto(`${baseUrl}/ventas`, { waitUntil: 'networkidle' });
  const saleSearch = page.locator('[data-sale-search]');
  await saleSearch.waitFor();
  await saleSearch.fill('PASTILLA');
  await page.locator('.sale-search-result').first().click();
  await page.waitForFunction(() => document.querySelectorAll('.sale-cart tbody tr').length === 1);
  await page.locator('[data-sale-summary-trigger="true"]').click();
  await page.locator('.sale-summary').waitFor();

  await page.locator('[data-sale-customer]').click();
  await page.getByRole('option', { name: 'Carlos Mecánica' }).click();
  assert.match(await page.locator('[data-sale-condition]').innerText(), /Contado/i, 'Al elegir cliente sin crédito, debe permanecer en Contado');

  // Intentar cambiar manualmente Condición a Crédito -> bloqueado con aviso claro
  await page.locator('[data-sale-condition]').click();
  await page.getByRole('option', { name: /Crédito/i }).click();
  assert.match(await page.locator('.sale-summary').innerText(), /no tiene crédito autorizado|sin crédito autorizado/i);
  assert.equal(await page.locator('.sale-checkout-btn').isDisabled(), true, 'Botón Registrar venta debe bloquearse en crédito para cliente solo contado');
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '06-ventas-cliente-sin-credito-bloqueado.png') });

  // Volver a Cliente Contado para probar Punto 3 + audio del dueño
  await page.locator('[data-sale-customer]').click();
  await page.getByRole('option', { name: /Contado/i }).first().click();
  assert.match(await page.locator('[data-sale-condition]').innerText(), /Contado/i);

  // =========================================================================
  // PUNTO 3 + AUDIO DEL DUEÑO: D -> Dejar en, Enter -> Monto recibido (NO factura), monto exacto -> botón verde
  // =========================================================================
  const receivedInput = page.locator('[data-sale-received]');
  const discountInput = page.locator('[data-sale-discount]');
  const checkoutBtn = page.locator('.sale-checkout-btn');
  await receivedInput.focus();

  // Aplicar primero 10% y luego pulsar D desde Monto recibido -> cambia a "Dejar en", limpia el "10" previo y enfoca el campo de descuento
  await page.getByRole('button', { name: '10%', exact: true }).click();
  await receivedInput.focus();
  await page.keyboard.press('d');
  await page.waitForFunction(() => document.activeElement?.matches('[data-sale-discount]'));
  const targetBtnPressed = await page.getByRole('button', { name: 'Dejar total en' }).getAttribute('aria-pressed');
  assert.equal(targetBtnPressed, 'true', 'Tecla D en Monto recibido debe activar modo Dejar en');
  assert.equal(await discountInput.inputValue(), '', 'Tecla D debe limpiar el descuento porcentual previo al cambiar a Dejar en');

  // Escribir cantidad en Dejar en (2100 en vez de 2350) y pulsar Enter -> NO debe facturar, debe ir a Monto recibido
  await discountInput.fill('2100');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.matches('[data-sale-received]'));
  assert.equal(await page.getByRole('dialog').count(), 0, 'Enter en Dejar en NO debe abrir diálogo ni facturar');
  assert.equal(await page.locator('.sale-cart tbody tr').count(), 1, 'El carrito debe seguir abierto tras Enter en Dejar en');
  assert.match(await page.locator('.sale-summary-total').innerText(), /2,100/, 'El total debe reflejar el precio acordado en Dejar en');

  // Confirmar que con monto vacío o monto mayor (con devuelta), el botón NO es verde
  assert.equal(await checkoutBtn.getAttribute('data-exact-cash'), null, 'Sin monto recibido el botón no debe ser verde');
  await receivedInput.fill('2500');
  assert.equal(await checkoutBtn.getAttribute('data-exact-cash'), null, 'Con devuelta (monto mayor al total) el botón sigue rojo');

  // Colocar la cantidad exacta (2100) -> barra Registrar venta pasa a VERDE
  await receivedInput.fill('2100');
  await page.waitForFunction(() => document.querySelector('.sale-checkout-btn')?.getAttribute('data-exact-cash') === 'true');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.sale-checkout-btn')).backgroundColor === 'rgb(5, 150, 105)');
  const exactBg = await checkoutBtn.evaluate((el) => getComputedStyle(el).backgroundColor);
  assert.equal(exactBg, 'rgb(5, 150, 105)', `Botón Registrar venta en monto exacto debe ser verde, fue ${exactBg}`);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '07-ventas-monto-exacto-verde-light.png'), animations: 'disabled' });

  // =========================================================================
  // PUNTO 4: Al cobrar venta, flechas navegan Imprimir y Nueva venta (+ P y N)
  // =========================================================================
  await receivedInput.focus();
  await page.keyboard.press('Enter');
  const receiptDlg = page.getByRole('dialog');
  await receiptDlg.getByText('Venta registrada').waitFor();

  // Al abrir, Nueva venta tiene el foco; ArrowLeft mueve foco a Imprimir; ArrowRight regresa a Nueva venta
  await page.waitForFunction(() => document.activeElement?.textContent?.includes('Nueva venta'));
  await page.keyboard.press('ArrowLeft');
  await page.waitForFunction(() => document.activeElement?.textContent?.includes('Imprimir'));
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '08-recibo-foco-flechas-imprimir.png'), animations: 'disabled' });

  // Enter estando en Imprimir imprime el recibo sin cerrar
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__printCalled >= 1);
  assert.equal(await receiptDlg.isVisible(), true, 'Imprimir no cierra el diálogo de recibo');

  // ArrowRight regresa a Nueva venta y Enter cierra e inicia nueva venta
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(() => document.activeElement?.textContent?.includes('Nueva venta'));
  await page.keyboard.press('Enter');
  await receiptDlg.waitFor({ state: 'hidden' });

  // =========================================================================
  // PUNTO 5: Ventas en espera enumeradas y tecla numérica selecciona y ejecuta
  // =========================================================================
  await page.keyboard.press('F11');
  const heldDlg = page.getByRole('dialog');
  await heldDlg.getByRole('heading', { name: 'Ventas en espera' }).waitFor();

  const holdNumbers = await heldDlg.locator('[data-hold-number]').allTextContents();
  assert.deepEqual(holdNumbers.map((s) => s.trim()), ['1', '2', '3'], `Ventas en espera deben estar enumeradas 1, 2, 3: ${JSON.stringify(holdNumbers)}`);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '09-ventas-en-espera-enumeradas.png'), animations: 'disabled' });

  // Confirmar que si el usuario enfoca el buscador de ventas en espera y escribe dígitos (ej. "2"), busca sin disparar atajo numérico
  const heldSearchInput = heldDlg.getByLabel('Buscar venta en espera');
  await heldSearchInput.click();
  await page.keyboard.type('2');
  assert.equal(await heldSearchInput.inputValue(), '2', 'Escribir dígitos dentro del buscador de Ventas en espera debe permitir búsquedas numéricas');
  assert.equal(await heldDlg.isVisible(), true);
  await heldSearchInput.fill('');
  // Cerrar y volver a abrir con F11 (foco por defecto en el diálogo) -> pulsar 2 retoma de inmediato la #2
  await page.keyboard.press('Escape');
  await heldDlg.waitFor({ state: 'hidden' });
  await page.keyboard.press('F11');
  await heldDlg.getByRole('heading', { name: 'Ventas en espera' }).waitFor();

  // Pulsar el número 2 -> selecciona y ejecuta la #2 (Taller Luis - CR-V)
  await page.keyboard.press('2');
  await heldDlg.waitFor({ state: 'hidden', timeout: 5000 });
  await page.waitForFunction(() => document.querySelectorAll('.sale-cart tbody tr').length === 1);
  const resumedCartText = await page.locator('.sale-cart').innerText();
  assert.match(resumedCartText, /PASTILLA DE FRENO/i, 'Pulsar 2 debe retomar la venta en espera #2');

  // Con artículos en carrito, abrir F11 (foco en campo Nombre) y escribir dígitos NO debe activar atajo numérico
  await page.keyboard.press('F11');
  await heldDlg.getByRole('heading', { name: 'Ventas en espera' }).waitFor();
  const holdNameInput = heldDlg.locator('#held-sale-name');
  await holdNameInput.focus();
  await holdNameInput.fill('');
  await page.keyboard.type('Corolla 2020');
  assert.equal(await holdNameInput.inputValue(), 'Corolla 2020', 'Escribir números en el nombre de venta en espera debe funcionar normal');
  assert.equal(await heldDlg.isVisible(), true);
  await page.keyboard.press('Escape');
  await heldDlg.waitFor({ state: 'hidden' });

  // =========================================================================
  // AUDITORÍA 13 PULGADAS (1093×640 — Windows 13" a escala 125%)
  // =========================================================================
  await page.setViewportSize({ width: 1093, height: 640 });
  await page.goto(`${baseUrl}/clientes`, { waitUntil: 'networkidle' });
  const c1093Overflow = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth);
  assert.ok(c1093Overflow <= 0, `Clientes 1093×640 sin desbordamiento horizontal: ${c1093Overflow}px`);
  await page.locator('tbody tr', { hasText: 'Carlos Mecánica' }).getByRole('button', { name: 'Editar' }).click();
  const editDlg1093 = page.getByRole('dialog');
  await editDlg1093.waitFor();
  const editBox1093 = await editDlg1093.boundingBox();
  assert.ok(editBox1093 && editBox1093.y >= 0 && editBox1093.y + editBox1093.height <= 642, `Editar cliente debe caber en 1093×640: ${JSON.stringify(editBox1093)}`);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '13-clientes-editar-1093x640.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await editDlg1093.waitFor({ state: 'hidden' });

  await page.goto(`${baseUrl}/ventas`, { waitUntil: 'networkidle' });
  await page.locator('[data-sale-summary-trigger="true"]').click();
  await page.locator('[data-sale-received]').fill('2350');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.sale-checkout-btn')).backgroundColor === 'rgb(5, 150, 105)');
  const v1093 = await page.evaluate(() => {
    const btn = document.querySelector('.sale-checkout-btn')?.getBoundingClientRect();
    return {
      overflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth,
      btnBottom: btn ? Math.round(btn.bottom) : 9999,
      btnVisible: Boolean(btn && btn.width > 100 && btn.height >= 32),
    };
  });
  assert.ok(v1093.overflow <= 0, `Ventas 1093×640 sin desbordamiento horizontal: ${v1093.overflow}px`);
  assert.ok(v1093.btnVisible, `Botón Registrar venta visible en 1093×640: ${JSON.stringify(v1093)}`);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '14-ventas-1093x640.png'), animations: 'disabled' });

  await page.keyboard.press('F11');
  const held1093 = page.getByRole('dialog');
  await held1093.getByRole('heading', { name: 'Ventas en espera' }).waitFor();
  const heldBox1093 = await held1093.boundingBox();
  assert.ok(heldBox1093 && heldBox1093.y >= 0 && heldBox1093.y + heldBox1093.height <= 642, `Ventas en espera debe caber en 1093×640: ${JSON.stringify(heldBox1093)}`);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '15-espera-1093x640.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await held1093.waitFor({ state: 'hidden' });

  await page.locator('[data-sale-received]').focus();
  await page.keyboard.press('Enter');
  const rec1093 = page.getByRole('dialog');
  await rec1093.getByText('Venta registrada').waitFor();
  const recBox1093 = await rec1093.boundingBox();
  assert.ok(recBox1093 && recBox1093.y >= 0 && recBox1093.y + recBox1093.height <= 642, `Recibo debe caber en 1093×640: ${JSON.stringify(recBox1093)}`);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '16-recibo-1093x640.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await rec1093.waitFor({ state: 'hidden' });

  await page.setViewportSize({ width: 1280, height: 760 });
  // =========================================================================
  // TEMA OSCURO + MÓVIL (390×844) sin desbordamiento
  // =========================================================================
  await page.getByRole('button', { name: 'Cambiar tema', exact: true }).click();
  await page.locator('[data-sale-search]').fill('PASTILLA');
  await page.locator('.sale-search-result').first().click();
  await page.waitForFunction(() => document.querySelectorAll('.sale-cart tbody tr').length === 1);
  await page.locator('[data-sale-summary-trigger="true"]').click();
  await page.locator('[data-sale-received]').fill('2350');
  await page.waitForFunction(() => document.querySelector('.sale-checkout-btn')?.getAttribute('data-exact-cash') === 'true');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.sale-checkout-btn')).backgroundColor === 'rgb(5, 150, 105)');
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '10-ventas-exacto-verde-dark.png'), animations: 'disabled' });

  await page.goto(`${baseUrl}/inventario`, { waitUntil: 'networkidle' });
  await page.locator('.inv-desktop-table tbody tr[data-product-row]').first().waitFor();
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '11-inventario-1280-dark.png') });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${baseUrl}/inventario`, { waitUntil: 'networkidle' });
  const invMobileOverflow = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth);
  assert.ok(invMobileOverflow <= 0, `Inventario móvil sin desbordamiento: ${invMobileOverflow}px`);
  const mobileInvText = await page.locator('article').first().innerText();
  assert.ok(!mobileInvText.includes('RD$'), 'Tarjeta móvil de Inventario no debe mostrar RD$');
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '12-inventario-mobile-dark.png') });

  assert.deepEqual(pageErrors, [], `Errores de página inesperados: ${pageErrors.join('; ')}`);
});
