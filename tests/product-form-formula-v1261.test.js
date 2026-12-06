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
import { buildFormulaOptions, filterFormulaOptions } from '../frontend/src/lib/suppliers.js';
import { formulaSummary } from '../frontend/src/lib/pricing.js';
import { temporaryPostgres } from './postgres.js';

const ownerActor = { id: 'owner-1261', name: 'Dueño Félix', role: 'dueno' };

test('unidad: buildFormulaOptions sincroniza nombres actuales de Suplidores, oculta 00 huérfanas y ordena igual que Compras', () => {
  const formulas = [
    { id: 1, name: 'Fórmula 06 PERCOLY, S.R.L.', costFactor: 0.9, margins: { p1: 15, p2: 13, p3: 0 } },
    { id: 2, name: 'Fórmula 00 IMPORTADORA MORA RACING S.A.S M5', costFactor: 1.109, margins: { p1: 15, p2: 13, p3: 0 } },
    { id: 3, name: 'Fórmula 01 IMPORTADORA LA PLAZA S.A.S. TANAKA', costFactor: 1.062, margins: { p1: 15, p2: 13, p3: 0 } },
    { id: 4, name: 'Fórmula 02 IMPORTADORA LA PLAZA S.A.S JAYACO', costFactor: 1.062, margins: { p1: 15, p2: 13, p3: 0 } },
    { id: 5, name: 'Fórmula 00 SUPLIDOR ELIMINADO', costFactor: 1.12, margins: { p1: 15, p2: 13, p3: 0 } },
    { id: 6, name: 'Tarifa General Taller', costFactor: 1.0, margins: { p1: 20, p2: 12, p3: 0 } },
  ];
  const suppliers = [
    { id: 10, name: '06 PERCOLY, S.R.L.', formulaId: 1 },
    { id: 11, name: '33 IMPORTADORA MORA RACING S.A.S M5', formulaId: 2 },
    { id: 12, name: '01 IMPORTADORA LA PLAZA S.A.S. TANAKA', formulaId: 3 },
    { id: 13, name: '02 IMPORTADORA LA PLAZA S.A.S JAYACO', formulaId: 4 },
  ];

  const options = buildFormulaOptions(formulas, suppliers, formulaSummary);
  assert.deepEqual(
    options.map((o) => o.label),
    [
      '01 IMPORTADORA LA PLAZA S.A.S. TANAKA',
      '02 IMPORTADORA LA PLAZA S.A.S JAYACO',
      '06 PERCOLY, S.R.L.',
      '33 IMPORTADORA MORA RACING S.A.S M5',
      'Tarifa General Taller',
    ],
  );
  assert.equal(options.some((o) => o.label.includes('00')), false, 'No debe aparecer 00 renombrado ni huérfano');

  assert.equal(filterFormulaOptions(options, '33')[0].label, '33 IMPORTADORA MORA RACING S.A.S M5');
  assert.equal(filterFormulaOptions(options, '6')[0].label, '06 PERCOLY, S.R.L.');
  assert.equal(filterFormulaOptions(options, '06')[0].label, '06 PERCOLY, S.R.L.');
  assert.equal(filterFormulaOptions(options, 'tanaka')[0].label, '01 IMPORTADORA LA PLAZA S.A.S. TANAKA');
});

