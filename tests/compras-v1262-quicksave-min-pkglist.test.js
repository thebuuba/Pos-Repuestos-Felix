import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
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
import { temporaryPostgres } from './postgres.js';

const ownerActor = { id: 'owner-1262', name: 'Dueño Félix', role: 'dueno' };

test('E2E v1.2.62 Compras 13": guardado rápido antes de facturar, Cantidad->Mínimo->P/Lista, P/Lista 157.70/12 preservado y borrador durable', { timeout: 120000 }, async (t) => {
  const database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  const assets = await mkdtemp(path.join(tmpdir(), 'felix-v1262-e2e-'));
  let pool;
  let server;
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server) {
      server.closeAllConnections?.();
      await new Promise((done) => server.close(done));
    }
    await pool?.end();
    await admin.end();
    await database.stop();
    await rm(assets, { recursive: true, force: true });
  });

  await buildOperational(assets);
  await migrateDatabase(admin);
  pool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  const init = await readSnapshot(pool, 'Prueba v1.2.62');
  const write = (method, routePath, body) =>
    writeOperation(pool, method, routePath, { databaseId: init.databaseId, ...body }, randomUUID(), 'Prueba v1.2.62', ownerActor);

  const formula = await write('POST', '/api/formulas', {
    nombre: 'Fórmula 33 IMPORTADORA MORA RACING S.A.S M5',
    factorCosto: '1.109',
    recargo1: '15',
    recargo2: '13',
    recargo3: '0',
  });
  await write('POST', '/api/suplidores', {
    nombre: '33 IMPORTADORA MORA RACING S.A.S M5',
    formulaId: formula.result.id,
  });
  await write('POST', '/api/productos', {
    codigo: 'TX-2289',
    referencia: 'TITAX TX-2289 061226',
    nombre: 'CEMENTO PARCH TITAX',
    costo: '12.0000',
    precio1: '20.00',
    precio2: '16.00',
    precio3: '16.00',
    stock: '0',
    stockMinimo: '5',
  });

  server = await createApp(pool, {
    assetsDirectory: pathToFileURL(assets + path.sep),
    databaseLabel: 'Prueba v1.2.62',
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const origin = 'http://127.0.0.1:' + server.address().port;

  const browserChannel = process.env.PLAYWRIGHT_CHANNEL || (process.platform === 'darwin' ? 'chrome' : 'msedge');
  browser = await chromium.launch({ channel: browserChannel, headless: true });
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  await page.goto(origin + '/compras');
  const main = page.getByRole('main');

  // Seleccionar suplidor 33 y llenar No. Fact.
  await main.getByRole('combobox', { name: 'Suplidor', exact: true }).click();
  await page.getByRole('option', { name: /33 IMPORTADORA MORA RACING/ }).click();
  await main.getByLabel('No. factura del suplidor').fill('11413');

  // 1. Buscar TX-2289 y probar flujo de teclado Cantidad -> Enter -> Mínimo -> Enter -> P/Lista -> Enter -> Costo
  const codeInput = main.getByLabel('Código', { exact: true });
  await codeInput.fill('TX-2289');
  await codeInput.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Cantidad');

  const qtyInput = main.getByLabel('Cantidad', { exact: true });
  await qtyInput.fill('12');
  await qtyInput.press('Enter');
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
    'Existencia mínima',
    'Enter en Cantidad debe pasar a Mínimo, no saltarse a P/Lista',
  );

  const minInput = main.getByLabel('Existencia mínima', { exact: true });
  await minInput.fill('8');
  await minInput.press('Enter');
  assert.equal(
    await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
    'Precio de lista',
    'Enter en Mínimo debe pasar a P/Lista',
  );

  // 2. Escribir 157.70/12 en P/Lista: debe conservarse "157.70/12" (NO reemplazarse por 13.14) y calcular Costo 14.5741
  const listInput = main.getByLabel('Precio de lista', { exact: true });
  await listInput.fill('157.70/12');
  assert.equal(await main.getByLabel('Costo unitario', { exact: true }).inputValue(), '14.5741');
  await listInput.press('Enter');
  assert.equal(await listInput.inputValue(), '157.70/12', 'P/Lista debe conservar 157.70/12 al dar Enter');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Costo unitario');
  await page.keyboard.press('Enter');

  // Verificar fila agregada: conserva 157.70/12, Mínimo 8 y Costo 14.5741
  const row = main.locator('table.purchase-lines-table tbody tr').first();
  await row.waitFor();
  assert.equal(await row.getByLabel('Cantidad de la línea').inputValue(), '12');
  assert.equal(await row.getByLabel('Mínimo de la línea').inputValue(), '8');
  assert.equal(await row.getByLabel('P/Lista de la línea').inputValue(), '157.70/12');
  assert.equal(await row.getByLabel('Costo de la línea').inputValue(), '14.5741');

  // También comprobar Enter en Cantidad de la fila -> Mínimo de la fila
  await row.getByLabel('Cantidad de la línea').focus();
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Mínimo de la línea');

  // Editar P/Mayor y Detalle en la fila sin tocar ningún botón: debe guardarse automáticamente y mostrar la señal "Guardado"
  await row.getByLabel('P/Mayor', { exact: true }).fill('18.00');
  await row.getByLabel('Detalle', { exact: true }).fill('22.00');

  // No debe haber botón manual de disquete para un artículo existente con autoguardado activo
  assert.equal(await row.getByRole('button', { name: 'Guardar cambios del artículo TX-2289' }).count(), 0);
  const savedBadge = row.locator('[data-catalog-save-state="saved"]');
  await savedBadge.waitFor({ state: 'visible', timeout: 5000 });
  assert.match(await savedBadge.innerText(), /Guardado/);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0);

  const verifyDir = path.join(process.cwd(), 'dist', 'verification', 'compras-v1262');
  await mkdir(verifyDir, { recursive: true });
  await page.screenshot({ path: path.join(verifyDir, 'compras-quicksave-157-1366-light.png') });

  // 3. Confirmar persistencia automática en PostgreSQL ANTES de guardar la factura (sin tocar stock aún)
  const midSnap = await readSnapshot(pool, 'Prueba v1.2.62');
  const midProd = midSnap.state.productos.find((p) => p.codigo === 'TX-2289');
  assert.equal(midProd.stock, 0, 'Guardar artículo antes de facturar NO debe sumar el stock todavía');
  assert.equal(midProd.stockMinimo, 8);
  assert.equal(midProd.costo, 14.5741);
  assert.equal(midProd.precio2, 18);
  assert.equal(midProd.precio1, 22);
  assert.equal(midSnap.state.compras.length, 0, 'La factura todavía no se ha subido');

  // 4. Borrador durable: abrir nueva pestaña (sin sessionStorage) debe conservar la compra y "157.70/12" desde localStorage
  const page2 = await context.newPage();
  t.after(() => page2.close());
  await page2.goto(origin + '/compras');
  const main2 = page2.getByRole('main');
  const row2 = main2.locator('table.purchase-lines-table tbody tr').first();
  await row2.waitFor();
  assert.equal(await row2.getByLabel('P/Lista de la línea').inputValue(), '157.70/12');
  assert.equal(await row2.getByLabel('Mínimo de la línea').inputValue(), '8');
  assert.equal(await main2.getByLabel('No. factura del suplidor').inputValue(), '11413');

  // 5. Subir la factura final sin conflicto de versión (debe sumar +12 exactamente una vez)
  await main2.getByRole('button', { name: 'Subir factura al inventario' }).click();
  await main2.getByRole('row').filter({ hasText: '11413' }).waitFor();
  const afterBuy = await readSnapshot(pool, 'Prueba v1.2.62');
  const boughtProd = afterBuy.state.productos.find((p) => p.codigo === 'TX-2289');
  assert.equal(boughtProd.stock, 12);
  assert.equal(boughtProd.stockMinimo, 8);
  assert.equal(boughtProd.costo, 14.5741);

  // 6. NUEVA COMPRA futura de TX-2289: P/Lista debe cargar "157.70/12" (NO "13.14") y mostrarlo en la barra verde
  await main2.getByLabel('Código', { exact: true }).fill('TX-2289');
  await main2.getByLabel('Código', { exact: true }).press('Enter');
  assert.equal(
    await main2.getByLabel('Precio de lista', { exact: true }).inputValue(),
    '157.70/12',
    'En una compra nueva, TX-2289 debe cargar 157.70/12 automáticamente para no tener que volver a dividir',
  );
  await main2.getByText(/P\/Lista act\.\s*157\.70\/12\s*\((?:RD\$\s*)?13\.14\d*\s*c\/u\)/).waitFor();

  // Captura en modo oscuro mostrando la recarga automática de 157.70/12 en una nueva compra
  await page2.evaluate(() => document.documentElement.classList.add('dark'));
  await page2.waitForTimeout(200);
  await page2.screenshot({ path: path.join(verifyDir, 'compras-nueva-recarga-157-1366-dark.png') });

  // 7. Editar producto desde la barra (modificar mínimo a 10 antes de abrir el lápiz -> precarga 10 y lo conserva al guardar)
  await main2.getByLabel('Existencia mínima', { exact: true }).fill('10');
  await main2.getByRole('button', { name: 'Editar producto' }).click();
  const editSheet = page2.getByRole('dialog');
  await editSheet.waitFor();
  assert.equal(await editSheet.getByLabel('Mínimo', { exact: true }).inputValue(), '10');
  await editSheet.getByRole('button', { name: 'Guardar cambios' }).click();
  await editSheet.waitFor({ state: 'hidden' });
  assert.equal(await main2.getByLabel('Existencia mínima', { exact: true }).inputValue(), '10');

  // 8. Artículo nuevo #1 en Compras (RAYO-180): debe ofrecer Guardar (verde) y Editar (lápiz) igual que un artículo existente
  await main2.getByLabel('Código', { exact: true }).fill('RAYO-180');
  await main2.getByLabel('Nombre', { exact: true }).fill('RAYO CATALINA 180 FEBO');
  await main2.getByLabel('Cantidad', { exact: true }).fill('6');
  await main2.getByLabel('Existencia mínima', { exact: true }).fill('1');
  await main2.getByLabel('Precio de lista', { exact: true }).fill('335.34');
  await main2.getByRole('button', { name: 'Agregar', exact: true }).click();
  const newRow1 = main2.locator('tbody tr').filter({ hasText: 'RAYO-180' });
  await newRow1.waitFor();
  await newRow1.locator('input[data-row-field="p2"]').fill('340');
  await newRow1.locator('input[data-row-field="p1"]').fill('455');
  const saveNewBtn = newRow1.getByRole('button', { name: 'Guardar artículo nuevo RAYO-180' });
  const editNewBtn = newRow1.getByRole('button', { name: 'Editar artículo nuevo RAYO-180' });
  await saveNewBtn.waitFor();
  await editNewBtn.waitFor();
  await page2.waitForTimeout(150);
  await page2.screenshot({ path: path.join(verifyDir, 'compras-articulo-nuevo-botones-1366-dark.png') });

  // Guardar artículo nuevo #1 con el botón verde -> se crea con stock 0 en BD, conserva cantidad 6 en la compra y quita badge Nuevo
  await saveNewBtn.click();
  await page2.getByText(/Artículo RAYO-180 guardado en el catálogo/).waitFor();
  const snapAfterNewSave = await readSnapshot(pool, 'Prueba v1.2.62');
  const rayo180 = snapAfterNewSave.state.productos.find((p) => p.codigo === 'RAYO-180');
  assert.ok(rayo180, 'RAYO-180 debe existir en catálogo tras guardar rápido');
  assert.equal(rayo180.stock, 0, 'Guardar rápido de artículo nuevo no debe sumar el stock de la compra todavía');
  assert.equal(rayo180.stockMinimo, 1);
  assert.equal(rayo180.precio2, 340);
  assert.equal(rayo180.precio1, 455);
  assert.equal(await newRow1.locator('input[data-row-field="qty"]').inputValue(), '6');

  // 9. Artículo nuevo #2 en Compras (RAYO-200): abrir el lápiz (Editar) precarga todos sus datos, permite corregir y guardar en catálogo
  await main2.getByLabel('Código', { exact: true }).fill('RAYO-200');
  await main2.getByLabel('Nombre', { exact: true }).fill('RAYO BORRADOR');
  await main2.getByLabel('Cantidad', { exact: true }).fill('4');
  await main2.getByLabel('Existencia mínima', { exact: true }).fill('2');
  await main2.getByLabel('Costo unitario', { exact: true }).fill('200');
  await main2.getByRole('button', { name: 'Agregar', exact: true }).click();
  const newRow2 = main2.locator('tbody tr').filter({ hasText: 'RAYO-200' });
  await newRow2.waitFor();
  await newRow2.getByRole('button', { name: 'Editar artículo nuevo RAYO-200' }).click();
  const newSheet = page2.getByRole('dialog');
  await newSheet.waitFor();
  assert.equal(await newSheet.getByLabel('Código', { exact: true }).inputValue(), 'RAYO-200');
  assert.equal(await newSheet.getByLabel('Nombre', { exact: true }).inputValue(), 'RAYO BORRADOR');
  assert.equal(await newSheet.getByLabel('Mínimo', { exact: true }).inputValue(), '2');
  assert.equal(await newSheet.getByLabel('Existencia', { exact: true }).inputValue(), '0');
  await newSheet.getByLabel('Nombre', { exact: true }).fill('RAYO CORREGIDO 200');
  await newSheet.getByLabel('Referencia', { exact: true }).fill('REF-200');
  await newSheet.getByLabel(/Precio 2/).fill('260');
  await newSheet.getByLabel(/Precio 1/).fill('350');
  await newSheet.getByRole('button', { name: 'Guardar artículo' }).click();
  await newSheet.waitFor({ state: 'hidden' });
  await newRow2.getByText('RAYO CORREGIDO 200').waitFor();
  assert.equal(await newRow2.locator('input[data-row-field="qty"]').inputValue(), '4');

  // 10. Subir la factura al inventario -> suma exactamente 6 a RAYO-180 y 4 a RAYO-200 sin duplicar artículos
  await main2.locator('#purchase-invoice').fill('FAC-NUEVOS-01');
  await main2.getByRole('button', { name: 'Subir factura al inventario' }).click();
  await page2.getByText(/Compra FAC-NUEVOS-01 subida al inventario/).waitFor();
  const snapFinal = await readSnapshot(pool, 'Prueba v1.2.62');
  const final180 = snapFinal.state.productos.filter((p) => p.codigo === 'RAYO-180');
  const final200 = snapFinal.state.productos.filter((p) => p.codigo === 'RAYO-200');
  assert.equal(final180.length, 1, 'No debe duplicar RAYO-180 al subir la factura');
  assert.equal(final200.length, 1, 'No debe duplicar RAYO-200 al subir la factura');
  assert.equal(final180[0].stock, 6, 'RAYO-180 debe quedar con stock exacto 6');
  assert.equal(final200[0].stock, 4, 'RAYO-200 debe quedar con stock exacto 4');
  assert.equal(final200[0].referencia, 'REF-200');

  assert.deepEqual(pageErrors, []);
});
