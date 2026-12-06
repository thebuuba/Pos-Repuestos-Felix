import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import pg from 'pg';
import { filterAndSortCatalog, searchTopProducts } from '../frontend/src/data/product-search.js';
import { normalizeThermalTicketSettings } from '../frontend/src/lib/thermal-ticket-settings.js';
import { buildOperational } from '../scripts/build-operational.mjs';
import { migrateDatabase } from '../src/db/migrations.js';
import { createApp } from '../src/server.js';
import { temporaryPostgres } from './postgres.js';

test('product-search: el código exacto siempre queda de primero incluso ordenando por existencia, precio o nombre', () => {
  const catalog = [
    { id: 1, code: '90001', reference: 'KIT 33204', name: 'A-KIT COMPLETO 33204', stock: 50, prices: { p1: 500, p2: 400 }, cost: 200 },
    { id: 2, code: '33204-B', reference: '', name: 'A-TRANSMISION 33204-B', stock: 30, prices: { p1: 300, p2: 250 }, cost: 100 },
    { id: 3, code: '33204', reference: 'Z3000', name: 'Z-TRANSMISION EXACTA', stock: 1, prices: { p1: 110, p2: 90 }, cost: 50 },
  ];

  // Ordenando por existencia (mayor a menor): el código exacto '33204' con stock 1 DEBE ir primero
  const byStock = searchTopProducts(catalog, '33204', 6, { sortBy: 'stock', sortDir: 'desc' });
  assert.equal(byStock[0].code, '33204');

  // Ordenando por precio (mayor a menor): el código exacto '33204' con precio 110 DEBE ir primero
  const byPrice = searchTopProducts(catalog, '33204', 6, { sortBy: 'p1', sortDir: 'desc' });
  assert.equal(byPrice[0].code, '33204');

  // En Catálogo completo F2 ordenando por nombre (A-Z): 'Z-TRANSMISION EXACTA' (código exacto) DEBE ir primero
  const catByName = filterAndSortCatalog(catalog, { query: '33204', sortBy: 'name', sortDir: 'asc' });
  assert.equal(catByName[0].code, '33204');

  // Normalizador de configuración térmica respeta límites seguros
  const norm = normalizeThermalTicketSettings({ width80Mm: 999, width58Mm: 10, padLeftMm: -3, padRightMm: 25, fontSizePx: 20 });
  assert.deepEqual(norm, { width80Mm: 78, width58Mm: 38, padLeftMm: 0, padRightMm: 8, fontSizePx: 14 });
});

