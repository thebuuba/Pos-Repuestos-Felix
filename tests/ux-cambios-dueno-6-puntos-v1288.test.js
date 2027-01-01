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
import { createApp } from '../src/server.js';
import { temporaryPostgres } from './postgres.js';
import { matchesCustomerQuery, searchCustomers } from '../frontend/src/data/customer-search.js';

const EVIDENCE_DIR = process.env.CAMBIOS_V1288_EVIDENCE_DIR || '';
const BROWSER_CHANNEL = process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'darwin' ? 'chrome' : 'msedge');

test('Punto 2 unitario: búsqueda difusa y fuera de orden de clientes con ranking determinista', () => {
  const customers = [
    { id: 1, name: 'Cliente Contado', phone: '', rnc: '', isCashCustomer: true },
    { id: 2, name: 'Juan Carlos Pérez', phone: '809-555-1212', rnc: '131000101' },
    { id: 3, name: 'Carlos Mecánica Express', phone: '829-444-3322', rnc: '' },
    { id: 4, name: 'Taller El Primo SRL', phone: '809-777-8899', rnc: '101222333' },
    { id: 5, name: 'José Antonio Núñez', phone: '849-111-2233', rnc: '' },
    { id: 6, name: 'Ferretería La Unión', phone: '809-999-0000', rnc: '' },
  ];

  // Fuera de orden y sin tildes
  assert.deepEqual(searchCustomers(customers, 'perez juan').map((c) => c.id), [2]);
  assert.deepEqual(searchCustomers(customers, 'primo taller').map((c) => c.id), [4]);
  assert.deepEqual(searchCustomers(customers, 'nunez jose').map((c) => c.id), [5]);

  // Errores tipográficos (difusa) + fuera de orden
  assert.deepEqual(searchCustomers(customers, 'peres juan').map((c) => c.id), [2]);
  assert.deepEqual(searchCustomers(customers, 'calros mecanika').map((c) => c.id), [3]);
  assert.deepEqual(searchCustomers(customers, 'taler primo').map((c) => c.id), [4]);
  assert.deepEqual(searchCustomers(customers, 'ferreter union').map((c) => c.id), [6]);

  // Teléfono y RNC compactos (sin guiones)
  assert.deepEqual(searchCustomers(customers, '8095551212').map((c) => c.id), [2]);
  assert.deepEqual(searchCustomers(customers, '101222333').map((c) => c.id), [4]);

  // Ranking: prefijo/en orden siempre vence a coincidencias en otro orden o difusas
  const carlosOrder = searchCustomers(customers, 'carlos').map((c) => c.id);
  assert.equal(carlosOrder[0], 3, 'Carlos Mecánica debe salir primero al buscar "carlos"');
  assert.ok(carlosOrder.includes(2), 'Juan Carlos Pérez también debe aparecer');

  // Sin falsos positivos ruidosos y seguridad con tokens largos (>= 256 chars) o valores numéricos
  assert.equal(matchesCustomerQuery(customers[1], '8099990000'), false);
  assert.equal(matchesCustomerQuery(customers[1], 'zzzzzz'), false);
  const longA = 'a'.repeat(300);
  const longB = 'b'.repeat(300);
  assert.equal(matchesCustomerQuery({ id: 99, name: longA, phone: 8095551212 }, longB), false);
  assert.equal(matchesCustomerQuery({ id: 99, name: 'Test', phone: 8095551212 }, '8095551212'), true);
});