test('E2E 13 pulgadas: Nuevo artículo con P/Lista->Costo->P/Mayor->Detalle, fórmula buscable sin preselección y orden de Compras', { timeout: 120000 }, async (t) => {
  const database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  const assets = await mkdtemp(path.join(tmpdir(), 'felix-v1261-e2e-'));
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
  const init = await readSnapshot(pool, 'Prueba v1.2.61');
  const write = (method, routePath, body) =>
    writeOperation(pool, method, routePath, { databaseId: init.databaseId, ...body }, randomUUID(), 'Prueba v1.2.61', ownerActor);

  // Crear fórmulas en el mismo orden desordenado que vio el dueño (06 primero, 00 viejo segundo, luego 01..11)
  const f06 = await write('POST', '/api/formulas', { nombre: 'Fórmula 06 PERCOLY, S.R.L.', factorCosto: '0.9', recargo1: '15', recargo2: '13', recargo3: '0' });
  const f00Old = await write('POST', '/api/formulas', { nombre: 'Fórmula 00 IMPORTADORA MORA RACING S.A.S M5', factorCosto: '1.109', recargo1: '15', recargo2: '13', recargo3: '0' });
  const f01 = await write('POST', '/api/formulas', { nombre: 'Fórmula 01 IMPORTADORA LA PLAZA S.A.S. TANAKA', factorCosto: '1.062', recargo1: '15', recargo2: '13', recargo3: '0' });
  const f02 = await write('POST', '/api/formulas', { nombre: 'Fórmula 02 IMPORTADORA LA PLAZA S.A.S JAYACO', factorCosto: '1.062', recargo1: '15', recargo2: '13', recargo3: '0' });
  const f03 = await write('POST', '/api/formulas', { nombre: 'Fórmula 03 SUPER GATO', factorCosto: '1.062', recargo1: '15', recargo2: '13', recargo3: '0' });
  const f05 = await write('POST', '/api/formulas', { nombre: 'Fórmula 05 ALMONTE & ASOCIADOS AA', factorCosto: '1.062', recargo1: '15', recargo2: '13', recargo3: '0' });
  await write('POST', '/api/formulas', { nombre: 'Fórmula 00 ELIMINADA VIEJA', factorCosto: '1.12', recargo1: '15', recargo2: '13', recargo3: '0' });

  await write('POST', '/api/suplidores', { nombre: '06 PERCOLY, S.R.L.', formulaId: f06.result.id });
  // Suplidor que antes era 00 y ya fue renombrado a 33, apuntando todavía a f00Old
  await write('POST', '/api/suplidores', { nombre: '33 IMPORTADORA MORA RACING S.A.S M5', formulaId: f00Old.result.id });
  await write('POST', '/api/suplidores', { nombre: '01 IMPORTADORA LA PLAZA S.A.S. TANAKA', formulaId: f01.result.id });
  await write('POST', '/api/suplidores', { nombre: '02 IMPORTADORA LA PLAZA S.A.S JAYACO', formulaId: f02.result.id });
  await write('POST', '/api/suplidores', { nombre: '03 SUPER GATO', formulaId: f03.result.id });
  await write('POST', '/api/suplidores', { nombre: '05 ALMONTE & ASOCIADOS AA', formulaId: f05.result.id });

  server = await createApp(pool, {
    assetsDirectory: pathToFileURL(assets + path.sep),
    databaseLabel: 'Prueba v1.2.61',
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const origin = 'http://127.0.0.1:' + server.address().port;

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  await page.goto(origin + '/inventario');
  await page.getByRole('button', { name: 'Nuevo artículo' }).click();
  const sheet = page.getByRole('dialog');
  await sheet.waitFor();

  // 1. Verificar que NO viene preseleccionada ninguna fórmula (aparece texto ejemplo y Calcular deshabilitado)
  const formulaBtn = sheet.getByRole('combobox', { name: 'Fórmula de precios' });
  const initialBtnText = (await formulaBtn.innerText()).trim();
  assert.match(initialBtnText, /^Ej\./, `Debe mostrar un ejemplo y no preseleccionar: "${initialBtnText}"`);
  assert.ok(!initialBtnText.includes('06 PERCOLY'), 'No debe venir 06 PERCOLY preseleccionada');
  assert.equal(await sheet.getByRole('button', { name: 'Calcular' }).isDisabled(), true);

  // 2. Verificar orden visual de las 4 casillas de precio: P/Lista -> Costo -> P/Mayor -> Detalle
  const listInput = sheet.getByLabel('Precio de lista (P/Lista)', { exact: true });
  const costInput = sheet.getByLabel('Costo base RD$', { exact: true });
  const p2Input = sheet.getByLabel('Precio 2 · Por mayor', { exact: true });
  const p1Input = sheet.getByLabel('Precio 1 · Detalle', { exact: true });

  await listInput.scrollIntoViewIfNeeded();
  const [boxList, boxCost, boxP2, boxP1] = await Promise.all([
    listInput.boundingBox(),
    costInput.boundingBox(),
    p2Input.boundingBox(),
    p1Input.boundingBox(),
  ]);
  assert.ok(boxList.x < boxCost.x, 'P/Lista debe ir a la izquierda de Costo');
  assert.ok(Math.abs(boxList.y - boxCost.y) <= 6, 'P/Lista y Costo deben estar en la misma fila');
  assert.ok(boxP2.y > boxList.y + 20, 'P/Mayor y Detalle deben seguir debajo de P/Lista y Costo');
  assert.ok(boxP2.x < boxP1.x, 'Precio por mayor debe ir antes que Precio detalle');

  const verifyDir = path.join(process.cwd(), 'dist', 'verification', 'product-form-v1261');
  await mkdir(verifyDir, { recursive: true });
  await page.screenshot({ path: path.join(verifyDir, 'nuevo-articulo-1366-light.png') });

  // 3. Abrir desplegable buscable: verificar orden idéntico a Compras (01..06..33, cero 00) y captura oscura 13"
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await formulaBtn.click();
  const searchInput = sheet.getByRole('textbox', { name: 'Buscar fórmula de precios' });
  await searchInput.waitFor();
  const optionTexts = await sheet.locator('[role="option"] p.font-medium').allTextContents();
  assert.deepEqual(optionTexts, [
    '01 IMPORTADORA LA PLAZA S.A.S. TANAKA',
    '02 IMPORTADORA LA PLAZA S.A.S JAYACO',
    '03 SUPER GATO',
    '05 ALMONTE & ASOCIADOS AA',
    '06 PERCOLY, S.R.L.',
    '33 IMPORTADORA MORA RACING S.A.S M5',
  ]);
  assert.equal(optionTexts.some((txt) => txt.startsWith('00')), false, 'No debe quedar 00 en la lista');

  const listboxBox = await sheet.getByRole('listbox', { name: 'Fórmulas de precios' }).boundingBox();
  assert.ok(listboxBox.height <= 220, `Desplegable compacto para 13": height=${listboxBox.height}`);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0);
  await page.screenshot({ path: path.join(verifyDir, 'nuevo-articulo-dropdown-1366-dark.png') });

  // 4. Buscar por número "33", elegir con Enter y calcular en cascada desde P/Lista (100 y 1440/144)
  await searchInput.fill('33');
  await page.keyboard.press('Enter');
  assert.match(await formulaBtn.innerText(), /33 IMPORTADORA MORA RACING S\.A\.S M5/);

  await listInput.fill('100');
  assert.equal(await costInput.inputValue(), '110.90');
  assert.equal(await p2Input.inputValue(), '125.32');
  assert.equal(await p1Input.inputValue(), '144.12');

  await listInput.fill('1440/144');
  await sheet.getByText('= RD$ 10.00').waitFor();
  assert.equal(await costInput.inputValue(), '11.09');

  // Restaurar 100, llenar datos del artículo y guardar
  await listInput.fill('100');
  await sheet.getByLabel('Código', { exact: true }).fill('MORA-33-TEST');
  await sheet.getByLabel('Nombre', { exact: true }).fill('Piñón Mora 33');
  await sheet.getByRole('button', { name: 'Guardar artículo' }).click();
  await sheet.waitFor({ state: 'hidden' });

  const afterSave = await readSnapshot(pool, 'Prueba v1.2.61');
  const saved = afterSave.state.productos.find((p) => p.codigo === 'MORA-33-TEST');
  assert.ok(saved, 'El artículo debe quedar guardado en PostgreSQL');
  assert.equal(saved.costo, 110.9);
  assert.equal(saved.precio2, 125.32);
  assert.equal(saved.precio1, 144.12);

  // 5. Verificar en 390px móvil claro sin desbordamiento horizontal
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Nuevo artículo' }).click();
  await sheet.waitFor();
  await listInput.scrollIntoViewIfNeeded();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 0);
  await page.screenshot({ path: path.join(verifyDir, 'nuevo-articulo-mobile-390-light.png') });
  await page.keyboard.press('Escape');
  await sheet.waitFor({ state: 'hidden' });

  // 6. Renombrar suplidor en Suplidores actualiza automáticamente el nombre de su fórmula
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto(origin + '/suplidores');
  const supRow = page.getByRole('row').filter({ hasText: '05 ALMONTE & ASOCIADOS AA' });
  await supRow.getByRole('button', { name: 'Editar', exact: true }).click();
  const supSheet = page.getByRole('dialog');
  await supSheet.getByLabel('Nombre del suplidor').fill('25 ALMONTE RENOMBRADO');
  await supSheet.getByRole('button', { name: 'Guardar cambios' }).click();
  await supSheet.waitFor({ state: 'hidden' });

  const afterRename = await readSnapshot(pool, 'Prueba v1.2.61');
  const renamedFormula = afterRename.state.formulas.find((f) => f.id === f05.result.id);
  assert.equal(renamedFormula.nombre, 'Fórmula 25 ALMONTE RENOMBRADO');

  assert.deepEqual(pageErrors, []);
});
