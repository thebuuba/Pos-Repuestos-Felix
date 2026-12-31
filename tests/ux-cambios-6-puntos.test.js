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
import { filterAndSortCatalog, searchTopProducts } from '../frontend/src/data/product-search.js';
import { formatCashMoney, formatInvoiceCashMoney, formatInvoiceMoney, formatMoney, formatUnitMoney } from '../frontend/src/lib/format.js';

const EVIDENCE_DIR = process.env.CAMBIOS6_EVIDENCE_DIR || '';
const BROWSER_CHANNEL = process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'darwin' ? 'chrome' : 'msedge');

test('Punto 1: búsqueda de palabra pura (ABRO) exige coincidencia de corrido sin romper búsqueda inteligente ni códigos compactos', () => {
  const catalog = [
    { id: 1, code: 'ABR-01', reference: 'SIL-1', name: 'SILICONA ABRO ROJA 85G', brand: 'ABRO', stock: 10, minStock: 3, cost: 100, prices: { p1: 180, p2: 150, p3: 130 } },
    { id: 2, code: 'ABR-02', reference: 'LIMP-2', name: 'ABRO LIMPIADOR DE CARBURADOR', brand: 'ABRO', stock: 5, minStock: 2, cost: 150, prices: { p1: 250, p2: 220, p3: 200 } },
    { id: 3, code: 'BR-01', reference: 'ARO-BROSS', name: 'ARO-BROSS 150 DELANTERO', brand: 'HONDA', stock: 4, minStock: 2, cost: 900, prices: { p1: 1400, p2: 1200, p3: 1100 } },
    { id: 4, code: 'BR-02', reference: 'TAPA-1', name: 'TAPA BROSS 150 DERECHA', brand: 'HONDA', stock: 7, minStock: 3, cost: 300, prices: { p1: 500, p2: 450, p3: 400 } },
    { id: 5, code: 'A-BROSS', reference: 'A-BROSS', name: 'GOMA BROSS 150 TRASERA', brand: 'HONDA', stock: 6, minStock: 2, cost: 800, prices: { p1: 1300, p2: 1150, p3: 1050 } },
    { id: 6, code: 'CAB-01', reference: 'CAB-1', name: 'CABLE CABRO UNIVERSAL', brand: 'GEN', stock: 8, minStock: 2, cost: 90, prices: { p1: 150, p2: 130, p3: 120 } },
    { id: 7, code: 'Y-0858', reference: 'CTR1 901', name: 'GOMA TRASERA 300-18 SHIMIZU', brand: 'SHIMIZU', altCodes: ['YAM-0858'], stock: 9, minStock: 4, cost: 700, prices: { p1: 1200, p2: 1050, p3: 950 } },
    { id: 8, code: 'BUJ-C7HSA', reference: 'NGK-7', name: 'BUJÍA C7HSA NGK ORIGINAL', brand: 'NGK', stock: 20, minStock: 5, cost: 60, prices: { p1: 110, p2: 90, p3: 85 } },
  ];

  // "ABRO" solo trae los productos ABRO (nada de ARO-BROSS, TAPA BROSS, GOMA BROSS, A-BROSS, ni CABRO)
  const abroTop = searchTopProducts(catalog, 'ABRO', 20);
  assert.deepEqual(abroTop.map((p) => p.code), ['ABR-02', 'ABR-01']);

  const abroCatalog = filterAndSortCatalog(catalog, { query: 'ABRO', sortBy: 'default' });
  assert.deepEqual(abroCatalog.map((p) => p.code), ['ABR-02', 'ABR-01']);

  // Búsqueda inteligente por prefijo, multipalabra, tildes y códigos compactos sigue intacta
  assert.deepEqual(searchTopProducts(catalog, 'gom', 10).map((p) => p.code), ['A-BROSS', 'Y-0858']);
  assert.deepEqual(searchTopProducts(catalog, 'goma 300', 10).map((p) => p.code), ['Y-0858']);
  assert.deepEqual(searchTopProducts(catalog, 'y0858', 10).map((p) => p.code), ['Y-0858']);
  assert.deepEqual(searchTopProducts(catalog, 'yam0858', 10).map((p) => p.code), ['Y-0858']);
  assert.deepEqual(searchTopProducts(catalog, 'bujc7', 10).map((p) => p.code), ['BUJ-C7HSA']);
  assert.deepEqual(searchTopProducts(catalog, 'bujia', 10).map((p) => p.code), ['BUJ-C7HSA']);
  assert.deepEqual(searchTopProducts(catalog, '30018', 10).map((p) => p.code), ['Y-0858']);
});

