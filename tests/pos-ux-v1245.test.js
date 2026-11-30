import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { countMatchingProducts, searchTopProducts } from '../frontend/src/data/product-search.js';
import { buildOperational } from '../scripts/build-operational.mjs';
import { migrateDatabase } from '../src/db/migrations.js';
import { createApp } from '../src/server.js';
import { temporaryPostgres } from './postgres.js';

test('searchTopProducts y countMatchingProducts ordenan por existencia, precio y nombre sobre todas las coincidencias y filtran Solo disp.', () => {
  const sample = [
    { id: 1, code: 'GM-01', reference: 'CYT-1', name: 'GOMA 26X2.00 CHAOYANG', stock: 4, minStock: 1, prices: { p1: 400, p2: 350, p3: 320 } },
    { id: 2, code: 'GM-02', reference: 'CYT-2', name: 'GOMA 26X1.95 AGOTADA', stock: 0, minStock: 1, prices: { p1: 300, p2: 260, p3: 240 } },
    { id: 3, code: 'GM-03', reference: 'CYT-3', name: 'GOMA 26X1.95 CHENG SHIN', stock: 15, minStock: 1, prices: { p1: 800, p2: 700, p3: 650 } },
    { id: 4, code: 'GM-04', reference: 'CYT-4', name: 'GOMA 26X2.125 REFORZADA', stock: 1, minStock: 1, prices: { p1: 1200, p2: 1050, p3: 980 } },
    { id: 5, code: 'GM-05', reference: 'CYT-5', name: 'GOMA 26X1.75 ECONÓMICA', stock: 9, minStock: 1, prices: { p1: 350, p2: 310, p3: 290 } },
  ];

  assert.equal(countMatchingProducts(sample, 'GOMA 26'), 5);
  assert.equal(countMatchingProducts(sample, 'GOMA 26', 'all', { onlyInStock: true }), 4);

  // Existencia descendente (sobre todas las coincidencias, respetando limit)
  const byStockDesc = searchTopProducts(sample, 'GOMA 26', 3, { sortBy: 'stock', sortDir: 'desc' });
  assert.deepEqual(byStockDesc.map((p) => p.code), ['GM-03', 'GM-05', 'GM-01']);

  // Existencia ascendente con Solo disp. excluye el 0
  const byStockAscInStock = searchTopProducts(sample, 'GOMA 26', 5, {
    sortBy: 'stock',
    sortDir: 'asc',
    onlyInStock: true,
  });
  assert.deepEqual(byStockAscInStock.map((p) => p.code), ['GM-04', 'GM-01', 'GM-05', 'GM-03']);

  // Precio P1 ascendente (incluye agotado si onlyInStock=false, lo excluye si true)
  const byPriceAsc = searchTopProducts(sample, 'GOMA 26', 5, { sortBy: 'p1', sortDir: 'asc' });
  assert.deepEqual(byPriceAsc.map((p) => p.code), ['GM-02', 'GM-05', 'GM-01', 'GM-03', 'GM-04']);

  const byPriceAscAvail = searchTopProducts(sample, 'GOMA 26', 5, {
    sortBy: 'p1',
    sortDir: 'asc',
    onlyInStock: true,
  });
  assert.deepEqual(byPriceAscAvail.map((p) => p.code), ['GM-05', 'GM-01', 'GM-03', 'GM-04']);

  // Precio P2 descendente
  const byP2Desc = searchTopProducts(sample, 'GOMA 26', 2, { sortBy: 'p2', sortDir: 'desc' });
  assert.deepEqual(byP2Desc.map((p) => p.code), ['GM-04', 'GM-03']);

  // Nombre A-Z natural
  const byNameAsc = searchTopProducts(sample, 'GOMA 26', 5, { sortBy: 'name', sortDir: 'asc' });
  assert.equal(byNameAsc[0].code, 'GM-05');
});

