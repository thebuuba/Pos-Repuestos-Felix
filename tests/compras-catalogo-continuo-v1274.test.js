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
import { createApp } from '../src/server.js';
import { temporaryPostgres } from './postgres.js';

test('E2E v1.2.74: catálogo continuo sin paginación, selección firme, memoria de posición y desglose de piezas en facturas', { timeout: 120_000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'felix-v1274-'));
  const database = await temporaryPostgres();
  let server, pool, admin, browser;

  t.after(async () => {
    await browser?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool?.end();
    await admin?.end();
    await database.stop();
    await rm(directory, { recursive: true, force: true });
  });

  admin = new pg.Pool({ connectionString: database.connectionString });
  await migrateDatabase(admin);

  // Sembrar 220 artículos (75 GATO + 145 otros) y 1 suplidor
  await admin.query(`
    INSERT INTO productos (codigo, referencia, nombre, marca, categoria, ubicacion, stock, stock_minimo, costo, precio1, precio2, precio3)
    SELECT
      CASE WHEN id <= 75 THEN 'GAT-' || lpad(id::text, 3, '0') ELSE 'REP-' || lpad(id::text, 3, '0') END,
      CASE WHEN id <= 75 THEN 'GT-' || lpad(id::text, 3, '0') ELSE 'RP-' || lpad(id::text, 3, '0') END,
      CASE
        WHEN id <= 75 THEN 'GATO HIDRÁULICO PIEZA ' || lpad(id::text, 3, '0')
        WHEN id = 219 THEN 'Abanico de motor 12V'
        WHEN id = 220 THEN 'Mica trasera LED roja'
        ELSE 'Repuesto variado ' || lpad(id::text, 3, '0')
      END,
      'SHIMIZU',
      CASE WHEN id <= 75 THEN 'Gatos' ELSE 'Motor' END,
      'A' || ((id % 9) + 1),
      (id % 15),
      2,
      100 + id,
      200 + id,
      180 + id,
      160 + id
    FROM generate_series(1, 220) AS id;
    UPDATE pos_privado.sistema SET revision = revision + 1;
  `);

  await buildOperational(directory);
  pool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  server = await createApp(pool, { assetsDirectory: pathToFileURL(directory + path.sep) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const { databaseId } = await (await fetch(origin + '/api/state')).json();
  const post = async (resource, body) => {
    const res = await fetch(origin + '/api/' + resource, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ databaseId, ...body }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()).result;
  };

  const supplier = await post('suplidores', { nombre: 'AUTO PARTES DILLON', rnc: '130998877', tel: '809-555-3030', diasCredito: 30 });

  await post('compras', {
    suplidorId: supplier.id,
    numero: 'FAC-ABANICO-01',
    fecha: '2026-12-08',
    condicion: 'Credito',
    vencimiento: '2027-01-07',
    items: [
      { codigo: 'REP-219', referencia: 'AB-12V', nombre: 'Abanico de motor 12V', cantidad: '10', costo: '319', precio1: '550', precio2: '480', precio3: '450' },
      { codigo: 'REP-220', referencia: 'MC-LED', nombre: 'Mica trasera LED roja', cantidad: '5', costo: '320', precio1: '520', precio2: '460', precio3: '430' },
    ],
  });

  await post('compras', {
    suplidorId: supplier.id,
    numero: 'FAC-GATO-02',
    fecha: '2026-12-09',
    condicion: 'Contado',
    items: [
      { codigo: 'GAT-001', referencia: 'GT-001', nombre: 'GATO HIDRÁULICO PIEZA 001', cantidad: '4', costo: '101', precio1: '201', precio2: '181', precio3: '161' },
    ],
  });

  const evidenceDir = process.env.V1274_EVIDENCE_DIR;
  if (evidenceDir) await mkdir(evidenceDir, { recursive: true });

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'es-DO', timezoneId: 'America/Santo_Domingo', reducedMotion: 'reduce' });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  // 1. COMPRAS -> CATÁLOGO CONTINUO (F2): todos los 220 artículos, filtro GATO (75 juntos), clic firme (sin hover), memoria al salir/volver
  await page.goto(origin + '/compras');
  await page.getByRole('heading', { name: 'Subir factura de compra' }).waitFor();

  // Escribir "GATO" en buscador de Compras: debe mostrar el botón "Ver los 75 artículos en el catálogo completo" arriba del desplegable
  const codeInput = page.getByPlaceholder('Código, referencia o nombre…');
  await codeInput.fill('GATO');
  await page.getByRole('button', { name: /Ver los 75 artículos en el catálogo completo/ }).waitFor();

  await page.keyboard.press('F2');
  const dialog = page.getByRole('dialog');
  await dialog.getByText('Catálogo · Compras').waitFor();
  await dialog.getByText('75 de 220').waitFor();

  const catScroller = dialog.locator('.catalog-browser-scroll');
  await catScroller.waitFor();
  await catScroller.evaluate((el) => { el.scrollTop = 950; });
  await dialog.getByRole('option', { name: /GAT-030/ }).waitFor();
  const gato30 = dialog.getByRole('option', { name: /GAT-030/ });
  await gato30.click();
  assert.equal(await gato30.getAttribute('aria-selected'), 'true');
  await dialog.getByText(/Fila 30 de 75/).waitFor();

  // Mover el mouse sobre otra fila NO debe cambiar la selección
  const gato32 = dialog.getByRole('option', { name: /GAT-032/ });
  await gato32.hover();
  assert.equal(await gato30.getAttribute('aria-selected'), 'true', 'Hover no debe robar la fila seleccionada');
  assert.equal(await gato32.getAttribute('aria-selected'), 'false');

  const savedCatalogScroll = await catScroller.evaluate((el) => el.scrollTop);
  assert.ok(savedCatalogScroll > 300, `Se esperaba scroll > 300, fue ${savedCatalogScroll}`);

  if (evidenceDir) {
    await page.screenshot({ path: path.join(evidenceDir, 'compras-catalogo-1440-light.png'), animations: 'disabled' });
  }

  // Cerrar diálogo, salir a Ventas, regresar a Compras y reabrir F2 -> debe restaurar "GATO", GAT-030 y scroll
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.getByRole('link', { name: 'Punto de venta' }).click();
  await page.getByRole('heading', { name: 'Agregar productos' }).waitFor();
  await page.getByRole('link', { name: 'Compras' }).click();
  await page.getByRole('heading', { name: 'Subir factura de compra' }).waitFor();
  await page.keyboard.press('F2');
  await dialog.getByText('75 de 220').waitFor();
  await dialog.getByText(/Fila 30 de 75/).waitFor();
  await page.waitForFunction(() => {
    const el = document.querySelector('.catalog-browser-scroll');
    return el && el.scrollTop > 300;
  });
  const restoredOption = dialog.getByRole('option', { name: /GAT-030/ });
  assert.equal(await restoredOption.getAttribute('aria-selected'), 'true', 'Debe recordar la fila GAT-030');

  // Botón Limpiar vuelve a mostrar los 220 artículos completos sin paginación
  await dialog.getByRole('button', { name: 'Limpiar filtros del catálogo' }).click();
  await dialog.getByText('220 artículos').waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });

  // 2. DESGLOSE DE PIEZAS VISIBLE EN COMPRAS REGISTRADAS (y filtro por pieza)
  const historyCard = page.getByRole('heading', { name: 'Compras registradas' }).locator('xpath=ancestor::section');
  await historyCard.getByText(/10× Abanico de motor 12V, 5× Mica trasera LED roja/).waitFor();
  const historySearch = historyCard.getByLabel('Buscar compras registradas');
  await historySearch.fill('abanico');
  await historyCard.getByText('1 de 2 compras coinciden').waitFor();
  if (evidenceDir) {
    await historyCard.scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(evidenceDir, 'compras-historial-piezas-1440-light.png'), animations: 'disabled' });
  }
  await historyCard.getByRole('button', { name: /Ver piezas de/ }).first().click();
  const invDialog = page.getByRole('dialog');
  await invDialog.getByText('Factura de compra FAC-ABANICO-01').waitFor();
  await invDialog.getByText('Abanico de motor 12V').waitFor();
  await invDialog.getByText(/AB-12V/).waitFor();
  await invDialog.getByText('Mica trasera LED roja').waitFor();
  if (evidenceDir) {
    await page.screenshot({ path: path.join(evidenceDir, 'compras-detalle-factura-1440-light.png'), animations: 'disabled' });
  }
  await invDialog.getByRole('button', { name: 'Cerrar', exact: true }).click();
  await invDialog.waitFor({ state: 'hidden' });

  // 3. INVENTARIO CONTINUO (sin Anterior/Siguiente), selección, ArrowDown y memoria al salir/volver
  await page.getByRole('link', { name: 'Inventario' }).click();
  await page.getByRole('heading', { name: 'Catálogo de artículos e inventario' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Anterior', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Siguiente', exact: true }).count(), 0);
  await page.getByText('Mostrando 220 productos', { exact: true }).waitFor();

  const invSearch = page.getByRole('textbox', { name: 'Buscar por código, nombre o marca' });
  await invSearch.fill('GATO');
  await page.getByText('Mostrando 75 de 220 productos', { exact: true }).waitFor();

  const invScroller = page.locator('.inv-virtual-scroll');
  await invScroller.evaluate((el) => { el.scrollTop = 1400; });
  const invRow35 = page.locator('tbody tr[data-product-row]', { hasText: 'GAT-035' });
  await invRow35.waitFor();
  await invRow35.click();
  assert.equal(await invRow35.getAttribute('aria-selected'), 'true');
  await page.keyboard.press('ArrowDown');
  const invRow36 = page.locator('tbody tr[data-product-row]', { hasText: 'GAT-036' });
  await invRow36.waitFor();
  assert.equal(await invRow36.getAttribute('aria-selected'), 'true');
  await page.getByText(/Fila 36 de 75/).waitFor();

  const invScrollBeforeLeave = await invScroller.evaluate((el) => el.scrollTop);
  assert.ok(invScrollBeforeLeave > 500, `Scroll en inventario debe persistir: ${invScrollBeforeLeave}`);

  if (evidenceDir) {
    await page.screenshot({ path: path.join(evidenceDir, 'inventario-continuo-1440-light.png'), animations: 'disabled' });
  }

  // Salir a Compras y regresar a Inventario -> restaura "GATO", GAT-036 y scrollTop
  await page.getByRole('link', { name: 'Compras' }).click();
  await page.getByRole('heading', { name: 'Subir factura de compra' }).waitFor();
  await page.getByRole('link', { name: 'Inventario' }).click();
  await page.getByRole('heading', { name: 'Catálogo de artículos e inventario' }).waitFor();
  assert.equal(await invSearch.inputValue(), 'GATO');
  await page.getByText('Mostrando 75 de 220 productos', { exact: true }).waitFor();
  await page.waitForFunction(() => {
    const el = document.querySelector('.inv-virtual-scroll');
    return el && el.scrollTop > 500;
  });
  assert.equal(await page.locator('tbody tr[data-product-row]', { hasText: 'GAT-036' }).getAttribute('aria-selected'), 'true');

  // Limpiar filtros en Inventario vuelve a mostrar 220 productos
  await page.getByRole('button', { name: 'Limpiar filtros', exact: true }).click();
  await page.getByText('Mostrando 220 productos', { exact: true }).waitFor();

  // 4. CUENTAS X PAGAR: factura clicable abre el desglose completo de piezas
  await page.getByRole('link', { name: 'Cuentas x pagar' }).click();
  await page.getByRole('heading', { name: 'Cuentas x pagar' }).waitFor();
  await page.getByRole('button', { name: 'Ver detalle de factura FAC-ABANICO-01' }).click();
  await invDialog.getByText('Factura de compra FAC-ABANICO-01').waitFor();
  await invDialog.getByText('Abanico de motor 12V').waitFor();
  await invDialog.getByRole('button', { name: 'Cerrar', exact: true }).click();
  await invDialog.waitFor({ state: 'hidden' });

  // 5. Vistas adicionales: 1366x768 (laptop 13-14") claro + oscuro en Compras e Inventario + 390x844 móvil oscuro
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.getByRole('link', { name: 'Compras' }).click();
  await page.keyboard.press('F2');
  await dialog.getByText('Catálogo · Compras').waitFor();
  if (evidenceDir) {
    await page.screenshot({ path: path.join(evidenceDir, 'compras-catalogo-1366-light.png'), animations: 'disabled' });
  }
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: 'Cambiar tema', exact: true }).click();
  await page.getByRole('link', { name: 'Inventario' }).click();
  await page.getByText('Mostrando 220 productos', { exact: true }).waitFor();
  if (evidenceDir) {
    await page.screenshot({ path: path.join(evidenceDir, 'inventario-continuo-1366-dark.png'), animations: 'disabled' });
  }
  const docWidth1366 = await page.locator('html').evaluate((el) => el.scrollWidth);
  assert.ok(docWidth1366 <= 1366, `Sin desbordamiento horizontal en 1366 px (fue ${docWidth1366})`);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('link', { name: 'Compras', exact: false }).count();
  await page.goto(origin + '/compras');
  await page.getByRole('heading', { name: 'Subir factura de compra' }).waitFor();
  const docWidth390 = await page.locator('html').evaluate((el) => el.scrollWidth);
  assert.ok(docWidth390 <= 390, `Sin desbordamiento horizontal en 390 px (fue ${docWidth390})`);
  if (evidenceDir) {
    await page.getByRole('heading', { name: 'Compras registradas' }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(evidenceDir, 'compras-historial-390-dark.png'), animations: 'disabled' });
  }

  assert.deepEqual(errors, []);
});
