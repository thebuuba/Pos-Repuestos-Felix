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
import { openTestCash } from './fixtures/cash.js';
import { temporaryPostgres } from './postgres.js';

const EVIDENCE_DIR = process.env.V1277_EVIDENCE_DIR || '';
const codeFor = index => `ARA-${String(index).padStart(3, '0')}`;

async function assertNoOverflow(page, label) {
  const overflow = await page.evaluate(() => Math.max(
    document.documentElement.scrollWidth, document.body.scrollWidth,
  ) - window.innerWidth);
  assert.ok(overflow <= 0, `Desbordamiento horizontal en ${label}: ${overflow}px`);
}

async function setTheme(page, dark) {
  if (await page.evaluate(() => document.documentElement.classList.contains('dark')) !== dark) {
    await page.getByRole('button', { name: 'Cambiar tema', exact: true }).click();
  }
  await page.waitForFunction(expected => document.documentElement.classList.contains('dark') === expected, dark);
}

async function rowMetrics(rows) {
  return rows.evaluateAll(elements => elements.map(element => {
    const rect = element.getBoundingClientRect();
    let top = 0, bottom = window.innerHeight, left = 0, right = window.innerWidth;
    // Una fila bajo el pliegue o recortada por el contenedor no cuenta como visible.
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      const box = parent.getBoundingClientRect();
      if (/(auto|scroll|hidden|clip)/.test(style.overflowY)) {
        top = Math.max(top, box.top + parent.clientTop);
        bottom = Math.min(bottom, box.top + parent.clientTop + parent.clientHeight);
      }
      if (/(auto|scroll|hidden|clip)/.test(style.overflowX)) {
        left = Math.max(left, box.left + parent.clientLeft);
        right = Math.min(right, box.left + parent.clientLeft + parent.clientWidth);
      }
    }
    return {
      height: rect.height,
      top: rect.top,
      bottom: rect.bottom,
      clipBottom: bottom,
      visible: rect.height > 0 && rect.width > 0 && rect.top >= top - 1 && rect.bottom <= bottom + 1
        && rect.left >= left - 1 && rect.right <= right + 1,
    };
  }));
}

async function addSaleProducts(page, count) {
  const search = page.locator('[data-sale-search]');
  for (let index = 1; index <= count; index++) {
    await search.fill(codeFor(index));
    await page.locator('.sale-search-result').filter({ hasText: codeFor(index) }).waitFor();
    await search.press('Enter');
    await page.waitForFunction(expected => document.querySelectorAll('.sale-cart tbody tr').length === expected, index);
  }
  await search.press('Escape');
}

