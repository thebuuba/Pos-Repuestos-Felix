import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { performance } from 'node:perf_hooks';
import { migrateDatabase } from '../src/db/migrations.js';
import { createApp } from '../src/server.js';
import { hostingConfig } from '../src/hosting.js';
import { readSnapshot, writeOperation } from '../src/pos/store.js';
import { readSyncBootstrap } from '../src/pos/sync-operations.js';
import { redactBootstrapForRole } from '../src/pos/roles.js';
import { DesktopLedger } from '../src/desktop/ledger.js';
import { DesktopEngine } from '../src/desktop/engine.js';
import { temporaryPostgres } from './postgres.js';
import { testAuthService } from './fixtures/supabase-auth.js';
import {
  buildAccountsRemindersNotifications,
  buildInventorySalesNotifications,
  buildOperationalNotifications,
  buildSmartNotifications,
  sortSmartNotifications,
} from '../frontend/src/data/smart-notifications.js';
import {
  buildSalesProductLookup,
  matchSaleByQuery,
  parseSaleQuery,
} from '../frontend/src/lib/sales-search.js';
import { peakHoursActivity, reportData } from '../frontend/src/lib/sales-analytics.js';
import { compareSuppliers } from '../frontend/src/lib/suppliers.js';

const ownerActor = { id: 'owner-v1268', name: 'Dueño Félix', role: 'dueno' };
const cashierActor = { id: 'cashier-v1268', name: 'Cajero Mostrador', role: 'cajero' };

test('rendimiento y paridad: notificaciones divididas, sales-search indexado, sales-analytics y suppliers (12k productos / 5k ventas)', () => {
  const products = Array.from({ length: 12000 }, (_, i) => ({
    id: i + 1,
    code: `P-${String(i + 1).padStart(5, '0')}`,
    reference: i % 3 === 0 ? `REF-${i + 1}` : '',
    altCodes: i % 5 === 0 ? [`ALT-${i + 1}`] : [],
    name: i === 42 ? 'Bujía Especial NGK' : `Repuesto Automotriz ${i + 1}`,
    category: i % 2 === 0 ? 'Motor' : 'Frenos',
    stock: i < 5 ? 0 : (i < 20 ? 2 : 15),
    minStock: 5,
    notifyMinStock: true,
    cost: 100,
    prices: { p1: 180, p2: 150, p3: 150 },
  }));

  const now = new Date('2026-12-06T18:00:00-04:00');
  const sales = Array.from({ length: 5000 }, (_, i) => {
    const recent = i < 40;
    const date = recent ? '2026-12-05' : '2025-06-15';
    return {
      id: 5000 - i,
      number: `F-${String(5000 - i).padStart(6, '0')}`,
      ncf: `B020000${String(5000 - i).padStart(4, '0')}`,
      date,
      createdAt: `${date}T15:30:00.000Z`,
      customerId: 1,
      customerName: i === 5 ? 'Taller El Primo' : 'Cliente Contado',
      comprobante: 'B02',
      condition: 'contado',
      method: 'efectivo',
      status: 'pagada',
      subtotal: 152.54,
      itbis: 27.46,
      total: 180,
      discount: 0,
      lines: [
        {
          id: i * 2 + 1,
          productId: recent ? (i % 10) + 1 : ((i * 7) % 12000) + 1,
          code: i === 5 ? 'P-00043' : `P-${String(((i * 7) % 12000) + 1).padStart(5, '0')}`,
          name: i === 5 ? 'Bujía Especial NGK' : `Repuesto ${i}`,
          quantity: 1,
          returned: 0,
          price: 180,
          base: 152.54,
          itbis: 27.46,
          costUnit: '100.0000',
          subtotal: 180,
        },
      ],
    };
  });

  // 1. Paridad exacta entre buildSmartNotifications y los 3 builders divididos
  const full = buildSmartNotifications({
    now,
    hasRuntime: true,
    isOwner: true,
    products,
    sales,
    cashSession: { open: true, id: 1, openedAt: '2026-12-06T12:00:00.000Z' },
    settings: { ncf: [], dailyGoal: 5000 },
  });
  const tNotif0 = performance.now();
  const split = sortSmartNotifications([
    ...buildOperationalNotifications({ now, hasRuntime: true, cashSession: { open: true, id: 1, openedAt: '2026-12-06T12:00:00.000Z' } }),
    ...buildInventorySalesNotifications({ now, hasRuntime: true, isOwner: true, products, sales, ncf: [], dailyGoal: 5000 }),
    ...buildAccountsRemindersNotifications({ now, isOwner: true }),
  ]);
  const notifMs = performance.now() - tNotif0;
  assert.deepEqual(split, full, 'Los builders divididos deben devolver exactamente las mismas alertas');
  assert.ok(notifMs < 250, `buildInventorySalesNotifications tardó demasiado: ${notifMs.toFixed(1)}ms`);

  // 2. sales-search indexado (WeakMap) + parseSaleQuery reutilizable
  const lookup = buildSalesProductLookup(products);
  assert.equal(buildSalesProductLookup(products), lookup, 'buildSalesProductLookup debe cachear por referencia');
  // Warm cache
  const warmParsed = parseSaleQuery('bujia especial');
  for (let i = 0; i < sales.length; i++) matchSaleByQuery(sales[i], warmParsed, lookup);
  const tSearch0 = performance.now();
  const parsed2 = parseSaleQuery('ALT-43');
  const hits = [];
  for (let i = 0; i < sales.length; i++) {
    if (matchSaleByQuery(sales[i], parsed2, lookup).matched) hits.push(sales[i].id);
  }
  const searchMs = performance.now() - tSearch0;
  assert.ok(hits.length > 0, 'Debe encontrar ventas por código alternativo del producto');
  assert.ok(searchMs < 120, `Búsqueda tibia sobre 5,000 ventas tardó demasiado: ${searchMs.toFixed(1)}ms`);

  // 3. sales-analytics omite fechas viejas antes de construir Date/Intl
  const tPeak0 = performance.now();
  const peak = peakHoursActivity(sales, '2026-12-06');
  const peakMs = performance.now() - tPeak0;
  assert.ok(peak.values !== null, 'Debe detectar ventas en los últimos 30 días');
  assert.ok(peakMs < 100, `peakHoursActivity tardó demasiado: ${peakMs.toFixed(1)}ms`);

  const rep = reportData(sales, products, '30d', '2026-12-06', true);
  assert.equal(rep.valid.length, 40);

  // 4. compareSuppliers conserva orden numérico por prefijo con Intl.Collator compartido
  const sortedSup = [
    { id: 1, name: '10 Importadora' },
    { id: 2, name: '02 Repuestos Sur' },
    { id: 3, name: 'Zeta General' },
    { id: 4, name: '01 Central' },
  ].sort(compareSuppliers);
  assert.deepEqual(sortedSup.map((s) => s.name), ['01 Central', '02 Repuestos Sur', '10 Importadora', 'Zeta General']);
});