test('E2E 6 nuevos puntos del dueño (v1.2.88): tecla C→Cliente con flechas, búsqueda difusa, CxC cliente sin deuda, Enter/Tab búsqueda principal→módulo, auto-guardado de cambios en Compras y cerrar→Nueva venta al imprimir', { timeout: 180_000 }, async (t) => {
  const assetsDir = await mkdtemp(path.join(tmpdir(), 'felix-v1288-'));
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
  const initial = await readSnapshot(pool, 'Pruebas v1.2.88');
  const owner = { id: randomUUID(), name: 'Dueño', role: 'dueno' };
  const write = (urlPath, payload) =>
    writeOperation(pool, 'POST', urlPath, { databaseId: initial.databaseId, ...payload }, randomUUID(), 'Pruebas v1.2.88', owner);

  const formula = await write('/api/formulas', {
    nombre: 'Fórmula Importadora 01',
    factorCosto: '1.10',
    recargo1: '35',
    recargo2: '20',
    recargo3: '20',
  });
  await write('/api/suplidores', {
    nombre: '01 IMPORTADORA CENTRAL',
    formulaId: formula.result.id,
  });

  await write('/api/productos', {
    codigo: 'TX-2289',
    referencia: 'REF-TX-2289',
    nombre: 'CEMENTO PARCH TITAX ORIGINAL',
    costo: '100.0000',
    precio1: '180.00',
    precio2: '140.00',
    precio3: '140.00',
    stock: '5',
    stockMinimo: '3',
    gravado: false,
  });
  await write('/api/productos', {
    codigo: 'FIL-100',
    referencia: 'OF-100',
    nombre: 'FILTRO DE ACEITE HONDA 150',
    costo: '200.0000',
    precio1: '350.00',
    precio2: '300.00',
    precio3: '300.00',
    stock: '25',
    stockMinimo: '4',
    gravado: false,
  });
  await write('/api/productos', {
    codigo: 'BUJ-10',
    referencia: 'CR7HSA',
    nombre: 'BUJIA NGK 125CC',
    costo: '90.0000',
    precio1: '180.00',
    precio2: '150.00',
    precio3: '150.00',
    stock: '30',
    stockMinimo: '5',
    gravado: false,
  });

  const custJuan = await write('/api/clientes', { nombre: 'Juan Carlos Pérez', tel: '809-555-1212', rnc: '', limiteCredito: '0', permiteCredito: true });
  const custCarlosDeuda = await write('/api/clientes', { nombre: 'Carlos Mecánica Express', tel: '829-444-3322', rnc: '', limiteCredito: '0', permiteCredito: true });
  await write('/api/clientes', { nombre: 'Carlos Limpio Taller', tel: '809-222-3344', rnc: '', limiteCredito: '0', permiteCredito: true });
  await write('/api/clientes', { nombre: 'Ana María Rodríguez', tel: '849-888-7766', rnc: '', limiteCredito: '0', permiteCredito: true });

  const turn = await write('/api/caja/abrir', { monto: '5000' });
  const snap = await readSnapshot(pool, 'Pruebas v1.2.88');
  const prodFiltro = snap.state.productos.find((p) => p.codigo === 'FIL-100');

  // Seed 1 venta a crédito para Carlos Mecánica Express (debe 700); Ana y Carlos Limpio NO tienen deuda
  await write('/api/ventas', {
    cajaId: turn.result.id,
    clienteId: custCarlosDeuda.result.id,
    condicion: 'Credito',
    metodoPago: 'credito',
    tipoComprobante: 'B02',
    versionConfiguracion: snap.state.configuracion.version,
    items: [{ productoId: prodFiltro.id, versionProducto: prodFiltro.version, nivelPrecio: 'precio1', cantidad: '2' }],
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
  // PUNTO 1 + PUNTO 2: C desde Monto recibido → Cliente con flechas (con 2 artículos en carrito) + búsqueda difusa/fuera de orden
  // =========================================================================
  await page.goto(`${baseUrl}/ventas`, { waitUntil: 'networkidle' });
  const saleSearch = page.locator('[data-sale-search]');
  await saleSearch.waitFor();
  await saleSearch.fill('FIL-100');
  await page.locator('.sale-search-result').first().click();
  await page.waitForFunction(() => document.querySelectorAll('.sale-cart tbody tr').length === 1);
  // Agregar un segundo artículo al carrito para validar que tecla C nunca filtre ArrowDown a la tabla del carrito
  await saleSearch.fill('BUJ-10');
  await page.locator('.sale-search-result').first().click();
  await page.waitForFunction(() => document.querySelectorAll('.sale-cart tbody tr').length === 2);

  // Abrir Datos de la factura (el foco cae en Monto recibido)
  await page.locator('[data-sale-summary-trigger="true"]').click();
  await page.waitForFunction(() => document.activeElement?.matches('[data-sale-received]'));

  // Pulsar C desde Monto recibido -> debe abrir el selector de cliente con foco en búsqueda (sin saltar al carrito)
  await page.keyboard.press('c');
  const custSearchInput = page.getByLabel('Buscar cliente', { exact: true });
  await custSearchInput.waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Buscar cliente');

  // Probar navegación con flechas (ArrowDown × 2 -> ArrowUp × 1 -> Enter)
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  const highlightedName = await page.locator('[role="listbox"][aria-label="Clientes"] [data-highlighted="true"]').getAttribute('aria-label');
  assert.ok(highlightedName && highlightedName !== 'Cliente Contado', `Flechas deben avanzar por la lista de clientes, quedó en: ${highlightedName}`);
  await page.keyboard.press('Enter');
  await custSearchInput.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('[data-sale-customer]').innerText(), highlightedName);

  // Volver a abrir con C (desde botón Registrar venta o cambiando a contado) y probar búsqueda difusa / fuera de orden
  await page.locator('[data-sale-customer]').click();
  await custSearchInput.waitFor({ state: 'visible' });
  await custSearchInput.fill('peres juan');
  const fuzzyOpts1 = await page.locator('[role="listbox"][aria-label="Clientes"] [role="option"]').allTextContents();
  assert.ok(fuzzyOpts1.some((t) => t.includes('Juan Carlos Pérez')), `Búsqueda difusa/desordenada "peres juan" debe encontrar a Juan Carlos Pérez: ${JSON.stringify(fuzzyOpts1)}`);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '01-ventas-cliente-difuso-1280.png'), animations: 'disabled' });

  await custSearchInput.fill('rodriges ana');
  const fuzzyOpts2 = await page.locator('[role="listbox"][aria-label="Clientes"] [role="option"]').allTextContents();
  assert.ok(fuzzyOpts2.some((t) => t.includes('Ana María Rodríguez')), `Búsqueda difusa/desordenada "rodriges ana" debe encontrar a Ana María Rodríguez: ${JSON.stringify(fuzzyOpts2)}`);

  // Seleccionar Cliente Contado -> debe volver foco a Monto recibido para cobrar en efectivo
  await custSearchInput.fill('Contado');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.matches('[data-sale-received]'));

  // =========================================================================
  // PUNTO 6 (Venta): al imprimir la factura de venta, espera a afterprint (si beforeprint disparó), cierra el cuadro y pasa a Nueva venta
  // =========================================================================
  await page.locator('[data-sale-received]').fill('530');
  await page.keyboard.press('Enter');
  const saleReceiptDlg = page.getByRole('dialog');
  await saleReceiptDlg.getByText('Venta registrada').waitFor();
  // Simular navegador con beforeprint asíncrono: no debe cerrar a los 120ms, sino estrictamente al recibir afterprint
  await page.evaluate(() => {
    window.__finishPrint = () => window.dispatchEvent(new Event('afterprint'));
    window.print = () => {
      window.__printCalled += 1;
      window.dispatchEvent(new Event('beforeprint'));
    };
  });
  const printsBeforeSale = await page.evaluate(() => window.__printCalled);
  await saleReceiptDlg.getByRole('button', { name: /Imprimir/i }).click();
  await page.waitForFunction((n) => window.__printCalled > n, printsBeforeSale);
  await page.waitForTimeout(220);
  assert.equal(await saleReceiptDlg.isVisible(), true, 'El recibo debe seguir montado mientras la vista previa de impresión está abierta (antes de afterprint)');
  await page.evaluate(() => window.__finishPrint());
  await saleReceiptDlg.waitFor({ state: 'hidden', timeout: 5000 });
  assert.equal(new URL(page.url()).pathname, '/ventas');
  await page.waitForFunction(() => document.activeElement?.matches('[data-sale-search]'));
  assert.equal(await page.locator('.sale-cart tbody tr').count(), 0, 'Debe iniciar una nueva venta limpia tras imprimir');
  // Restaurar stub simple para el resto del test
  await page.evaluate(() => { window.print = () => { window.__printCalled += 1; }; });

  // =========================================================================
  // PUNTO 4 (Inventario) + PUNTO 4 (Cuentas por cobrar): Enter y Tab de búsqueda principal -> búsqueda del módulo
  // =========================================================================
  // Navegar por la app (click en enlace del menú) hacia Inventario -> TopBar recibe foco automáticamente
  await page.locator('a[href="/inventario"]').first().click();
  await page.waitForURL((u) => u.pathname === '/inventario');
  await page.locator('.inv-desktop-table tbody tr[data-product-row]').first().waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Buscar en el sistema');

  // Tab en búsqueda principal -> salta directo al buscador de Inventario
  await page.keyboard.press('Tab');
  await page.waitForFunction(() => document.activeElement?.matches('[data-shortcut-search="true"]'));

  // Volver a enfocar búsqueda principal, escribir algo sin coincidencias + Enter -> NO salta, muestra "Sin coincidencias"
  await page.getByLabel('Buscar en el sistema').click();
  await page.getByLabel('Buscar en el sistema').fill('zzzznoexiste999');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Buscar en el sistema');
  await page.getByLabel('Buscar en el sistema').fill('');
  // Con búsqueda principal vacía + Enter -> salta directo al buscador de Inventario
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.matches('[data-shortcut-search="true"]'));

  // Navegar por la app hacia Cuentas x cobrar -> TopBar recibe foco automáticamente
  await page.locator('a[href="/cuentas-por-cobrar"]').first().click();
  await page.waitForURL((u) => u.pathname === '/cuentas-por-cobrar');
  await page.locator('main [data-shortcut-search="true"]').waitFor();
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Buscar en el sistema');

  // Enter en búsqueda principal -> salta directo al buscador de Cuentas x cobrar
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.matches('[data-shortcut-search="true"]'));

  // Volver a enfocar búsqueda principal y pulsar Tab -> salta directo al buscador de Cuentas x cobrar
  await page.getByLabel('Buscar en el sistema').click();
  await page.keyboard.press('Tab');
  await page.waitForFunction(() => document.activeElement?.matches('[data-shortcut-search="true"]'));

  // =========================================================================
  // PUNTO 3: En Cuentas por cobrar, buscar cliente sin deuda lo muestra en la tabla normal (no aparte debajo) y dice "Cliente sin deuda"
  // =========================================================================
  const cxcSearch = page.locator('main [data-shortcut-search="true"]');
  await cxcSearch.fill('rodriges ana');
  const anaRow = page.locator('table tbody tr[data-debt-free-party]', { hasText: 'Ana María Rodríguez' });
  await anaRow.waitFor({ state: 'visible' });
  assert.equal(await page.locator('[data-testid="cxc-debt-free-results"]').count(), 0, 'No debe haber un recuadro separado debajo para clientes sin deuda');
  const anaText = await anaRow.innerText();
  assert.match(anaText, /Ana María Rodríguez/, `Debe mostrar el cliente buscado dentro de la tabla normal: ${anaText}`);
  assert.match(anaText, /Cliente sin deuda/, `Debe indicar explícitamente "Cliente sin deuda": ${anaText}`);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '02-cxc-cliente-sin-deuda-1280.png'), animations: 'disabled' });

  // Buscar "Carlos": muestra factura pendiente de Carlos Mecánica Express Y a Carlos Limpio Taller como "Cliente sin deuda" en la MISMA tabla normal
  await cxcSearch.fill('Carlos');
  const carlosDebtRow = page.locator('table tbody tr', { hasText: 'Carlos Mecánica Express' });
  const carlosFreeRow = page.locator('table tbody tr[data-debt-free-party]', { hasText: 'Carlos Limpio Taller' });
  await carlosDebtRow.waitFor({ state: 'visible' });
  await carlosFreeRow.waitFor({ state: 'visible' });
  assert.equal(await page.locator('[data-testid="cxc-debt-free-results"]').count(), 0, 'No debe haber sección aparte debajo de la tabla');
  const carlosFreeText = await carlosFreeRow.innerText();
  assert.match(carlosFreeText, /Cliente sin deuda/);
  assert.equal(await page.locator('table tbody tr[data-debt-free-party]', { hasText: 'Carlos Mecánica Express' }).count(), 0, 'No debe marcar como sin deuda al Carlos que sí tiene factura pendiente');
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '03-cxc-mixto-con-y-sin-deuda-1280.png'), animations: 'disabled' });

  // =========================================================================
  // PUNTO 6 (Cobro): al imprimir el recibo de cobro, cierra el cuadro y pasa a Nueva venta (/ventas)
  // =========================================================================
  await cxcSearch.fill('Carlos Mecánica');
  await page.getByRole('button', { name: 'Cobrar', exact: true }).first().click();
  const payDlg = page.getByRole('dialog');
  await payDlg.waitFor();
  await payDlg.getByRole('button', { name: 'Saldar todo' }).click();
  await payDlg.getByRole('button', { name: /^Cobrar / }).click();
  await payDlg.waitFor({ state: 'hidden' });

  const printToastBtn = page.getByRole('button', { name: 'Imprimir recibo' });
  await printToastBtn.waitFor({ state: 'visible' });
  await printToastBtn.click();
  const payReceiptDlg = page.getByRole('dialog');
  await payReceiptDlg.getByText('Recibo de cobro').waitFor();
  const printsBeforePay = await page.evaluate(() => window.__printCalled);
  await payReceiptDlg.getByRole('button', { name: 'Imprimir', exact: true }).click();
  await page.waitForFunction((n) => window.__printCalled > n, printsBeforePay);
  await payReceiptDlg.waitFor({ state: 'hidden', timeout: 5000 });
  await printToastBtn.waitFor({ state: 'hidden', timeout: 5000 });
  await page.waitForURL((u) => u.pathname === '/ventas', { timeout: 5000 });
  await page.waitForFunction(() => document.activeElement?.matches('[data-sale-search]'));

  // Verificar que en CxC, tras saldar a Carlos Mecánica Express:
  // 1) Al buscarlo con un filtro de antigüedad activo, "Ver saldadas (1)" limpia el filtro y muestra su factura saldada
  // 2) Reimprimir desde "Recibos recientes" cierra el diálogo pero NO saca al usuario de /cuentas-por-cobrar
  await page.goto(`${baseUrl}/cuentas-por-cobrar`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: /1–30 días/i }).click();
  await page.locator('main [data-shortcut-search="true"]').fill('Carlos Mecánica');
  await page.getByRole('button', { name: /Ver saldadas \(1\)/ }).click();
  await page.locator('table tbody tr', { hasText: 'Carlos Mecánica Express' }).waitFor();
  await page.getByRole('button', { name: 'Recibos recientes' }).click();
  const recentDlg = page.getByRole('dialog');
  await recentDlg.getByText('Recibos recientes').waitFor();
  await recentDlg.getByRole('button', { name: /Reimprimir/i }).first().click();
  const reprintPayDlg = page.getByRole('dialog');
  await reprintPayDlg.getByText('Recibo de cobro').waitFor();
  await reprintPayDlg.getByRole('button', { name: 'Imprimir', exact: true }).click();
  await reprintPayDlg.waitFor({ state: 'hidden', timeout: 5000 });
  assert.equal(new URL(page.url()).pathname, '/cuentas-por-cobrar', 'Reimprimir recibo histórico no debe sacar al usuario de Cuentas x cobrar');

  // =========================================================================
  // PUNTO 5: Subiendo una compra, los cambios hechos a un producto se guardan y actualizan en el catálogo automáticamente
  // =========================================================================
  await page.goto(`${baseUrl}/compras`, { waitUntil: 'networkidle' });
  const main = page.getByRole('main');
  await main.getByRole('combobox', { name: 'Suplidor', exact: true }).click();
  await page.getByRole('option', { name: /01 IMPORTADORA CENTRAL/ }).click();
  await main.getByLabel('No. factura del suplidor').fill('FAC-AUTO-88');

  // Seleccionar TX-2289, cambiar Mínimo (3 -> 9) y Costo (100 -> 120) en barra y Agregar (Enter)
  const codeInput = main.getByLabel('Código', { exact: true });
  await codeInput.fill('TX-2289');
  await codeInput.press('Enter');
  await main.getByLabel('Cantidad', { exact: true }).fill('6');
  await main.getByLabel('Cantidad', { exact: true }).press('Enter');
  await main.getByLabel('Existencia mínima', { exact: true }).fill('9');
  await main.getByLabel('Existencia mínima', { exact: true }).press('Enter');
  await main.getByLabel('Precio de lista', { exact: true }).press('Enter');
  await main.getByLabel('Costo unitario', { exact: true }).fill('120');
  await main.getByLabel('Costo unitario', { exact: true }).press('Enter');

  const pRow = main.locator('table.purchase-lines-table tbody tr').first();
  await pRow.waitFor();

  // Esperar guardado automático tras agregar la línea -> muestra señal "Guardado" (sin botón manual) y suma +6 de stock de una vez (5 -> 11)
  assert.equal(await pRow.locator('.purchase-quick-save-btn').count(), 0, 'No debe mostrar botón manual de guardar en artículo existente');
  await pRow.locator('[data-catalog-save-state="saved"]').waitFor({ state: 'visible', timeout: 5000 });
  const snapAfterAdd = await readSnapshot(pool, 'Pruebas v1.2.88');
  const txAfterAdd = snapAfterAdd.state.productos.find((p) => p.codigo === 'TX-2289');
  assert.equal(txAfterAdd.stock, 11, 'Al agregar +6 en Compras debe sumarse de una vez al inventario (5 -> 11) para poder venderlo');
  assert.equal(txAfterAdd.stockMinimo, 9, 'El mínimo cambiado al agregar debe guardarse en el catálogo');
  assert.equal(txAfterAdd.costo, 120, 'El costo cambiado al agregar debe guardarse en el catálogo');

  // Probar también agregar un artículo cambiando SOLO la cantidad (sin tocar precio ni costo): BUJ-10 (stock 29 tras venta anterior -> 34 -> 32 -> quitar -> 29)
  const bujBefore = (await readSnapshot(pool, 'Pruebas v1.2.88')).state.productos.find((p) => p.codigo === 'BUJ-10').stock;
  await codeInput.fill('BUJ-10');
  await codeInput.press('Enter');
  await main.getByLabel('Cantidad', { exact: true }).fill('5');
  await main.getByRole('button', { name: 'Agregar', exact: true }).click();
  const bujRow = main.locator('table.purchase-lines-table tbody tr', { hasText: 'BUJ-10' });
  await bujRow.waitFor();
  await bujRow.locator('[data-catalog-save-state="saved"]').waitFor({ state: 'visible', timeout: 5000 });
  let bujSnap = (await readSnapshot(pool, 'Pruebas v1.2.88')).state.productos.find((p) => p.codigo === 'BUJ-10');
  assert.equal(bujSnap.stock, bujBefore + 5, `Agregar solo cantidad (+5) sin tocar precios debe sumar stock de una vez (${bujBefore} -> ${bujBefore + 5}) y marcar Guardado`);

  // Bajar cantidad de BUJ-10 de 5 a 3 -> ajusta delta -2
  await bujRow.getByLabel('Cantidad de la línea').fill('3');
  await bujRow.locator('[data-catalog-save-state="saved"]').waitFor({ state: 'visible', timeout: 5000 });
  bujSnap = (await readSnapshot(pool, 'Pruebas v1.2.88')).state.productos.find((p) => p.codigo === 'BUJ-10');
  assert.equal(bujSnap.stock, bujBefore + 3, `Reducir cantidad 5 -> 3 debe ajustar la existencia (${bujBefore + 5} -> ${bujBefore + 3})`);

  // Quitar BUJ-10 de la compra -> revierte los +3 adelantados
  await bujRow.getByRole('button', { name: 'Quitar', exact: true }).click();
  const removeDlg = page.getByRole('alertdialog');
  await removeDlg.waitFor();
  await removeDlg.getByRole('button', { name: 'Quitar', exact: true }).click();
  await removeDlg.waitFor({ state: 'hidden' });
  await bujRow.waitFor({ state: 'hidden' });
  bujSnap = (await readSnapshot(pool, 'Pruebas v1.2.88')).state.productos.find((p) => p.codigo === 'BUJ-10');
  assert.equal(bujSnap.stock, bujBefore, `Quitar una línea con existencia adelantada debe revertir su stock (${bujBefore + 3} -> ${bujBefore})`);

  // Ahora editar P/Mayor (140 -> 165) y Detalle (180 -> 215) en la fila de TX-2289 SIN salir de la fila ni tocar botón:
  // debe autoguardarse tras el debounce y encender la señal "Guardado" al lado
  await pRow.getByLabel('P/Mayor', { exact: true }).fill('165');
  await pRow.getByLabel('Detalle', { exact: true }).fill('215');
  assert.equal(await pRow.locator('.purchase-quick-save-btn').count(), 0, 'No debe aparecer botón manual al editar artículo existente');
  const savedBadge = pRow.locator('[data-catalog-save-state="saved"]');
  await savedBadge.waitFor({ state: 'visible', timeout: 5000 });
  assert.match(await savedBadge.innerText(), /Guardado/);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '07-compras-autoguardado-guardado-1280.png'), animations: 'disabled' });

  const snapAfterRowEdit = await readSnapshot(pool, 'Pruebas v1.2.88');
  const txAfterRowEdit = snapAfterRowEdit.state.productos.find((p) => p.codigo === 'TX-2289');
  assert.equal(txAfterRowEdit.stock, 11, 'El stock adelantado se mantiene en 11 sin duplicarse al editar precios');
  assert.equal(txAfterRowEdit.precio2, 165, 'P/Mayor editado en la fila debe guardarse automáticamente en el catálogo');
  assert.equal(txAfterRowEdit.precio1, 215, 'Detalle editado en la fila debe guardarse automáticamente en el catálogo');
  assert.equal(snapAfterRowEdit.state.compras.length, 0, 'La factura aún no se ha subido');

  // Comprobar en Punto de venta (/ventas) que TX-2289 ya refleja 11 disp. y precio 215, y VENDER 2 unidades antes de subir la compra
  await page.goto(`${baseUrl}/ventas`, { waitUntil: 'networkidle' });
  await page.locator('[data-sale-search]').fill('TX-2289');
  const txSaleResult = page.locator('.sale-search-result', { hasText: 'TX-2289' }).first();
  await txSaleResult.waitFor({ state: 'visible' });
  const txSaleText = await txSaleResult.innerText();
  assert.match(txSaleText, /215/, 'Ventas debe mostrar de inmediato el precio Detalle 215 recién guardado desde Compras');
  assert.match(txSaleText, /11\s*disp\./, `Ventas debe mostrar de inmediato 11 disp. (5 + 6 adelantados): ${txSaleText}`);
  await txSaleResult.click();
  await page.waitForFunction(() => document.querySelectorAll('.sale-cart tbody tr').length === 1);
  await page.locator('.sale-cart tbody tr input[aria-label^="Cantidad"]').first().fill('2');
  await page.locator('[data-sale-summary-trigger="true"]').click();
  await page.locator('[data-sale-received]').fill('430');
  await page.keyboard.press('Enter');
  const midSaleDlg = page.getByRole('dialog');
  await midSaleDlg.getByText('Venta registrada').waitFor();
  await midSaleDlg.getByRole('button', { name: /Nueva venta/i }).click();
  await midSaleDlg.waitFor({ state: 'hidden' });

  // Comprobar en Inventario (Catálogo de artículos) que refleja stock 9 (11 - 2 vendidos) y todos los cambios
  await page.goto(`${baseUrl}/inventario`, { waitUntil: 'networkidle' });
  const txInvRow = page.locator('.inv-desktop-table tbody tr[data-product-row]', { hasText: 'TX-2289' });
  await txInvRow.waitFor();
  const txInvText = await txInvRow.innerText();
  assert.match(txInvText, /\b9\b/, `Inventario debe mostrar stock/mínimo 9: ${txInvText}`);
  assert.match(txInvText, /\b120\b/, `Inventario debe mostrar costo 120: ${txInvText}`);
  assert.match(txInvText, /\b165\b/, `Inventario debe mostrar P/Mayor 165: ${txInvText}`);
  assert.match(txInvText, /\b215\b/, `Inventario debe mostrar Detalle 215: ${txInvText}`);

  // Volver a Compras (el borrador sigue vivo sin conflicto), probar captura 13" (1093×640) con señal Guardado y subir factura final
  await page.setViewportSize({ width: 1093, height: 640 });
  await page.goto(`${baseUrl}/compras`, { waitUntil: 'networkidle' });
  const pRow1093 = page.locator('table.purchase-lines-table tbody tr').first();
  await pRow1093.waitFor();
  await pRow1093.getByLabel('Detalle', { exact: true }).fill('220');
  await pRow1093.locator('[data-catalog-save-state="saved"]').waitFor({ state: 'visible', timeout: 5000 });
  const compras1093Metrics = await page.evaluate(() => {
    const scrollBox = document.querySelector('.purchase-lines-scroll');
    return {
      pageOverflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth,
      tableOverflow: scrollBox ? scrollBox.scrollWidth - scrollBox.clientWidth : 0,
    };
  });
  assert.ok(compras1093Metrics.pageOverflow <= 0, `Compras 1093×640 con señal Guardado sin desbordamiento de página: ${compras1093Metrics.pageOverflow}px`);
  assert.ok(compras1093Metrics.tableOverflow <= 0, `Compras 1093×640 con señal Guardado sin recorte horizontal interno de iconos: ${compras1093Metrics.tableOverflow}px`);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '08-compras-guardado-1093x640-light.png'), animations: 'disabled' });

  await page.getByRole('button', { name: 'Subir factura al inventario' }).click();
  await page.getByText(/Compra FAC-AUTO-88 subida al inventario/).waitFor();
  const snapFinal = await readSnapshot(pool, 'Pruebas v1.2.88');
  const txFinal = snapFinal.state.productos.find((p) => p.codigo === 'TX-2289');
  assert.equal(txFinal.stock, 9, 'Al subir la factura NO debe volver a sumar los +6 adelantados (5 + 6 - 2 vendidos = 9 exactos)');
  assert.equal(txFinal.stockMinimo, 9);
  assert.equal(txFinal.costo, 120);
  assert.equal(txFinal.precio2, 165);
  assert.equal(txFinal.precio1, 220);

  // Verificar integridad completa de respaldo/restauración tras conciliación de adelanto de stock
  const backupData = await readSnapshot(pool, 'Pruebas v1.2.88', true);
  const restoreRes = await writeOperation(
    pool,
    'POST',
    '/api/restore',
    { databaseId: snapFinal.databaseId, revision: snapFinal.revision, backup: backupData },
    randomUUID(),
    'Pruebas v1.2.88',
    owner,
  );
  assert.equal(restoreRes.state.productos.find((p) => p.codigo === 'TX-2289').stock, 9, 'La restauración del respaldo debe pasar todas las invariantes de movimientos_inventario');

  // =========================================================================
  // AUDITORÍA VISUAL 13 PULGADAS (1093×640 claro y oscuro) + MÓVIL (390×844)
  // =========================================================================
  await page.setViewportSize({ width: 1093, height: 640 });
  await page.goto(`${baseUrl}/cuentas-por-cobrar`, { waitUntil: 'networkidle' });
  await page.locator('main [data-shortcut-search="true"]').fill('Ana');
  await page.locator('table tbody tr[data-debt-free-party]', { hasText: 'Ana María Rodríguez' }).waitFor();
  const cxc1093Overflow = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth);
  assert.ok(cxc1093Overflow <= 0, `CxC 1093×640 sin desbordamiento: ${cxc1093Overflow}px`);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '04-cxc-sin-deuda-1093x640-light.png'), animations: 'disabled' });

  await page.getByRole('button', { name: 'Cambiar tema', exact: true }).click();
  await page.waitForTimeout(150);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '05-cxc-sin-deuda-1093x640-dark.png'), animations: 'disabled' });

  await page.goto(`${baseUrl}/ventas`, { waitUntil: 'networkidle' });
  await page.locator('[data-sale-search]').fill('FIL-100');
  await page.locator('.sale-search-result').first().click();
  await page.locator('[data-sale-summary-trigger="true"]').click();
  await page.waitForFunction(() => document.activeElement?.matches('[data-sale-received]'));
  await page.keyboard.press('c');
  await page.getByLabel('Buscar cliente', { exact: true }).waitFor();
  const v1093Check = await page.evaluate(() => {
    const picker = document.querySelector('[role="listbox"][aria-label="Clientes"]')?.getBoundingClientRect();
    const summary = document.querySelector('.sale-summary')?.getBoundingClientRect();
    return {
      overflow: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth,
      summaryOverflowStyle: getComputedStyle(document.querySelector('.sale-summary')).overflowY,
      pickerVisible: Boolean(picker && picker.height > 80),
      summaryHeight: summary ? Math.round(summary.height) : 0,
    };
  });
  assert.ok(v1093Check.overflow <= 0, `Ventas 1093×640 con picker de cliente sin desbordamiento: ${v1093Check.overflow}px`);
  assert.equal(v1093Check.summaryOverflowStyle, 'visible', 'Panel resumen no debe recortar el dropdown de clientes');
  assert.equal(v1093Check.pickerVisible, true, 'Lista de clientes debe verse sin recortarse en 1093×640');
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '06-ventas-picker-cliente-1093x640-dark.png'), animations: 'disabled' });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${baseUrl}/cuentas-por-cobrar`, { waitUntil: 'networkidle' });
  await page.locator('main [data-shortcut-search="true"]').fill('Ana');
  await page.locator('table tbody tr[data-debt-free-party]', { hasText: 'Ana María Rodríguez' }).waitFor();
  const mobileOverflow = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth);
  assert.ok(mobileOverflow <= 0, `CxC móvil 390×844 sin desbordamiento: ${mobileOverflow}px`);

  assert.deepEqual(pageErrors, [], `Errores de página inesperados: ${pageErrors.join('; ')}`);
});

test('E2E v1.2.93 estrés autoguardado Compras: entrada rápida, edición en vuelo, venta concurrente, reducción antes de subir y recuperación ante 503', { timeout: 180_000 }, async (t) => {
  const assetsDir = await mkdtemp(path.join(tmpdir(), 'felix-v1293-'));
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
  const initial = await readSnapshot(pool, 'Pruebas v1.2.93');
  const owner = { id: randomUUID(), name: 'Dueño', role: 'dueno' };
  const write = (urlPath, payload) =>
    writeOperation(pool, 'POST', urlPath, { databaseId: initial.databaseId, ...payload }, randomUUID(), 'Pruebas v1.2.93', owner);

  const formula = await write('/api/formulas', {
    nombre: 'Fórmula Estrés',
    factorCosto: '1.10',
    recargo1: '35',
    recargo2: '20',
    recargo3: '20',
  });
  await write('/api/suplidores', { nombre: '01 SUPLIDOR ESTRES', formulaId: formula.result.id });
  const turn = await write('/api/caja/abrir', { monto: '1000' });

  const seedProducts = [
    { codigo: 'STR-1', nombre: 'Repuesto Rápido Uno', costo: '100.0000', precio1: '180.00', precio2: '150.00', precio3: '150.00', stock: '10' },
    { codigo: 'STR-2', nombre: 'Repuesto Rápido Dos', costo: '120.0000', precio1: '200.00', precio2: '170.00', precio3: '170.00', stock: '10' },
    { codigo: 'STR-3', nombre: 'Repuesto Rápido Tres', costo: '140.0000', precio1: '230.00', precio2: '190.00', precio3: '190.00', stock: '10' },
    { codigo: 'STR-4', nombre: 'Repuesto Rápido Cuatro', costo: '160.0000', precio1: '260.00', precio2: '220.00', precio3: '220.00', stock: '10' },
    { codigo: 'STR-5', nombre: 'Repuesto Venta Concurrente', costo: '200.0000', precio1: '320.00', precio2: '270.00', precio3: '270.00', stock: '10' },
    { codigo: 'STR-6', nombre: 'Repuesto Reducción Submit', costo: '90.0000', precio1: '160.00', precio2: '130.00', precio3: '130.00', stock: '10' },
    { codigo: 'STR-7', nombre: 'Repuesto Recupera 503', costo: '110.0000', precio1: '190.00', precio2: '155.00', precio3: '155.00', stock: '10' },
  ];
  for (const p of seedProducts) {
    await write('/api/productos', { ...p, stockMinimo: '2', gravado: false });
  }

  server = await createApp(pool, {
    assetsDirectory: pathToFileURL(assetsDir + path.sep),
    hosting: hostingConfig({}),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  browser = await chromium.launch({ channel: BROWSER_CHANNEL, headless: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    locale: 'es-DO',
    timezoneId: 'America/Santo_Domingo',
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  const pageErrors = [];
  const pendingErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (/Resuelve la solicitud pendiente/i.test(msg.text())) pendingErrors.push(msg.text());
  });

  let putDelayMs = 250;
  let fail503Next = false;
  let saw503 = false;
  const putPayloads = [];
  await page.route('**/api/productos/*', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue();
    const payload = route.request().postDataJSON();
    putPayloads.push(payload);
    if (fail503Next && payload?.adelantoCompra === true) {
      fail503Next = false;
      saw503 = true;
      return route.fulfill({ status: 503, json: { error: 'Servicio temporalmente no disponible.' } });
    }
    if (putDelayMs > 0) await new Promise((r) => setTimeout(r, putDelayMs));
    return route.continue();
  });

  const addExisting = async (main, code, qty) => {
    const codeInput = main.getByLabel('Código', { exact: true });
    await codeInput.fill(code);
    await codeInput.press('Enter');
    await main.getByLabel('Cantidad', { exact: true }).fill(String(qty));
    await main.getByRole('button', { name: 'Agregar', exact: true }).click();
  };

  await page.goto(`${baseUrl}/compras`, { waitUntil: 'networkidle' });
  const main = page.getByRole('main');
  await main.getByRole('combobox', { name: 'Suplidor', exact: true }).click();
  await page.getByRole('option', { name: /01 SUPLIDOR ESTRES/ }).click();
  await main.getByLabel('No. factura del suplidor').fill('FAC-STRESS-93');

  // CASO A: Entrada rápida de 4 artículos seguidos con latencia de 250 ms en PUT /api/productos/*
  await addExisting(main, 'STR-1', 2);
  await addExisting(main, 'STR-2', 3);
  await addExisting(main, 'STR-3', 4);
  await addExisting(main, 'STR-4', 5);

  for (const code of ['STR-1', 'STR-2', 'STR-3', 'STR-4']) {
    const row = main.locator('table.purchase-lines-table tbody tr', { hasText: code });
    await row.locator('[data-catalog-save-state="saved"]').waitFor({ state: 'visible', timeout: 10000 });
  }
  assert.equal(await page.getByText(/Resuelve la solicitud pendiente/i).count(), 0, 'No debe aparecer bloqueo de solicitud pendiente en entrada rápida');
  let snap = await readSnapshot(pool, 'Pruebas v1.2.93');
  assert.equal(snap.state.productos.find((p) => p.codigo === 'STR-1').stock, 12);
  assert.equal(snap.state.productos.find((p) => p.codigo === 'STR-2').stock, 13);
  assert.equal(snap.state.productos.find((p) => p.codigo === 'STR-3').stock, 14);
  assert.equal(snap.state.productos.find((p) => p.codigo === 'STR-4').stock, 15);

  // CASO B: Editar P/Mayor y Detalle mientras el autoguardado inicial sigue en vuelo (400 ms)
  putDelayMs = 400;
  await addExisting(main, 'STR-5', 6);
  const str5Row = main.locator('table.purchase-lines-table tbody tr', { hasText: 'STR-5' });
  await str5Row.waitFor();
  await str5Row.getByLabel('P/Mayor', { exact: true }).fill('295');
  await str5Row.getByLabel('Detalle', { exact: true }).fill('355');
  await str5Row.locator('[data-catalog-save-state="saved"]').waitFor({ state: 'visible', timeout: 10000 });
  snap = await readSnapshot(pool, 'Pruebas v1.2.93');
  const str5AfterInFlight = snap.state.productos.find((p) => p.codigo === 'STR-5');
  assert.equal(str5AfterInFlight.stock, 16, 'Edición en vuelo no debe duplicar stock');
  assert.equal(str5AfterInFlight.precio2, 295, 'P/Mayor editado durante guardado en vuelo debe persistirse');
  assert.equal(str5AfterInFlight.precio1, 355, 'Detalle editado durante guardado en vuelo debe persistirse');

  // CASO C: Venta concurrente en otro equipo (sin polling en Compras) + edición de precio (deltaStock 0.00)
  putDelayMs = 0;
  const cashCustomerId = snap.state.clientes.find((c) => c.esContado).id;
  await write('/api/ventas', {
    cajaId: turn.result.id,
    clienteId: cashCustomerId,
    condicion: 'Contado',
    metodoPago: 'efectivo',
    tipoComprobante: 'B02',
    versionConfiguracion: snap.state.configuracion.version,
    items: [{ productoId: str5AfterInFlight.id, versionProducto: str5AfterInFlight.version, nivelPrecio: 'precio1', cantidad: '1' }],
  });
  await str5Row.getByLabel('Detalle', { exact: true }).fill('365');
  await str5Row.locator('[data-catalog-save-state="saved"]').waitFor({ state: 'visible', timeout: 10000 });
  snap = await readSnapshot(pool, 'Pruebas v1.2.93');
  const str5AfterConcurrent = snap.state.productos.find((p) => p.codigo === 'STR-5');
  assert.equal(str5AfterConcurrent.stock, 15, 'Edición de solo precio con venta concurrente no debe sobrescribir stock (16 - 1 = 15)');
  assert.equal(str5AfterConcurrent.precio1, 365, 'Detalle 365 debe guardarse aunque el producto cambiara de versión');
  assert.ok(putPayloads.some((p) => p.codigo === 'STR-5' && p.deltaStock === '0.00' && p.adelantoCompra === true),
    'Edición de solo precio desde Compras debe enviar deltaStock 0.00 y adelantoCompra true');

  // CASO E: Caída transitoria 503 en autoguardado con adelantoCompra: true se autorrecupera sin bloquear
  fail503Next = true;
  await addExisting(main, 'STR-7', 3);
  const str7Row = main.locator('table.purchase-lines-table tbody tr', { hasText: 'STR-7' });
  await str7Row.locator('[data-catalog-save-state="saved"]').waitFor({ state: 'visible', timeout: 12000 });
  assert.equal(saw503, true, 'La prueba debe haber simulado un 503 real');
  snap = await readSnapshot(pool, 'Pruebas v1.2.93');
  assert.equal(snap.state.productos.find((p) => p.codigo === 'STR-7').stock, 13, 'STR-7 debe quedar en stock 13 tras recuperarse del 503');

  // CASO D: Reducir cantidad (6 -> 4) e inmediatamente pulsar "Subir factura al inventario" antes del debounce de 750 ms
  await addExisting(main, 'STR-6', 6);
  const str6Row = main.locator('table.purchase-lines-table tbody tr', { hasText: 'STR-6' });
  await str6Row.locator('[data-catalog-save-state="saved"]').waitFor({ state: 'visible', timeout: 10000 });
  await str6Row.getByLabel('Cantidad de la línea').fill('4');
  await main.getByRole('button', { name: 'Subir factura al inventario' }).click();
  await page.getByText(/Compra FAC-STRESS-93 subida al inventario/).waitFor({ timeout: 10000 });

  const finalSnap = await readSnapshot(pool, 'Pruebas v1.2.93');
  assert.equal(finalSnap.state.productos.find((p) => p.codigo === 'STR-1').stock, 12);
  assert.equal(finalSnap.state.productos.find((p) => p.codigo === 'STR-2').stock, 13);
  assert.equal(finalSnap.state.productos.find((p) => p.codigo === 'STR-3').stock, 14);
  assert.equal(finalSnap.state.productos.find((p) => p.codigo === 'STR-4').stock, 15);
  assert.equal(finalSnap.state.productos.find((p) => p.codigo === 'STR-5').stock, 15);
  assert.equal(finalSnap.state.productos.find((p) => p.codigo === 'STR-6').stock, 14, 'Stock de STR-6 tras bajar 6 -> 4 al subir factura debe ser exacto (10 + 4 = 14)');
  assert.equal(finalSnap.state.productos.find((p) => p.codigo === 'STR-7').stock, 13);

  // Verificar integridad completa de respaldo/restauración
  const backupData = await readSnapshot(pool, 'Pruebas v1.2.93', true);
  const restoreRes = await writeOperation(
    pool,
    'POST',
    '/api/restore',
    { databaseId: finalSnap.databaseId, revision: finalSnap.revision, backup: backupData },
    randomUUID(),
    'Pruebas v1.2.93',
    owner,
  );
  assert.equal(restoreRes.state.productos.find((p) => p.codigo === 'STR-6').stock, 14);
  assert.deepEqual(pendingErrors, [], `No deben ocurrir errores de solicitud pendiente: ${pendingErrors.join('; ')}`);
  assert.deepEqual(pageErrors, [], `Errores de página inesperados: ${pageErrors.join('; ')}`);
});