test('E2E v1.2.77: facturas arriba, búsqueda completa, Enter de compras y filas compactas sin desbordamiento', { timeout: 180_000 }, async (t) => {
  const assetsDir = await mkdtemp(path.join(tmpdir(), 'felix-ux-density-v1277-'));
  let db, admin, pool, server, browser;
  t.after(async () => {
    try {
      await browser?.close();
    } finally {
      try {
        if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      } finally {
        try {
          await Promise.all([pool?.end(), admin?.end()]);
        } finally {
          try {
            await db?.stop();
          } finally {
            const absolute = path.resolve(assetsDir);
            assert.equal(path.dirname(absolute), path.resolve(tmpdir()));
            assert.ok(path.basename(absolute).startsWith('felix-ux-density-v1277-'));
            await rm(absolute, { recursive: true, force: true });
          }
        }
      }
    }
  });

  await buildOperational(assetsDir);
  db = await temporaryPostgres();
  admin = new pg.Pool({ connectionString: db.connectionString });
  await migrateDatabase(admin);
  pool = new pg.Pool({ connectionString: db.connectionString, options: '-c role=pos_app' });
  const initial = await readSnapshot(pool, 'Pruebas v1277');
  const actor = { id: randomUUID(), name: 'Pruebas v1277', role: 'dueno' };
  const write = (urlPath, payload) => writeOperation(pool, 'POST', urlPath,
    { databaseId: initial.databaseId, ...payload }, randomUUID(), 'Pruebas v1277', actor);
  const cajaId = await openTestCash(pool);
  const supplierName = 'Suplidor Arandelas v1277';
  await write('/api/suplidores', { nombre: supplierName, diasCredito: 30 });
  for (let index = 1; index <= 80; index++) {
    await write('/api/productos', {
      codigo: codeFor(index), nombre: `ARANDELA ${index}`,
      precio1: '50.00', precio2: '50.00', precio3: '50.00', costo: '30.00',
      stock: '20', stockMinimo: '1', gravado: false,
    });
  }
  const seeded = await readSnapshot(pool, 'Pruebas v1277');
  assert.equal(seeded.state.productos.filter(product => product.nombre.startsWith('ARANDELA ')).length, 80);
  assert.equal(seeded.state.suplidores.filter(supplier => supplier.nombre === supplierName).length, 1);
  // B02 se usa solo en la base desechable; no se configuran secuencias fiscales.
  const confirmation = await write('/api/ventas', {
    cajaId, clienteId: seeded.state.clientes[0].id, condicion: 'Contado',
    tipoComprobante: 'B02', metodoPago: 'efectivo',
    items: [{ productoId: seeded.state.productos.find(product => product.codigo === 'ARA-080').id,
      cantidad: '1', nivelPrecio: 'precio1' }],
  });
  assert.equal(confirmation.confirmation.path, '/api/ventas');
  const saved = await readSnapshot(pool, 'Pruebas v1277');
  assert.equal(saved.state.facturas.length, 1, 'Hay una venta confirmada en la base desechable');
  const businessDay = value => new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Santo_Domingo', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(value));
  assert.equal(saved.state.facturas[0].fechaISO, businessDay(Date.now()));
  assert.equal(saved.state.facturas[0].ncf, null);

  server = await createApp(pool, {
    assetsDirectory: pathToFileURL(assetsDir + path.sep), hosting: hostingConfig({}),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ channel: 'msedge', headless: true });
  if (EVIDENCE_DIR) await mkdir(EVIDENCE_DIR, { recursive: true });
  const shot = async (page, name) => {
    if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, name), fullPage: false, animations: 'disabled' });
  };
  const consoleErrors = [], pageErrors = [];
  const trackErrors = (page, label) => {
    page.on('console', message => {
      if (message.type() === 'error') consoleErrors.push(`${label}: ${message.text()}`);
    });
    page.on('pageerror', error => pageErrors.push(`${label}: ${error.message}`));
  };
  const desktop = await browser.newContext({
    viewport: { width: 1366, height: 768 }, colorScheme: 'light',
    locale: 'es-DO', timezoneId: 'America/Santo_Domingo', reducedMotion: 'reduce',
  });
  const page = await desktop.newPage();
  trackErrors(page, 'Escritorio');

  // #1: comparar posiciones del contenido renderizado con una factura real.
  await page.goto(`${origin}/reportes`);
  const invoices = page.getByRole('heading', { name: 'Facturas del período', exact: true });
  await invoices.waitFor();
  await setTheme(page, false);
  await page.getByText('Ventas totales', { exact: true }).waitFor();
  const facturasTop = await invoices.evaluate(element => element.getBoundingClientRect().top);
  const ventasTotalesTop = await page.getByText('Ventas totales', { exact: true }).evaluate(element => element.getBoundingClientRect().top);
  assert.ok(facturasTop < ventasTotalesTop, `Facturas (${facturasTop}) debe estar arriba de Ventas totales (${ventasTotalesTop})`);
  await shot(page, 'reportes-facturas-arriba-1366-light.png');

  // #3: todos los resultados se recorren con scroll, sin ampliar la búsqueda.
  await page.goto(`${origin}/ventas`);
  await page.locator('[data-sale-search]').waitFor();
  await setTheme(page, true);
  await page.locator('[data-sale-search]').fill('ARANDELA');
  const catalog = page.locator('.sale-search-catalog');
  await catalog.getByText(/80 productos/).waitFor();
  assert.equal(await catalog.getByRole('button', { name: /Ver todos|Mostrar todo/i }).count(), 0);
  const list = catalog.locator('.sale-search-catalog-list');
  assert.equal(await list.getAttribute('data-virtualized'), 'true');
  assert.ok(await list.locator('li[aria-posinset]').count() < 80, 'Solo se renderiza la ventana de resultados');
  await list.evaluate(element => { element.scrollTop = element.scrollHeight; });
  const lastProduct = list.getByText('ARANDELA 80', { exact: true });
  await lastProduct.waitFor();
  assert.equal(await lastProduct.isVisible(), true);
  const lastInView = await lastProduct.evaluate(element => {
    const rect = element.getBoundingClientRect();
    const parent = element.closest('ul').getBoundingClientRect();
    return rect.top >= parent.top && rect.bottom <= parent.bottom;
  });
  assert.ok(lastInView, 'ARANDELA 80 aparece dentro del área desplazable');
  await page.locator('[data-sale-search]').press('Escape');
  await addSaleProducts(page, 12);

  // #4: total, badge y título comparten la cabecera (total a la derecha).
  const headingWrap = page.locator('.sale-cart-heading');
  const heading = headingWrap.locator('.sale-cart-heading-details');
  const total = headingWrap.locator('[data-cart-header-total="true"]');
  await total.waitFor();
  assert.equal(await total.isVisible(), true);
  assert.match(await total.innerText(), /RD\$\s*600\.00/);
  const title = heading.getByText('Detalle de la factura', { exact: true });
  const badge = heading.getByText('12 artículos', { exact: true });
  assert.equal(await title.isVisible(), true);
  assert.equal(await badge.isVisible(), true);
  const headerOrder = await headingWrap.evaluate(wrap => {
    const titleEl = wrap.querySelector('.sale-cart-heading-details h2');
    const badgeEl = titleEl?.nextElementSibling;
    const totalEl = wrap.querySelector('[data-cart-header-total="true"]');
    const rect = totalEl?.getBoundingClientRect();
    const badgeRect = badgeEl?.getBoundingClientRect();
    const titleRect = titleEl?.getBoundingClientRect();
    return Boolean(
      badgeEl?.textContent.trim() === '12 artículos'
      && titleEl?.textContent.includes('Detalle de la factura')
      && rect && badgeRect && titleRect
      && rect.left >= badgeRect.right && badgeRect.left >= titleRect.right
      && Math.max(rect.top, badgeRect.top, titleRect.top) < Math.min(rect.bottom, badgeRect.bottom, titleRect.bottom),
    );
  });
  assert.ok(headerOrder, 'El total aparece a la derecha en la misma línea que el título y el badge');

  // #5: densidad y filas completas realmente visibles, incluidos recortes internos.
  await page.evaluate(() => window.scrollTo(0, 0));
  const saleRows = page.locator('.sale-cart tbody tr');
  assert.equal(await saleRows.count(), 12);
  const salesMetrics = await rowMetrics(saleRows);
  const averageHeight = salesMetrics.reduce((sum, row) => sum + row.height, 0) / salesMetrics.length;
  assert.ok(averageHeight > 0 && averageHeight <= 48, `Altura media de venta: ${averageHeight}px`);
  const visibleRowsCount = salesMetrics.filter(row => row.visible).length;
  assert.ok(visibleRowsCount >= 7, `Al menos 7 filas completas son visibles a 1366×768 (fueron ${visibleRowsCount}, avgH=${averageHeight.toFixed(1)}, firstTop=${salesMetrics[0]?.top?.toFixed(1)}, clipBottom=${salesMetrics[0]?.clipBottom?.toFixed(1)})`);
  await assertNoOverflow(page, '/ventas escritorio');
  assert.equal(await page.locator('.sale-cart').evaluate(element =>
    [...element.querySelectorAll('table, div')].some(child => child.scrollWidth > child.clientWidth &&
      /auto|scroll/.test(getComputedStyle(child).overflowX))), false, 'El carrito no requiere scroll horizontal');
  await shot(page, 'ventas-compacto-1366-dark.png');

  // #2: Enter en los cuatro campos y rebote inmediato sobre Código.
  await page.goto(`${origin}/compras`);
  const code = page.getByLabel('Código', { exact: true });
  await code.waitFor();
  await setTheme(page, false);
  await page.getByRole('combobox', { name: 'Suplidor', exact: true }).click();
  await page.getByRole('option', { name: supplierName, exact: true }).click();
  await code.fill('ARA-001');
  await page.evaluate(() => {
    window.v1277EnterEvents = [];
    document.addEventListener('keydown', event => {
      if (event.key === 'Enter') window.v1277EnterEvents.push({
        field: event.target.getAttribute('aria-label'), at: performance.now(), trusted: event.isTrusted,
      });
    }, { capture: true });
  });
  await code.press('Enter');
  await page.getByLabel('Cantidad', { exact: true }).press('Enter');
  await page.getByLabel('Precio de lista', { exact: true }).press('Enter');
  // Sin locators, esperas ni aserciones entre el Enter que agrega y su rebote.
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  const enters = await page.evaluate(() => window.v1277EnterEvents);
  assert.equal(enters.length, 5);
  assert.deepEqual(enters.map(event => event.field), ['Código', 'Cantidad', 'Precio de lista', 'Costo unitario', 'Código']);
  assert.ok(enters.every(event => event.trusted), 'Los Enter provienen del teclado del navegador');
  assert.ok(enters[4].at - enters[3].at < 250, `El rebote llegó en ${enters[4].at - enters[3].at}ms`);
  const purchaseRows = page.locator('.purchase-lines-table tbody tr[data-row-key]');
  await purchaseRows.first().waitFor();
  // Superar la ventana de supresión permite detectar también una recarga tardía.
  await page.waitForTimeout(400);
  assert.equal(await purchaseRows.count(), 1, 'El rebote no duplica la línea');
  assert.match(await purchaseRows.first().innerText(), /ARA-001/);
  assert.equal(await code.inputValue(), '', 'Código permanece vacío después del Enter extra');
  for (let index = 2; index <= 7; index++) {
    await code.fill(codeFor(index));
    await code.press('Enter');
    await page.getByRole('button', { name: 'Agregar', exact: true }).click();
    await page.waitForFunction(expected => document.querySelectorAll('.purchase-lines-table tbody tr[data-row-key]').length === expected, index);
    // La siguiente línea se ingresa fuera de la ventana antirrebote.
    await page.waitForTimeout(400);
  }
  assert.equal(await purchaseRows.count(), 7);
  for (const row of await rowMetrics(purchaseRows)) {
    assert.ok(row.height > 0 && row.height <= 58, `Altura de fila de compra: ${row.height}px`);
  }
  await shot(page, 'compras-compacto-1366-light.png');

  await page.goto(`${origin}/inventario`);
  const inventoryRows = page.locator('.inv-desktop-table tbody tr[data-product-row]');
  await inventoryRows.first().waitFor();
  await setTheme(page, false);
  const inventoryMetrics = await rowMetrics(inventoryRows);
  assert.ok(inventoryMetrics.length > 0, 'Hay filas de inventario para medir');
  for (const row of inventoryMetrics) {
    assert.ok(row.height > 0 && row.height <= 50, `Altura de fila de inventario: ${row.height}px`);
  }
  await shot(page, 'inventario-compacto-1366-light.png');

  const mobile = await browser.newContext({
    viewport: { width: 390, height: 844 }, colorScheme: 'dark', isMobile: true, hasTouch: true,
    locale: 'es-DO', timezoneId: 'America/Santo_Domingo', reducedMotion: 'reduce',
  });
  const phone = await mobile.newPage();
  trackErrors(phone, 'Móvil');
  await phone.goto(`${origin}/ventas`);
  await phone.locator('[data-sale-search]').waitFor();
  await setTheme(phone, true);
  await addSaleProducts(phone, 5);
  assert.equal(await phone.locator('.sale-cart tbody tr').count(), 5);
  await assertNoOverflow(phone, '/ventas móvil con 5 artículos');
  await shot(phone, 'ventas-390-dark.png');
  for (const route of ['/compras', '/reportes', '/inventario']) {
    await phone.goto(`${origin}${route}`);
    await phone.locator('main h1').waitFor();
    await setTheme(phone, true);
    await assertNoOverflow(phone, `${route} móvil oscuro`);
  }
  await desktop.close();
  await mobile.close();
  assert.deepEqual(consoleErrors, [], 'No hay errores de consola');
  assert.deepEqual(pageErrors, [], 'No hay errores de página');
});