test('backend + Windows offline SQLite: bootstrap minimal conserva billetes opcionales y desglose de cierres para cajero, y recordatorios toleran vínculos eliminados', { timeout: 90000 }, async (t) => {
  const database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  const dir = await mkdtemp(path.join(tmpdir(), 'felix-v1268-offline-'));
  let cloud;
  let engine;
  t.after(async () => {
    if (engine) await engine.close();
    await cloud?.end();
    await admin.end();
    await database.stop();
    await rm(dir, { recursive: true, force: true });
  });

  await migrateDatabase(admin);
  cloud = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  const init = await readSnapshot(cloud, 'Prueba v1.2.68');
  const write = (method, routePath, body, actor = ownerActor) =>
    writeOperation(cloud, method, routePath, { databaseId: init.databaseId, ...body }, randomUUID(), 'Prueba v1.2.68', actor);

  // 1. Dueño activa billetes opcionales [200, 1000, 2000]
  await write('PUT', '/api/configuracion', {
    version: init.state.configuracionVersion,
    billetesAperturaOpcionales: [200, 1000, 2000],
  });

  // 2. Abre y cierra turno con desglose completo de billetes
  const openRes = await write('POST', '/api/caja/abrir', {
    monto: '3000',
    desglose: { '1000': 1, '2000': 1 },
  });
  const turnId = openRes.result.id;
  await write('POST', '/api/caja/cerrar', {
    cajaId: turnId,
    version: openRes.state.caja.session.version,
    conteo: '3000',
    desglose: { '1000': 1, '2000': 1 },
  }, ownerActor);

  // 3. Bootstrap MINIMAL (exactamente como envía Windows Desktop) + redacción para cajero
  const minimalRaw = await readSyncBootstrap(cloud, 'Prueba v1.2.68', undefined, { minimal: true });
  assert.equal(minimalRaw.snapshot.state, undefined, 'minimal bootstrap no incluye snapshot.state');
  const cashierDownload = redactBootstrapForRole(minimalRaw, 'cajero');
  assert.equal(cashierDownload.backup.tables.bitacora_actividad.length, 0, 'Cajero NO debe recibir bitacora_actividad');
  assert.deepEqual(cashierDownload.openingOptionalBills, [200, 1000, 2000]);
  assert.ok(cashierDownload.cashBreakdowns?.[String(turnId)], 'cashBreakdowns debe incluir el turno cerrado');

  // 4. DesktopEngine (Windows SQLite offline) adopta el bootstrap minimal redactado del cajero
  const ledger = new DesktopLedger(dir);
  engine = new DesktopEngine(ledger);
  await engine.adopt(cashierDownload);

  const localSnap = await engine.snapshot();
  assert.deepEqual(
    localSnap.state.configuracion.billetesAperturaOpcionales,
    [200, 1000, 2000],
    'Cajero offline en Windows debe recibir los billetes opcionales de apertura',
  );

  const closureDetail = await engine.cashClosureDetail(turnId, 'cajero');
  assert.deepEqual(closureDetail.openingBreakdown, [
    { denom: 2000, kind: 'billete', qty: 1, subtotal: 2000 },
    { denom: 1000, kind: 'billete', qty: 1, subtotal: 1000 },
  ]);
  assert.deepEqual(closureDetail.closingBreakdown, [
    { denom: 2000, kind: 'billete', qty: 1, subtotal: 2000 },
    { denom: 1000, kind: 'billete', qty: 1, subtotal: 1000 },
  ]);
  assert.equal(closureDetail.closure.closedBy, 'Dueño Félix');

  // 5. Recordatorios con artículo o suplidor eliminado: completar/editar sigue funcionando para dueño y cajero
  const p1 = await write('POST', '/api/productos', {
    codigo: 'DEL-PROD-1',
    nombre: 'Pieza Temporal',
    categoria: 'Motor',
    costo: '50',
    precio1: '100',
    precio2: '90',
    precio3: '90',
    stock: '2',
  });
  const p2 = await write('POST', '/api/productos', {
    codigo: 'DEL-PROD-2',
    nombre: 'Otra Pieza Eliminada',
    categoria: 'Motor',
    costo: '50',
    precio1: '100',
    precio2: '90',
    precio3: '90',
    stock: '2',
  });
  const sup = await write('POST', '/api/suplidores', {
    nombre: '01 Suplidor Temporal',
  });
  const remProd = await write('POST', '/api/recordatorios', {
    titulo: 'Revisar pieza temporal',
    productoId: p1.result.id,
  });
  const remSup = await write('POST', '/api/recordatorios', {
    titulo: 'Llamar a suplidor temporal',
    suplidorId: sup.result.id,
  });

  // Soft-delete ambos productos y el suplidor
  const vP1 = p1.state.productos.find((p) => p.id === p1.result.id).version;
  const vP2 = p2.state.productos.find((p) => p.id === p2.result.id).version;
  const vSup = sup.state.suplidores.find((s) => s.id === sup.result.id).version;
  const vRemProd = remProd.state.recordatorios.find((r) => r.id === remProd.result.id).version;
  const vRemSup = remSup.state.recordatorios.find((r) => r.id === remSup.result.id).version;
  await write('DELETE', `/api/productos/${p1.result.id}`, { version: vP1 });
  await write('DELETE', `/api/productos/${p2.result.id}`, { version: vP2 });
  await write('DELETE', `/api/suplidores/${sup.result.id}`, { version: vSup });

  // Marcar completado conservando el productoId eliminado -> debe pasar (200)
  const completedProd = await write('PUT', `/api/recordatorios/${remProd.result.id}`, {
    version: vRemProd,
    titulo: 'Revisar pieza temporal',
    estado: 'completado',
    productoId: p1.result.id,
    clienteId: null,
    suplidorId: null,
  });
  const remProdAfter = completedProd.state.recordatorios.find((r) => r.id === remProd.result.id);
  assert.equal(remProdAfter.estado, 'completado');

  // Intentar cambiar productoId a OTRO producto eliminado -> sigue devolviendo 400
  await assert.rejects(
    write('PUT', `/api/recordatorios/${remProd.result.id}`, {
      version: remProdAfter.version,
      productoId: p2.result.id,
    }),
    (err) => err.status === 400,
  );

  // Cajero completa recordatorio cuyo suplidor fue eliminado (conservando suplidorId) -> debe pasar (200)
  const completedSup = await write('PUT', `/api/recordatorios/${remSup.result.id}`, {
    version: vRemSup,
    titulo: 'Llamar a suplidor temporal',
    estado: 'completado',
    suplidorId: sup.result.id,
    clienteId: null,
    productoId: null,
  }, cashierActor);
  const remSupAfter = completedSup.state.recordatorios.find((r) => r.id === remSup.result.id);
  assert.equal(remSupAfter.estado, 'completado');

  // Cajero intentando cambiar suplidorId -> sigue rechazado con 403
  await assert.rejects(
    write('PUT', `/api/recordatorios/${remSup.result.id}`, {
      version: remSupAfter.version,
      suplidorId: null,
    }, cashierActor),
    (err) => err.status === 403,
  );
});