test('E2E v1.2.50: Cliente→Crédito automático, Ventas en espera compacta/arriba, código exacto #1, hover descripción y ajuste térmico', { timeout: 120_000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'felix-ux-v1250-'));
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

  await post('caja/abrir', { monto: 0 });
  const pOther = await post('productos', {
    codigo: '9933204', referencia: 'ALT-33204',
    nombre: 'KIT REPUESTO LARGO CON DESCRIPCION MUY EXTENSA PARA PROBAR HOVER COMPLETO 33204',
    stock: 40, costo: 100, precio1: 300, precio2: 240, precio3: 240,
  });
  const pExact = await post('productos', {
    codigo: '33204', referencia: 'Z3000 290526',
    nombre: 'ROBERI TRANSMISION CG150/200 NK15/12 Z3000 ORIGINAL REFORZADA COMPLETA',
    stock: 2, costo: 56.25, precio1: 110, precio2: 85, precio3: 85,
  });
  await post('clientes', { nombre: 'Taller El Maestro SRL', tel: '809-555-7777', limiteCredito: 20000 });
  // Crear 5 ventas en espera para verificar filas flacas y cuadro arriba
  for (let i = 1; i <= 5; i++) {
    await post('espera', {
      etiqueta: `Cliente Espera ${i}`,
      items: [{ productoId: pExact, cantidad: 1, nivelPrecio: 'p1' }],
    });
  }

  const shotsDir = path.join(process.cwd(), 'dist', 'verification', 'ux-v1250');
  await mkdir(shotsDir, { recursive: true });

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, locale: 'es-DO' });
  page.setDefaultTimeout(10000);
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  await page.goto(origin + '/ventas');
  const search = page.locator('[data-sale-search]');
  await search.waitFor();

  // 1. Código exacto siempre primero incluso ordenando por Existencia + vista completa al pasar el mouse
  await search.fill('33204');
  const firstOption = page.locator('.sale-search-result').first();
  await firstOption.waitFor();
  await page.getByRole('button', { name: /Existencia/ }).click();
  assert.match(await page.locator('.sale-search-result').first().innerText(), /33204\b/);
  await page.locator('.sale-search-result').first().hover();
  const hoverDesc = page.locator('[data-hover-full-desc="true"]');
  await hoverDesc.waitFor();
  assert.match(await hoverDesc.innerText(), /ROBERI TRANSMISION CG150\/200 NK15\/12 Z3000 ORIGINAL REFORZADA COMPLETA/);

  // Agregar al carrito y verificar tooltip al pasar el mouse en la tabla de Ventas
  await page.locator('.sale-search-result').first().click();
  const cartCell = page.locator('.sale-cart-product .pos-hover-desc-anchor').first();
  await cartCell.waitFor();
  await cartCell.hover();
  await page.locator('[data-cart-hover-desc="true"]').first().waitFor();

  // 2. Abrir Catálogo F2 y verificar vista completa bajo el mouse
  await page.keyboard.press('F2');
  const catDlg = page.getByRole('dialog');
  await catDlg.waitFor();
  await catDlg.locator('[data-catalog-hover-desc="true"]').waitFor();
  await page.keyboard.press('Escape');
  await catDlg.waitFor({ state: 'hidden' });

  // 3. Seleccionar cliente con nombre -> condición cambia automáticamente a Crédito y enfoca Registrar venta
  await page.getByRole('combobox', { name: 'Cliente' }).click();
  await page.getByRole('option', { name: /Taller El Maestro SRL/ }).click();
  await page.getByText(/La factura se registrará en.*Cuentas x cobrar/i).waitFor();
  const focusedCheckout = await page.evaluate(() => document.activeElement?.classList.contains('sale-checkout-btn'));
  assert.equal(focusedCheckout, true, 'Al elegir cliente con artículos en carrito debe enfocar Registrar venta');

  // Volver a Cliente Contado -> regresa a Contado
  await page.getByRole('combobox', { name: 'Cliente' }).click();
  await page.getByRole('option', { name: /Cliente Contado/ }).click();
  await page.getByLabel('Monto recibido', { exact: true }).waitFor();

  // 4. Ventas en espera: sin texto explicativo largo, buscador con lupa, cuadro más arriba y filas delgadas (5 filas visibles cómodamente)
  await page.getByRole('button', { name: /En espera/ }).click();
  const heldDlg = page.locator('.held-sales-dialog');
  await heldDlg.waitFor();
  assert.equal(
    await heldDlg.getByText(/Compartidas en todos los equipos/).count(),
    0,
    'No debe mostrarse el texto explicativo retirado en Ventas en espera',
  );
  const heldSearch = heldDlg.getByRole('textbox', { name: 'Buscar venta en espera' });
  await heldSearch.waitFor();
  const heldMetrics = await page.evaluate(() => {
    const dlg = document.querySelector('.held-sales-dialog').getBoundingClientRect();
    const rows = [...document.querySelectorAll('.held-sale-row')];
    const maxRowH = Math.max(...rows.map((r) => r.getBoundingClientRect().height));
    return { top: Math.round(dlg.top), rowCount: rows.length, maxRowH: Math.round(maxRowH) };
  });
  assert.ok(heldMetrics.top <= 80, `Diálogo En espera debe quedar arriba (top=${heldMetrics.top}px)`);
  assert.equal(heldMetrics.rowCount, 5);
  assert.ok(heldMetrics.maxRowH <= 56, `Filas En espera deben ser flacas (h=${heldMetrics.maxRowH}px)`);
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(shotsDir, 'en-espera-compact-1280x720.png'), animations: 'disabled' });
  await heldSearch.fill('Espera 3');
  assert.equal(await heldDlg.locator('.held-sale-row').count(), 1);
  await heldDlg.getByText('1 de 5 ventas').waitFor();
  await heldSearch.fill('NO-EXISTE');
  await heldDlg.getByText(/Sin coincidencias/).waitFor();
  await heldDlg.getByRole('button', { name: 'Limpiar búsqueda de ventas en espera' }).click();
  assert.equal(await heldDlg.locator('.held-sale-row').count(), 5);
  await page.keyboard.press('Escape');
  await heldDlg.waitFor({ state: 'hidden' });

  // 5. Configuración → Facturación → Ajuste del ticket térmico con regla y botón Imprimir prueba
  await page.goto(origin + '/configuracion?tab=facturacion');
  const widthInput = page.getByLabel('Ancho imprimible del ticket en milímetros');
  await widthInput.waitFor();
  await widthInput.fill('64');
  const cssVar = await page.evaluate(() => document.documentElement.style.getPropertyValue('--ticket-width-80').trim());
  assert.equal(cssVar, '64mm');
  await page.getByText('Papel 80 mm · Cabezal útil 72 mm · Impresión 64 mm').waitFor();
  await page.screenshot({ path: path.join(shotsDir, 'ticket-calibrator-1280x720.png') });

  await page.getByRole('button', { name: 'Imprimir prueba' }).click();
  await page.getByRole('heading', { name: 'Ticket de prueba' }).waitFor();
  await page.keyboard.press('Escape');

  // 6. Sincronización inteligente de carrito cuando el catálogo cambia en otro equipo:
  //    (a) Si solo cambia el stock/versión (otra PC vende), el carrito sincroniza solo sin bloquear.
  //    (b) Si cambia el precio, marca la fila exacta y "Actualizar carrito con el catálogo" lo resuelve en 1 clic sin perder la cantidad.
  await page.goto(origin + '/ventas');
  const s2 = page.locator('[data-sale-search]');
  await s2.waitFor();
  await s2.fill('33204');
  await s2.press('Enter');
  await page.locator('.sale-cart tbody tr').first().waitFor();

  // Simular cambio SOLO de stock desde otra PC (mismo precio RD$ 110, mismo ITBIS)
  const snapA = await (await fetch(origin + '/api/state')).json();
  const prodA = snapA.state.productos.find((p) => p.codigo === '33204');
  const putProd = async (p, patch) => {
    const res = await fetch(`${origin}/api/productos/${p.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({
        databaseId,
        version: p.version,
        codigo: p.codigo,
        nombre: p.nombre,
        stock: patch.stock ?? p.stock,
        costo: p.costo,
        precio1: patch.precio1 ?? p.precio1,
        precio2: p.precio2,
        precio3: p.precio3,
        gravado: p.gravado,
      }),
    });
    assert.equal(res.status, 200, await res.clone().text());
  };
  await putProd(prodA, { stock: 10 });
  await page.getByRole('button', { name: /Actualizar datos/i }).click();
  await page.waitForTimeout(350);
  // No debe aparecer bloqueo ni botón "Actualizar carrito con el catálogo"
  assert.equal(await page.locator('[data-stale-line]').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Actualizar carrito con el catálogo' }).count(), 0);

  // Ahora simular cambio de PRECIO desde otra PC (110 -> 135)
  const snapB = await (await fetch(origin + '/api/state')).json();
  const prodB = snapB.state.productos.find((p) => p.codigo === '33204');
  await putProd(prodB, { precio1: 135 });
  await page.getByRole('button', { name: /Actualizar datos/i }).click();
  await page.locator('[data-stale-line]').first().waitFor();
  assert.match(await page.locator('[data-stale-line]').first().innerText(), /Precio cambió.*110\.00.*135\.00/);
  await page.getByRole('button', { name: 'Actualizar carrito con el catálogo' }).click();
  await page.locator('[data-stale-line]').waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Exacto', exact: true }).click();
  await page.getByRole('button', { name: /Registrar venta/i }).click();
  await page.getByRole('heading', { name: 'Venta registrada' }).waitFor();

  assert.deepEqual(pageErrors, [], `errores en página: ${pageErrors.join('; ')}`);
  void pOther;
});