test('E2E POS: devuelta en factura + aviso post-venta, ordenar desplegable de Ventas y flechas globales en Catálogo F2', { timeout: 120_000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'felix-pos-ux-v1245-'));
  const database = await temporaryPostgres();
  let server, pool, browser;
  t.after(async () => {
    await browser?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool?.end();
    await database.stop();
    await rm(directory, { recursive: true, force: true });
  });

  const admin = new pg.Pool({ connectionString: database.connectionString });
  try { await migrateDatabase(admin); } finally { await admin.end(); }
  await buildOperational(directory);

  pool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  server = await createApp(pool, { assetsDirectory: pathToFileURL(directory + path.sep) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const { databaseId } = await (await fetch(origin + '/api/state')).json();
  const post = async (resource, data) => {
    const res = await fetch(origin + '/api/' + resource, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ databaseId, ...data }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()).result.id;
  };

  await post('caja/abrir', { monto: 5000 });
  const fixtures = [
    { codigo: '005501', referencia: 'CYT-0055', nombre: 'GOMA 26X2.00-H568 BICI CHAOYANG', stock: 4, p1: 400, p2: 350 },
    { codigo: '005401', referencia: 'CYT-0054', nombre: 'GOMA 26X1.95-H554 BICI CHAOYANG', stock: 3, p1: 450, p2: 380 },
    { codigo: '101558', referencia: 'NP0-8510', nombre: 'GOMA 26X2.125 REFORZADA CHENG SHIN', stock: 15, p1: 2300, p2: 2000 },
    { codigo: '005999', referencia: 'CYT-0099', nombre: 'GOMA 26X1.75 ECONOMICA AGOTADA', stock: 0, p1: 250, p2: 210 },
    { codigo: '693388', referencia: '300670 ARIAS', nombre: 'GOMA 26X1.95 C1391 CST BICI', stock: 2, p1: 800, p2: 700 },
    { codigo: '006100', referencia: 'CYT-0100', nombre: 'GOMA 26X2.35 MTB TACO ALTO', stock: 8, p1: 1150, p2: 980 },
  ];
  for (const item of fixtures) {
    await post('productos', {
      codigo: item.codigo,
      referencia: item.referencia,
      nombre: item.nombre,
      marca: 'CHAOYANG',
      categoria: 'Gomas',
      stock: item.stock,
      stockMinimo: 2,
      costo: Math.round(item.p1 * 0.6),
      precio1: item.p1,
      precio2: item.p2,
      precio3: item.p2,
      itbis: false,
    });
  }

  const evidence = path.resolve('dist/verification/pos-ux-v1245');
  await mkdir(evidence, { recursive: true });

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'es-DO' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  await page.goto(origin + '/ventas');
  await page.getByRole('heading', { name: 'Agregar productos', exact: true }).waitFor();

  // 1. Desplegable de búsqueda en Ventas: ordenar por Existencia, Precio, Nombre y filtrar Solo disp.
  const searchInput = page.getByLabel('Código o nombre del producto');
  await searchInput.fill('GOMA 26');
  const sortToolbar = page.getByRole('toolbar', { name: 'Ordenar resultados de búsqueda' });
  await sortToolbar.waitFor({ state: 'visible' });

  // Ordenar por Existencia (1er clic: mayor -> menor)
  await sortToolbar.getByRole('button', { name: 'Existencia' }).click();
  let firstCode = await page.locator('.sale-search-catalog-list li').first().locator('span').first().innerText();
  assert.equal(firstCode.trim(), '101558', 'Existencia ↓ debe poner stock 15 primero');
  // El foco sigue en el buscador para poder seguir usando teclado
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('data-sale-search')), 'true');

  // Captura en modo oscuro (como la foto del dueño) y claro en 1366x768
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(evidence, 'search-sort-1366-dark.png') });
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(evidence, 'search-sort-1366-light.png') });

  // Ordenar por Precio (1er clic: menor -> mayor, incluye agotado de 250)
  await sortToolbar.getByRole('button', { name: 'Precio' }).click();
  firstCode = await page.locator('.sale-search-catalog-list li').first().locator('span').first().innerText();
  assert.equal(firstCode.trim(), '005999', 'Precio ↑ sin filtro debe mostrar RD$ 250 primero');

  // Activar Solo disp.: excluye el agotado y sube RD$ 400 (005501)
  await sortToolbar.getByRole('button', { name: 'Solo disp.' }).click();
  firstCode = await page.locator('.sale-search-catalog-list li').first().locator('span').first().innerText();
  assert.equal(firstCode.trim(), '005501', 'Con Solo disp. y Precio ↑ debe mostrar RD$ 400 primero');
  assert.equal(await page.locator('.sale-search-catalog-list li').count(), 5, 'Solo disp. oculta el artículo en 0');

  // 2. Catálogo completo (F2): hereda orden/filtro y permite mover con ↑ / ↓ desde CUALQUIER foco
  await page.getByRole('button', { name: 'Abrir catálogo completo (F2)' }).click();
  const catalogDialog = page.getByRole('dialog');
  await catalogDialog.getByRole('heading', { name: 'Catálogo de artículos' }).waitFor();
  assert.equal(await catalogDialog.locator('[role="option"]').count(), 5, 'F2 hereda Solo disp. (5 artículos)');

  // Hacer clic en una fila (saca el foco de la caja de búsqueda) y mover con ↓ / ↓ / ↑
  const rows = catalogDialog.locator('[role="option"]');
  await rows.nth(1).click();
  assert.equal(await rows.nth(1).getAttribute('aria-selected'), 'true');
  await page.keyboard.press('ArrowDown');
  assert.equal(await rows.nth(2).getAttribute('aria-selected'), 'true', 'ArrowDown debe bajar a fila 2 tras clic en fila');
  await page.keyboard.press('ArrowDown');
  assert.equal(await rows.nth(3).getAttribute('aria-selected'), 'true', 'ArrowDown debe bajar a fila 3');
  await page.keyboard.press('ArrowUp');
  assert.equal(await rows.nth(2).getAttribute('aria-selected'), 'true', 'ArrowUp debe subir a fila 2');

  // Hacer clic en encabezado de columna "Exist." (roba foco al botón de encabezado) y probar ↑ / ↓ + Enter
  await catalogDialog.getByRole('button', { name: 'Exist.' }).click();
  assert.equal(await rows.nth(0).getAttribute('aria-selected'), 'true');
  await page.keyboard.press('ArrowDown');
  assert.equal(await rows.nth(1).getAttribute('aria-selected'), 'true', 'ArrowDown debe funcionar tras clic en encabezado de columna');
  await page.screenshot({ path: path.join(evidence, 'catalog-arrows-1366-light.png') });

  // Enter agrega el artículo resaltado y cierra Catálogo completo
  const selectedRowText = await rows.nth(1).innerText();
  await page.keyboard.press('Enter');
  await catalogDialog.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.sale-cart tbody tr').count(), 1, 'Enter en fila resaltada debe agregar al carrito');
  assert.ok(selectedRowText.includes('GOMA 26'));

  // 3. Cobro en efectivo: factura muestra Recibido y Devuelta + aviso persistente al cerrar factura
  const totalText = await page.locator('.sale-summary-total-amount').innerText();
  const totalNum = Number(totalText.replace(/[^0-9.]/g, ''));
  const paid = totalNum + 325;
  await page.getByLabel('Monto recibido', { exact: true }).fill(String(paid));
  await page.getByRole('button', { name: /Registrar venta/i }).click();

  const receiptDialog = page.getByRole('dialog');
  await receiptDialog.getByRole('heading', { name: 'Venta registrada' }).waitFor();

  // Franja destacada arriba del recibo + líneas dentro del ticket impreso
  const topChangeBanner = receiptDialog.getByTestId('receipt-cash-change');
  await topChangeBanner.waitFor({ state: 'visible' });
  assert.match(await topChangeBanner.innerText(), /Devuelta al cliente/i);
  assert.match(await topChangeBanner.innerText(), /325\.00/);

  const ticketDoc = receiptDialog.locator('.pos-receipt-document');
  const ticketText = await ticketDoc.innerText();
  assert.match(ticketText, /Recibido/i, 'El ticket impreso debe mostrar Recibido');
  assert.match(ticketText, /Devuelta/i, 'El ticket impreso debe mostrar Devuelta');
  assert.match(ticketText, /325\.00/, 'El ticket impreso debe mostrar el monto exacto de devuelta');

  await page.screenshot({ path: path.join(evidence, 'receipt-change-1366-light.png') });
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(evidence, 'receipt-change-1366-dark.png') });
  await page.evaluate(() => document.documentElement.classList.remove('dark'));

  // Al cerrar la factura, queda el recordatorio de última devuelta en el panel de Ventas
  await receiptDialog.getByRole('button', { name: /Nueva venta/i }).click();
  await receiptDialog.waitFor({ state: 'hidden' });

  const lastChangeBanner = page.getByTestId('sale-last-change-banner');
  await lastChangeBanner.waitFor({ state: 'visible' });
  assert.match(await lastChangeBanner.innerText(), /Devuelta\s*·\s*F-000001/i);
  assert.match(await lastChangeBanner.innerText(), /325/);
  await page.screenshot({ path: path.join(evidence, 'post-sale-last-change-1366-light.png') });

  // Al agregar un nuevo producto, el recordatorio de última devuelta desaparece solo
  await searchInput.fill('005501');
  await searchInput.press('Enter');
  await page.locator('.sale-cart tbody tr').waitFor();
  assert.equal(await page.getByTestId('sale-last-change-banner').count(), 0);

  // Verificación móvil 390x844 sin desbordamiento horizontal con barra de ordenamiento visible
  await page.setViewportSize({ width: 390, height: 844 });
  await searchInput.fill('GOMA 26');
  await sortToolbar.waitFor({ state: 'visible' });
  await page.waitForTimeout(150);
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(mobileOverflow, false, 'Sin scroll horizontal en 390px con barra de ordenamiento');
  await page.screenshot({ path: path.join(evidence, 'search-sort-390-light.png') });

  assert.deepEqual(errors, []);
});