test('E2E navegador: F2 escáner USB, cliente rápido Contado, ticket térmico 2 dígitos, quick-save .50, abonos con devolución a crédito, Kardex y orden cajero', { timeout: 120000 }, async (t) => {
  const database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  let appPool;
  let server;
  let cashierServer;
  let cashierAuth;
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    if (cashierServer) {
      cashierServer.closeAllConnections?.();
      await new Promise((resolve) => cashierServer.close(resolve));
    }
    await cashierAuth?.close?.();
    await appPool?.end();
    await admin.end();
    await database.stop();
  });

  await migrateDatabase(admin);
  appPool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  const init = await readSnapshot(appPool, 'E2E v1.2.68');
  const write = (method, routePath, body) =>
    writeOperation(appPool, method, routePath, { databaseId: init.databaseId, ...body }, randomUUID(), 'E2E v1.2.68', ownerActor);

  // Sembrar 1 producto, 1 cliente crédito, 1 suplidor, abrir caja
  const p1 = await write('POST', '/api/productos', {
    codigo: '746001234567',
    nombre: 'Cadena Reforzada 428H',
    categoria: 'Transmisión',
    costo: '400',
    precio1: '1000',
    precio2: '900',
    precio3: '900',
    stock: '10',
    minStock: '2',
  });
  const cust = await write('POST', '/api/clientes', {
    nombre: 'Taller Crédito Prueba',
    limiteCredito: '50000',
  });
  await write('POST', '/api/suplidores', {
    nombre: '01 Suplidor Compras',
    diasCredito: 30,
  });
  const cash = await write('POST', '/api/caja/abrir', { monto: '5000' });

  // Venta a crédito de RD$ 1,000 (2 piezas de 500 o 1 de 1000 — usamos 2 piezas con precio 500 para devolver 1)
  const pRet = await write('POST', '/api/productos', {
    codigo: 'RET-500',
    nombre: 'Bujía Devolución',
    categoria: 'Motor',
    costo: '200',
    precio1: '500',
    precio2: '450',
    precio3: '450',
    stock: '10',
    minStock: '2',
  });
  const snapBeforeSale = await readSnapshot(appPool, 'E2E v1.2.68');
  const liveCust = snapBeforeSale.state.clientes.find((c) => c.id === cust.result.id);
  const livePRet = snapBeforeSale.state.productos.find((p) => p.id === pRet.result.id);
  const creditSale = await write('POST', '/api/ventas', {
    cajaId: cash.result.id,
    clienteId: liveCust.id,
    versionCliente: liveCust.version,
    versionConfiguracion: snapBeforeSale.state.configuracionVersion,
    condicion: 'Credito',
    tipoComprobante: 'B02',
    metodoPago: 'credito',
    items: [{ productoId: livePRet.id, versionProducto: livePRet.version, nivelPrecio: 'precio1', cantidad: '2' }],
  });
  const saleRow = creditSale.state.facturas.find((f) => f.id === creditSale.result.id);
  const detailId = saleRow.items[0].id;
  // Devolución parcial de 1 unidad (RD$ 500 a crédito) -> deuda neta queda en RD$ 500
  const retRes = await write('POST', `/api/ventas/${saleRow.id}/devolver`, {
    version: saleRow.version,
    motivo: 'Cliente trajo una unidad de más',
    metodoReembolso: 'credito',
    items: [{ ventaDetalleId: detailId, cantidad: '1' }],
  });
  const saleAfterRet = retRes.state.facturas.find((f) => f.id === saleRow.id);
  // Cobrar los RD$ 500 restantes -> factura queda saldada (balance = 0)
  await write('POST', '/api/cuentas/cobros', {
    ventaId: saleRow.id,
    version: saleAfterRet.version,
    monto: '500',
    metodoPago: 'efectivo',
    cajaId: cash.result.id,
    nota: 'Saldado completo',
  });

  const assetsDir = pathToFileURL(path.resolve('dist/operational') + path.sep);
  server = await createApp(appPool, {
    assetsDirectory: assetsDir,
    databaseLabel: 'E2E v1.2.68',
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  // --- A. Bug #2: Escáner USB dentro del Catálogo F2 en Ventas ---
  await page.goto(origin + '/ventas');
  await page.locator('[data-sale-search]').waitFor();
  await page.keyboard.press('F2');
  const catalogDlg = page.getByRole('dialog');
  await catalogDlg.waitFor();
  const catalogInput = catalogDlg.locator('input').first();
  await catalogInput.click();
  // 1) Escanear código inexistente en ráfaga rápida (<20ms): muestra aviso sin error no capturado
  await catalogInput.pressSequentially('999999999999', { delay: 5 });
  await catalogInput.press('Enter');
  await catalogDlg.getByText(/No hay un artículo con el código exacto|Código no encontrado/i).waitFor({ timeout: 5000 });
  // 2) Escanear código válido en ráfaga rápida: agrega al carrito y cierra F2 automáticamente
  await catalogInput.fill('');
  await catalogInput.pressSequentially('746001234567', { delay: 5 });
  await catalogInput.press('Enter');
  await catalogDlg.waitFor({ state: 'hidden', timeout: 5000 });
  await page.getByText('Cadena Reforzada 428H').first().waitFor({ timeout: 5000 });

  // --- B. Bug #6: Crear cliente rápido en Ventas con switch Crédito APAGADO ---
  await page.locator('[data-sale-customer="true"]').first().click();
  await page.getByRole('button', { name: /Agregar cliente/i }).click();
  const quickCustDlg = page.getByRole('dialog');
  await quickCustDlg.waitFor();
  await quickCustDlg.getByLabel(/Nombre/i).fill('Cliente Solo Contado');
  const creditToggle = quickCustDlg.getByRole('switch');
  if (await creditToggle.getAttribute('aria-checked') === 'true') {
    await creditToggle.click();
  }
  await quickCustDlg.getByRole('button', { name: /Guardar y seleccionar/i }).click();
  await quickCustDlg.waitFor({ state: 'hidden' });
  const conditionText = await page.locator('[data-sale-condition="true"]').first().innerText();
  assert.match(conditionText, /Contado/i, 'La venta debe permanecer en Contado cuando el switch de Crédito está apagado');

  // --- C. Bug #8: Ticket Térmico permite escribir 72 y 12 sin recortar al instante ---
  await page.goto(origin + '/configuracion?tab=facturacion');
  const widthInput = page.getByLabel('Ancho imprimible del ticket en milímetros');
  await widthInput.scrollIntoViewIfNeeded();
  await widthInput.click();
  await widthInput.fill('');
  await widthInput.pressSequentially('72', { delay: 10 });
  assert.equal(await widthInput.inputValue(), '72', 'Debe poder escribir 72 sin saltar a 56/78');
  await widthInput.blur();
  assert.equal(await widthInput.inputValue(), '72');

  const fontInput = page.getByLabel('Tamaño de letra del ticket en píxeles');
  await fontInput.click();
  await fontInput.fill('');
  await fontInput.pressSequentially('12', { delay: 10 });
  assert.equal(await fontInput.inputValue(), '12', 'Debe poder escribir 12 sin saltar a 9/14');
  await fontInput.blur();
  assert.equal(await fontInput.inputValue(), '12');

  // --- D. Bug #9: Guardado rápido en Compras acepta decimal con punto inicial (.50) ---
  await page.goto(origin + '/compras');
  const mainCompras = page.getByRole('main');
  await mainCompras.getByLabel('Código', { exact: true }).waitFor();
  await mainCompras.getByLabel('Código', { exact: true }).fill('DOT-50');
  await mainCompras.getByLabel('Nombre', { exact: true }).fill('Arandela Punto Cincuenta');
  await mainCompras.getByLabel('Costo unitario', { exact: true }).fill('0.25');
  await mainCompras.getByRole('button', { name: 'Agregar', exact: true }).click();
  const dotRow = mainCompras.locator('tbody tr').filter({ hasText: 'DOT-50' });
  await dotRow.waitFor();
  await dotRow.locator('input[data-row-field="p2"]').fill('.40');
  await dotRow.locator('input[data-row-field="p1"]').fill('.50');
  await dotRow.getByRole('button', { name: 'Guardar artículo nuevo DOT-50' }).click();
  await page.getByText(/Artículo DOT-50 guardado en el catálogo/i).waitFor({ timeout: 5000 });

  // --- E. Bug #11: AccountPaymentsDialog descuenta returnedCredit del saldo ---
  await page.goto(origin + '/cuentas-por-cobrar');
  await page.getByText('Ver saldadas', { exact: true }).click();
  const paidBtn = page.getByRole('button', { name: /Ver abonos de/i }).first();
  await paidBtn.waitFor();
  await paidBtn.click();
  const paymentsDlg = page.getByRole('dialog');
  await paymentsDlg.waitFor();
  const paymentsText = await paymentsDlg.innerText();
  assert.match(paymentsText, /Saldo luego.*RD\$ 0\.00/i, 'El saldo luego del abono debe descontar la devolución a crédito y quedar en RD$ 0.00');
  assert.doesNotMatch(paymentsText, /Saldo luego.*RD\$ 500\.00/i);
  await page.keyboard.press('Escape');

  // --- F. Bug #16: Kardex muestra etiqueta legible (no "anulacion" crudo) ---
  await page.goto(origin + '/inventario?buscar=RET-500');
  await page.getByText('Bujía Devolución').first().waitFor();
  await page.getByRole('button', { name: /Historial/i }).first().click();
  const kardexDlg = page.getByRole('dialog');
  await kardexDlg.waitFor();
  const kardexText = await kardexDlg.innerText();
  assert.match(kardexText, /Anulación \/ devolución/i, 'Kardex debe mostrar etiqueta legible en español');
  assert.doesNotMatch(kardexText, /\banulacion\b/, 'Kardex no debe mostrar el tipo crudo "anulacion"');
  await page.keyboard.press('Escape');

  // --- G. Bug #18: Inventario oculta opciones de orden por Costo y Margen para cajero ---
  cashierAuth = await testAuthService({ role: 'cajero' });
  cashierServer = await createApp(appPool, {
    assetsDirectory: assetsDir,
    databaseLabel: 'E2E v1.2.68',
    hosting: hostingConfig(cashierAuth.env),
  });
  await new Promise((resolve) => cashierServer.listen(0, '127.0.0.1', resolve));
  const cashierOrigin = `http://127.0.0.1:${cashierServer.address().port}`;
  const cashierPage = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  cashierPage.on('pageerror', (err) => pageErrors.push(err.message));
  await cashierPage.goto(cashierOrigin + '/login');
  await cashierPage.getByLabel('Usuario', { exact: true }).fill('felix');
  await cashierPage.getByLabel('Contraseña', { exact: true }).fill('clave-navegador-sintetica-12345');
  await cashierPage.getByRole('button', { name: /Entrar|Iniciar sesión/i }).click();
  await cashierPage.waitForURL(/\/ventas/);
  await cashierPage.goto(cashierOrigin + '/inventario');
  await cashierPage.getByLabel('Ordenar inventario').waitFor();
  await cashierPage.getByLabel('Ordenar inventario').click();
  const sortMenuText = await cashierPage.getByRole('listbox').innerText();
  assert.doesNotMatch(sortMenuText, /Costo:/i, 'Cajero no debe ver opciones de orden por Costo');
  assert.doesNotMatch(sortMenuText, /Margen:/i, 'Cajero no debe ver opciones de orden por Margen');
  await cashierPage.close();

  assert.deepEqual(pageErrors, [], `Errores de página inesperados: ${pageErrors.join('; ')}`);
});