test('Punto 5: formateadores omiten RD$ por defecto y usan $ solo para factura/recibo', () => {
  assert.equal(formatMoney(1250), '1,250.00');
  assert.equal(formatUnitMoney(350.5), '350.50');
  assert.equal(formatCashMoney(500), '500');
  assert.equal(formatInvoiceMoney(1250), '$1,250.00');
  assert.equal(formatInvoiceCashMoney(500), '$500');
});

test('E2E 6 puntos: búsqueda ABRO, ajustar existencia limpia, Compras sin columnas ligadas, alerta CxC persistente + recibos recientes, sin RD$ ($ en factura) y Mín. visible en todos los buscadores', { timeout: 180_000 }, async (t) => {
  const assetsDir = await mkdtemp(path.join(tmpdir(), 'felix-6puntos-'));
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
  const initial = await readSnapshot(pool, 'Pruebas 6 puntos');
  const actor = { id: randomUUID(), name: 'Dueño', role: 'dueno' };
  const write = (urlPath, payload) =>
    writeOperation(pool, 'POST', urlPath, { databaseId: initial.databaseId, ...payload }, randomUUID(), 'Pruebas 6 puntos', actor);

  const productsToSeed = [
    { codigo: 'ABR-01', referencia: 'SIL-85', nombre: 'SILICONA ABRO ROJA 85G', precio1: '180.00', precio2: '150.00', precio3: '125.00', costo: '100.00', stock: '12', stockMinimo: '4' },
    { codigo: 'ABR-02', referencia: 'CARB-02', nombre: 'ABRO LIMPIADOR DE CARBURADOR', precio1: '260.00', precio2: '220.00', precio3: '190.00', costo: '150.00', stock: '8', stockMinimo: '3' },
    { codigo: 'BR-150', referencia: 'ARO-BROSS', nombre: 'ARO-BROSS 150 DELANTERO', precio1: '1450.00', precio2: '1250.00', precio3: '1100.00', costo: '920.00', stock: '5', stockMinimo: '2' },
    { codigo: 'TP-150', referencia: 'TAPA-BR', nombre: 'TAPA BROSS 150 DERECHA', precio1: '550.00', precio2: '480.00', precio3: '420.00', costo: '320.00', stock: '10', stockMinimo: '5' },
    { codigo: 'A-BROSS', referencia: 'GM-150', nombre: 'GOMA BROSS 150 TRASERA', precio1: '1350.00', precio2: '1180.00', precio3: '1020.00', costo: '850.00', stock: '6', stockMinimo: '2' },
  ];
  for (const prod of productsToSeed) {
    await write('/api/productos', { ...prod, gravado: false });
  }
  const customer = await write('/api/clientes', { nombre: 'Taller Carlos Moto', tel: '809-555-1212', rnc: '', limiteCredito: '0' });
  const turn = await write('/api/caja/abrir', { monto: '5000' });
  const snap = await readSnapshot(pool, 'Pruebas 6 puntos');
  const abroProd = snap.state.productos.find((p) => p.codigo === 'ABR-01');
  await write('/api/ventas', {
    cajaId: turn.result.id,
    clienteId: customer.result.id,
    condicion: 'Credito',
    metodoPago: 'credito',
    tipoComprobante: 'B02',
    versionConfiguracion: snap.state.configuracion.version,
    items: [{ productoId: abroProd.id, versionProducto: abroProd.version, nivelPrecio: 'precio1', cantidad: '2' }],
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

  // 1) VENTAS: buscar "ABRO", verificar que solo salen 2 resultados (ABRO), muestra Mín., sin RD$, y $ en Datos de factura
  await page.goto(`${baseUrl}/ventas`, { waitUntil: 'networkidle' });
  const saleSearch = page.locator('[data-sale-search]');
  await saleSearch.waitFor();
  await saleSearch.fill('ABRO');
  await page.locator('.sale-search-result').first().waitFor();
  const saleResultTexts = await page.locator('.sale-search-result').allTextContents();
  assert.equal(saleResultTexts.length, 2, `Solo deben aparecer los 2 artículos ABRO: ${saleResultTexts.join(' | ')}`);
  assert.ok(saleResultTexts.every((txt) => txt.includes('ABRO') && !txt.includes('BROSS')));
  assert.ok(saleResultTexts.every((txt) => /Mín\.\s*\d+/.test(txt)), `Cada resultado de Ventas debe mostrar Mín.: ${saleResultTexts.join(' | ')}`);
  assert.ok(!saleResultTexts.some((txt) => txt.includes('RD$')), `Resultados de Ventas no deben mostrar RD$: ${saleResultTexts.join(' | ')}`);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '01-ventas-busqueda-abro-min.png') });

  // Agregar artículo y abrir Datos de la factura (verificar $ y sin RD$)
  await page.locator('.sale-search-result').first().click();
  await page.waitForFunction(() => document.querySelectorAll('.sale-cart tbody tr').length === 1);
  await page.locator('[data-sale-summary-trigger="true"]').click();
  await page.locator('.sale-summary').waitFor();
  const summaryText = await page.locator('.sale-summary').innerText();
  assert.ok(!summaryText.includes('RD$'), `Datos de la factura no debe tener RD$: ${summaryText}`);
  assert.ok(summaryText.includes('$'), `Datos de la factura debe conservar el signo $: ${summaryText}`);
  const cartText = await page.locator('.sale-cart').innerText();
  assert.ok(!cartText.includes('RD$'), `Carrito no debe tener RD$: ${cartText}`);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '02-ventas-datos-factura-dolar.png'), animations: 'disabled' });

  // 2) INVENTARIO: columna Mín. visible, sin RD$, y Ajustar existencia empieza vacía con placeholder 0
  await page.goto(`${baseUrl}/inventario`, { waitUntil: 'networkidle' });
  await page.locator('.inv-desktop-table thead th').first().waitFor();
  const invHeaders = await page.locator('.inv-desktop-table thead th').allTextContents();
  assert.ok(invHeaders.some((h) => h.trim().startsWith('Mín.')), `Inventario debe tener columna Mín.: ${invHeaders.join(', ')}`);
  const invBodyText = await page.locator('main').innerText();
  assert.ok(!invBodyText.includes('RD$'), 'Inventario no debe mostrar RD$');
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '03-inventario-min-sin-rd.png') });

  // Ajustar existencia
  await page.locator('.inv-desktop-table tbody tr', { hasText: 'ABR-01' }).getByRole('button', { name: /Ajustar existencia/i }).click();
  const adjDlg = page.getByRole('dialog');
  await adjDlg.waitFor();
  const qtyInput = adjDlg.locator('#quick-stock-qty');
  assert.equal(await qtyInput.inputValue(), '', 'Ajustar existencia debe iniciar vacía (sin el 1)');
  assert.equal(await qtyInput.getAttribute('placeholder'), '0', 'Debe mostrar 0 en segundo plano');
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '04-ajustar-existencia-limpia.png') });
  await adjDlg.getByRole('button', { name: 'Agregar unidades' }).click();
  assert.equal(await qtyInput.inputValue(), '', 'Al cambiar a Agregar unidades también queda limpia');
  await qtyInput.fill('3');
  await adjDlg.getByRole('button', { name: 'Guardar ajuste' }).click();
  await adjDlg.waitFor({ state: 'hidden' });

  // 3) COMPRAS: buscador inline con Mín. y sin columnas pegadas + Catálogo F2 sin columnas derechas ligadas
  await page.goto(`${baseUrl}/compras`, { waitUntil: 'networkidle' });
  const purchaseCodeInput = page.getByPlaceholder('Código, referencia o nombre…');
  await purchaseCodeInput.waitFor();
  await purchaseCodeInput.fill('BROSS');
  await page.locator('.purchase-product-results [role="option"]').first().waitFor();
  const purchaseDropText = await page.locator('.purchase-product-results').innerText();
  assert.ok(/Mín\.\s*\d+/.test(purchaseDropText), `Buscador de Compras debe mostrar Mín.: ${purchaseDropText}`);
  assert.ok(!purchaseDropText.includes('RD$'), `Buscador de Compras no debe mostrar RD$: ${purchaseDropText}`);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '05-compras-buscador-inline.png') });

  // Abrir Catálogo completo (F2) en Compras y comprobar geometría de columnas derechas + columna Mín.
  await page.getByRole('button', { name: /Catálogo/i }).click();
  const catDlg = page.getByRole('dialog');
  await catDlg.getByText('Catálogo · Compras').waitFor();
  const catHeaders = await catDlg.locator('.catalog-grid-header > *').allTextContents();
  assert.ok(catHeaders.some((h) => h.trim().startsWith('Mín.')), `Catálogo F2 debe mostrar columna Mín.: ${catHeaders.join(', ')}`);
  const catText = await catDlg.innerText();
  assert.ok(!catText.includes('RD$'), 'Catálogo F2 no debe mostrar RD$');

  const colOverlap = await catDlg.evaluate((dlg) => {
    const row = dlg.querySelector('.catalog-grid-row');
    if (!row) return { ok: false, reason: 'no row' };
    const cells = [...row.children].map((el) => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, width: r.width, scrollW: el.scrollWidth, clientW: el.clientWidth, text: el.textContent?.trim() };
    });
    const overlaps = [];
    for (let i = 1; i < cells.length; i++) {
      if (cells[i].left < cells[i - 1].right - 0.5) {
        overlaps.push({ prev: cells[i - 1].text, curr: cells[i].text, gap: cells[i].left - cells[i - 1].right });
      }
    }
    const capsule = row.querySelector('.catalog-order-capsule');
    const capsuleRect = capsule?.getBoundingClientRect();
    const lastCell = cells[cells.length - 1];
    const capsuleFits = capsuleRect ? capsuleRect.left >= lastCell.left - 1 && capsuleRect.right <= lastCell.right + 1 : true;
    return { ok: overlaps.length === 0 && capsuleFits, overlaps, capsuleFits, cells };
  });
  assert.equal(colOverlap.ok, true, `Columnas de Catálogo Compras no deben ligarse/solaparse: ${JSON.stringify(colOverlap)}`);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '06-compras-catalogo-f2-1280.png') });
  await page.keyboard.press('Escape');
  await catDlg.waitFor({ state: 'hidden' });

  // 4) CUENTAS X COBRAR: alerta de cobro persiste hasta imprimir + Recibos recientes reimprime recibos
  await page.goto(`${baseUrl}/cuentas-por-cobrar`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Cobrar', exact: true }).first().click();
  const payDlg = page.getByRole('dialog');
  await payDlg.waitFor();
  await payDlg.getByRole('button', { name: 'Saldar todo' }).click();
  await payDlg.getByRole('button', { name: /^Cobrar / }).click();
  await payDlg.waitFor({ state: 'hidden' });

  // Verificar que la alerta persiste (no desaparece sola después de esperar 4.8s)
  const toastBtn = page.getByRole('button', { name: 'Imprimir recibo' });
  await toastBtn.waitFor({ state: 'visible' });
  await page.waitForTimeout(4800);
  assert.equal(await toastBtn.isVisible(), true, 'La alerta de cobro debe permanecer fija hasta imprimir el recibo');
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '07-cxc-alerta-persistente.png') });

  // Abrir recibo desde la alerta, cerrar SIN imprimir -> alerta sigue visible
  await toastBtn.click();
  const receiptDlg = page.getByRole('dialog');
  await receiptDlg.getByText('Recibo de cobro').waitFor();
  const receiptText = await receiptDlg.innerText();
  assert.ok(receiptText.includes('$'), `Recibo de cobro debe mostrar $: ${receiptText}`);
  assert.ok(!receiptText.includes('RD$'), `Recibo de cobro no debe mostrar RD$: ${receiptText}`);
  await receiptDlg.getByRole('button', { name: 'Cerrar' }).click();
  await receiptDlg.waitFor({ state: 'hidden' });
  assert.equal(await toastBtn.isVisible(), true, 'Si se cierra sin imprimir, la alerta debe seguir visible');

  // Abrir de nuevo y pulsar Imprimir -> la alerta se cierra, el cuadro de recibo se cierra y pasa a Nueva venta
  await toastBtn.click();
  await receiptDlg.getByText('Recibo de cobro').waitFor();
  await receiptDlg.getByRole('button', { name: 'Imprimir', exact: true }).click();
  await toastBtn.waitFor({ state: 'hidden', timeout: 5000 });
  await receiptDlg.waitFor({ state: 'hidden', timeout: 5000 });
  assert.ok((await page.evaluate(() => window.__printCalled)) >= 1, 'Debe haber invocado impresión');
  await page.waitForURL((u) => u.pathname === '/ventas', { timeout: 5000 });

  // Volver a Cuentas x cobrar y probar botón "Recibos recientes" (la factura ya está saldada y oculta en tabla principal)
  await page.goto(`${baseUrl}/cuentas-por-cobrar`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Recibos recientes' }).click();
  const recentDlg = page.getByRole('dialog');
  await recentDlg.getByText('Recibos recientes').waitFor();
  await recentDlg.getByText('Taller Carlos Moto').waitFor();
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '08-cxc-recibos-recientes.png'), animations: 'disabled' });
  await recentDlg.getByRole('button', { name: /Reimprimir/i }).first().click();
  await page.getByRole('dialog').getByText('Recibo de cobro').waitFor();
  await page.keyboard.press('Escape');

  // 5) Búsqueda global Ctrl+K también muestra Mín.
  await page.keyboard.press('Control+k');
  const globalSearch = page.getByLabel('Buscar en el sistema');
  await globalSearch.fill('ABRO');
  const globalList = page.locator('[role="listbox"][aria-label="Resultados de búsqueda"]');
  await globalList.waitFor();
  const globalText = await globalList.innerText();
  assert.ok(/Mín\.\s*\d+/.test(globalText), `Búsqueda global debe mostrar Mín.: ${globalText}`);
  assert.ok(!globalText.includes('RD$'), `Búsqueda global no debe mostrar RD$: ${globalText}`);

  // 6) Verificar tema oscuro y móvil (390×844) sin desbordamiento
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Cambiar tema', exact: true }).click();
  await page.goto(`${baseUrl}/compras`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: /Catálogo/i }).click();
  await page.getByRole('dialog').getByText('Catálogo · Compras').waitFor();
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '09-compras-catalogo-f2-dark.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${baseUrl}/cuentas-por-cobrar`, { waitUntil: 'networkidle' });
  const mobileOverflow = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth);
  assert.ok(mobileOverflow <= 0, `Sin desbordamiento móvil en CxC: ${mobileOverflow}px`);
  if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, '10-cxc-mobile-dark.png'), animations: 'disabled' });

  assert.deepEqual(pageErrors, [], `Errores de página inesperados: ${pageErrors.join('; ')}`);
});
