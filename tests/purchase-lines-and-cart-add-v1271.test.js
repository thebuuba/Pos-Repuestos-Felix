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
import {
  normalizeLineBatches,
  parseCartQuantityExpression,
  removeSaleLineBatch,
  repriceSaleLines,
  updateSaleLine,
} from '../frontend/src/data/operational-sales.js';
import { temporaryPostgres } from './postgres.js';

const ownerActor = { id: 'owner-1271', name: 'Dueño Prueba', role: 'dueno' };
const EVIDENCE_DIR = process.env.EVIDENCE_DIR || '';

test('parseCartQuantityExpression interpreta reemplazos, +cantidad y A+B con exactitud', () => {
  assert.deepEqual(parseCartQuantityExpression('36', 1), {
    mode: 'replace',
    nextValue: '36',
    numericNext: 36,
  });
  assert.deepEqual(parseCartQuantityExpression('.5', 1), {
    mode: 'replace',
    nextValue: '0.5',
    numericNext: 0.5,
  });
  assert.deepEqual(parseCartQuantityExpression('+36', 36), {
    mode: 'add',
    base: 36,
    delta: 36,
    nextValue: '72',
    numericNext: 72,
  });
  assert.deepEqual(parseCartQuantityExpression('+ 0,5', 1.5), {
    mode: 'add',
    base: 1.5,
    delta: 0.5,
    nextValue: '2',
    numericNext: 2,
  });
  assert.deepEqual(parseCartQuantityExpression('+.25', 0.75), {
    mode: 'add',
    base: 0.75,
    delta: 0.25,
    nextValue: '1',
    numericNext: 1,
  });
  assert.deepEqual(parseCartQuantityExpression('36+36', 36), {
    mode: 'add',
    base: 36,
    delta: 36,
    nextValue: '72',
    numericNext: 72,
  });
  assert.deepEqual(parseCartQuantityExpression('1.5 + 0.5', 1.5), {
    mode: 'add',
    base: 1.5,
    delta: 0.5,
    nextValue: '2',
    numericNext: 2,
  });

  // Entradas vacías, incompletas o inválidas nunca modifican la cantidad
  for (const invalid of ['', ' ', '+', '+0', '+.', '36+', '36+0', '0', '-5', '12+3+4', 'abc']) {
    assert.equal(parseCartQuantityExpression(invalid, 36), null, `Debe rechazar "${invalid}"`);
  }
});

test('bloques sumados (batches): mantienen invariante de suma, permiten quitar bloques y sobreviven a F4', () => {
  const product = {
    id: 10,
    version: 1,
    databaseId: 'db-1',
    name: 'Rayos 144u',
    stock: 144,
    taxable: false,
    prices: { p1: 10, p2: 8, p3: 8 },
    pricesExact: { p1: '10.0000', p2: '8.0000', p3: '8.0000' },
  };
  let items = updateSaleLine([], product, 'p1', 36, false);
  assert.equal(items[0].batches, undefined);

  // Sumar 36 -> [36, 36] (72)
  items = updateSaleLine(items, product, 'p1', 36, false, { keepOrder: true });
  assert.equal(items[0].quantity, 72);
  assert.deepEqual(items[0].batches, [36, 36]);

  // Sumar 12 -> [36, 36, 12] (84)
  items = updateSaleLine(items, product, 'p1', 12, false, { keepOrder: true });
  assert.equal(items[0].quantity, 84);
  assert.deepEqual(items[0].batches, [36, 36, 12]);

  // Stepper +1 ajusta el último bloque manteniendo la suma exacta
  items = updateSaleLine(items, product, 'p1', 85, true, { stepperDelta: 1 });
  assert.deepEqual(items[0].batches, [36, 36, 13]);

  // Cambiar nivel de precio (F4) conserva bloques
  items = repriceSaleLines(items, 'p2');
  assert.equal(items[0].key, '10-p2');
  assert.deepEqual(items[0].batches, [36, 36, 13]);

  // Quitar bloque del medio (36) -> [36, 13] (49)
  const midRemoved = removeSaleLineBatch(items, '10-p2', 1);
  assert.equal(midRemoved.removed, 36);
  assert.equal(midRemoved.nextQuantity, 49);
  assert.deepEqual(midRemoved.items[0].batches, [36, 13]);

  // Quitar último bloque (13) -> queda un solo valor 36 sin etiquetas
  const lastRemoved = removeSaleLineBatch(midRemoved.items, '10-p2', 1);
  assert.equal(lastRemoved.removed, 13);
  assert.equal(lastRemoved.nextQuantity, 36);
  assert.equal(lastRemoved.items[0].batches, undefined);

  // normalizeLineBatches rechaza sumas que no coincidan
  assert.equal(normalizeLineBatches([36, 36], 70), undefined);
  assert.equal(normalizeLineBatches([36], 36), undefined);
});

test('Compras muestra contador de líneas y Ventas permite + Sumar y +N (caso 36 + 36 rayos)', { timeout: 120000 }, async (t) => {
  const assets = await mkdtemp(path.join(tmpdir(), 'felix-v1271-e2e-'));
  await buildOperational(assets);

  const database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  let pool;
  let server;
  let browser;
  t.after(async () => {
    await browser?.close().catch(() => {});
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
    await pool?.end().catch(() => {});
    await admin.end().catch(() => {});
    await database.stop();
    await rm(assets, { recursive: true, force: true });
  });

  await migrateDatabase(admin);
  pool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  const init = await readSnapshot(pool, 'Prueba');
  const write = (method, urlPath, body) =>
    writeOperation(pool, method, urlPath, { databaseId: init.databaseId, ...body }, randomUUID(), 'Prueba', ownerActor);

  await write('POST', '/api/caja/abrir', { monto: '1000', nota: 'Turno prueba' });
  await write('POST', '/api/suplidores', { nombre: 'Suplidor Repuestos RD', rnc: '101010101', tel: '809-555-1000' });
  await write('POST', '/api/productos', {
    codigo: 'RAY-144',
    nombre: 'Rayos Traseros 144u',
    costo: '4',
    precio1: '10',
    precio2: '8',
    precio3: '8',
    stock: '144',
    gravado: false,
  });
  await write('POST', '/api/productos', {
    codigo: 'BUJ-01',
    nombre: 'Bujía NGK Estándar',
    costo: '50',
    precio1: '100',
    precio2: '85',
    precio3: '85',
    stock: '20',
    gravado: false,
  });
  await write('POST', '/api/productos', {
    codigo: 'CAS-01',
    nombre: 'Casco Integral Negro',
    costo: '800',
    precio1: '1400',
    precio2: '1200',
    precio3: '1200',
    stock: '10',
    gravado: false,
  });
  await write('POST', '/api/productos', {
    codigo: 'CAB-01',
    nombre: 'Cable Acelerador CG',
    costo: '75',
    precio1: '150',
    precio2: '125',
    precio3: '125',
    stock: '30',
    gravado: false,
  });

  server = await createApp(pool, {
    assetsDirectory: pathToFileURL(path.resolve(assets) + path.sep),
    databaseLabel: 'Prueba',
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  if (EVIDENCE_DIR) await mkdir(EVIDENCE_DIR, { recursive: true });

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  // ========== 1. COMPRAS: CONTADOR DE LÍNEAS ==========
  await page.goto(`${origin}/compras`, { waitUntil: 'networkidle' });
  await page.getByRole('combobox', { name: 'Suplidor', exact: true }).click();
  await page.getByRole('option', { name: 'Suplidor Repuestos RD' }).click();
  await page.getByLabel('No. factura del suplidor').fill('FAC-LINEAS-01');

  const addPurchaseLine = async (code, qty, cost) => {
    const codeInput = page.getByLabel('Código', { exact: true });
    await codeInput.fill(code);
    await codeInput.press('Enter');
    const qtyInput = page.getByLabel('Cantidad', { exact: true });
    await qtyInput.fill(String(qty));
    const costInput = page.getByLabel('Costo unitario', { exact: true });
    await costInput.fill(String(cost));
    await page.getByRole('button', { name: 'Agregar', exact: true }).click();
  };

  // 2 bujías -> 1 línea, 2 unidades
  await addPurchaseLine('BUJ-01', 2, 50);
  const linesBadge = page.locator('[data-purchase-lines-badge="true"]');
  const summaryLines = page.locator('[data-purchase-summary-lines="true"]');
  assert.equal((await linesBadge.innerText()).trim(), '1 línea');
  assert.equal((await summaryLines.innerText()).trim(), '1');

  // 3 cascos -> 2 líneas, 5 unidades
  await addPurchaseLine('CAS-01', 3, 800);
  assert.equal((await linesBadge.innerText()).trim(), '2 líneas');
  assert.equal((await summaryLines.innerText()).trim(), '2');

  // 5 cables -> 3 líneas, 10 unidades
  await addPurchaseLine('CAB-01', 5, 75);
  assert.equal((await linesBadge.innerText()).trim(), '3 líneas');
  assert.equal((await summaryLines.innerText()).trim(), '3');
  const summaryText = await page.locator('.purchase-summary-card').innerText();
  assert.match(summaryText, /Líneas\s+3/);
  assert.match(summaryText, /Unidades\s+10/);

  // Al filtrar la lista, la insignia refleja "1 de 3 líneas"
  const listFilter = page.getByLabel('Filtrar artículos en esta compra');
  await listFilter.fill('Casco');
  assert.equal((await linesBadge.innerText()).trim(), '1 de 3 líneas');
  await listFilter.fill('');
  assert.equal((await linesBadge.innerText()).trim(), '3 líneas');

  if (EVIDENCE_DIR) {
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'compras-lineas-1440-light.png'), animations: 'disabled' });
  }

  // Subir factura y verificar historial + modal de factura (desktop y móvil)
  await page.getByRole('button', { name: 'Subir factura al inventario' }).click();
  await page.getByText(/3 líneas · RD\$/).waitFor({ state: 'visible' });

  const historyRow = page.locator('table tbody tr', { hasText: 'FAC-LINEAS-01' });
  await historyRow.waitFor({ state: 'visible' });
  assert.match(await historyRow.innerText(), /\b3\b/);
  await historyRow.click();
  const invoiceDialog = page.getByRole('dialog');
  await invoiceDialog.getByText('Líneas / unidades').waitFor({ state: 'visible' });
  await invoiceDialog.getByText(/3 líneas · 10 uds\./).waitFor({ state: 'visible' });
  await page.keyboard.press('Escape');
  await invoiceDialog.waitFor({ state: 'hidden' });

  // Vista móvil de Compras registradas muestra "3 líneas"
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: /Ver factura de C-/i }).filter({ hasText: 'FAC-LINEAS-01' }).getByText(/3 líneas/).waitFor({ state: 'visible' });
  const mobileComprasOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(mobileComprasOverflow <= 1, `Sin overflow horizontal en Compras móvil (fue ${mobileComprasOverflow})`);

  // ========== 2. VENTAS: + SUMAR Y +N (CASO 36 + 36 RAYOS) ==========
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${origin}/ventas`, { waitUntil: 'networkidle' });
  const search = page.locator('[data-sale-search]');
  await search.waitFor({ state: 'visible' });

  // Agregar dos artículos para comprobar que editar/+Sumar mantiene el orden de la fila
  await search.fill('BUJ-01');
  await search.press('Enter');
  await search.fill('RAY-144');
  await search.press('Enter');
  const rows = page.locator('.sale-cart tbody tr');
  assert.equal(await rows.count(), 2);

  // Edición normal 1 -> 36 sigue funcionando igual
  const rayosRow = rows.filter({ hasText: 'Rayos Traseros 144u' });
  const rayosQty = rayosRow.locator('.sale-cart-qty-input');
  await rayosQty.click();
  await rayosQty.fill('36');
  await rayosQty.press('Enter');
  assert.equal(await rayosQty.inputValue(), '36');

  // Poner en espera como "Carmelo" y retomar
  await page.keyboard.press('F11');
  const heldDlg = page.getByRole('dialog');
  await heldDlg.getByLabel(/Nombre o referencia/i).fill('Carmelo');
  await heldDlg.getByRole('button', { name: 'Poner en espera' }).click();
  await heldDlg.waitFor({ state: 'hidden' });
  await page.keyboard.press('F11');
  await heldDlg.locator('li').filter({ hasText: 'Carmelo' }).getByRole('button', { name: 'Retomar' }).click();
  await heldDlg.waitFor({ state: 'hidden' });
  assert.equal(await rayosQty.inputValue(), '36');

  // 2a. Usar botón "+ Sumar" en la fila: 36 + 36 = 72 (con vista previa en vivo y sin duplicar al desmontar)
  await rayosRow.getByRole('button', { name: /Sumar más cantidad a Rayos/i }).click();
  const addInput = rayosRow.locator('.sale-cart-add-qty-input');
  await addInput.waitFor({ state: 'visible' });
  await addInput.fill('36');
  assert.equal((await rayosRow.locator('[data-cart-qty-preview="true"]').innerText()).trim(), '36 + 36 = 72');

  if (EVIDENCE_DIR) {
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'ventas-sumar-preview-1440-light.png'), animations: 'disabled' });
  }

  await addInput.press('Enter');
  await addInput.waitFor({ state: 'hidden' });
  assert.equal(await rayosQty.inputValue(), '72', '36 + 36 debe quedar en 72 exacto (nunca doble-sumar)');
  await page.getByText(/Rayos Traseros 144u: 36 \+ 36 = 72 uds\./).waitFor({ state: 'visible' });
  assert.deepEqual(
    await rayosRow.locator('[data-cart-batch-chip="true"]').allInnerTexts(),
    ['36', '36'],
    'Debe mostrar los dos bloques sumados [36] + [36] debajo del artículo',
  );

  // 2b. "+ Sumar" que excede stock (72 + 100 = 172 > 144) muestra aviso ámbar y bloquea sin perder el 72
  await rayosRow.getByRole('button', { name: /Sumar más cantidad a Rayos/i }).click();
  await addInput.fill('100');
  await rayosRow.locator('.sale-cart-qty-preview-warn').waitFor({ state: 'visible' });
  await addInput.press('Enter');
  await page.getByText(/Existencias insuficientes.*144/).waitFor({ state: 'visible' });
  await addInput.press('Escape');
  await addInput.waitFor({ state: 'hidden' });
  assert.equal(await rayosQty.inputValue(), '72');

  // 2c. Abrir "+ Sumar" y salir sin escribir nada no modifica la cantidad
  await rayosRow.getByRole('button', { name: /Sumar más cantidad a Rayos/i }).click();
  await addInput.waitFor({ state: 'visible' });
  await search.click();
  await addInput.waitFor({ state: 'hidden' });
  assert.equal(await rayosQty.inputValue(), '72');

  // 2d. Escribir "+12" directamente en la casilla principal suma 72 + 12 = 84 y agrega bloque [12]
  await rayosQty.click();
  await rayosQty.fill('+12');
  assert.equal((await rayosRow.locator('[data-cart-qty-preview="true"]').innerText()).trim(), '72 + 12 = 84');
  await rayosQty.press('Enter');
  assert.equal(await rayosQty.inputValue(), '84');
  await page.getByText(/Rayos Traseros 144u: 72 \+ 12 = 84 uds\./).waitFor({ state: 'visible' });
  assert.deepEqual(await rayosRow.locator('[data-cart-batch-chip="true"]').allInnerTexts(), ['36', '36', '12']);

  // 2d-bis. Los bloques [36, 36, 12] sobreviven a recarga (sessionStorage) y a En Espera (PostgreSQL)
  await page.reload({ waitUntil: 'networkidle' });
  await rayosRow.waitFor({ state: 'visible' });
  assert.equal(await rayosQty.inputValue(), '84');
  assert.deepEqual(await rayosRow.locator('[data-cart-batch-chip="true"]').allInnerTexts(), ['36', '36', '12']);

  // Guardar Carmelo en espera -> en el diálogo cuenta 2 líneas distintas (no 4 filas internas) y al retomar conserva los 3 bloques
  await page.keyboard.press('F11');
  await heldDlg.getByRole('button', { name: 'Poner en espera' }).click();
  await heldDlg.waitFor({ state: 'hidden' });
  await page.keyboard.press('F11');
  const carmeloHoldRow = heldDlg.locator('li').filter({ hasText: 'Carmelo' });
  await carmeloHoldRow.getByText(/2 líneas/).waitFor({ state: 'visible' });
  await carmeloHoldRow.getByRole('button', { name: 'Retomar' }).click();
  await heldDlg.waitFor({ state: 'hidden' });
  assert.equal(await rayosQty.inputValue(), '84');
  assert.deepEqual(
    await rayosRow.locator('[data-cart-batch-chip="true"]').allInnerTexts(),
    ['36', '36', '12'],
    'Al retomar de En Espera deben conservarse los bloques sumados',
  );

  // 2d-ter. Quitar uno de los bloques sumados con su "×": quitar el bloque 3 (12) -> vuelve a [36, 36] (72), y quitar bloque 2 (36) -> vuelve a 36 sin etiquetas
  await rayosRow.getByRole('button', { name: /Quitar bloque 3 de 12 en Rayos/i }).click();
  assert.equal(await rayosQty.inputValue(), '72');
  assert.deepEqual(await rayosRow.locator('[data-cart-batch-chip="true"]').allInnerTexts(), ['36', '36']);
  await page.getByText(/Rayos Traseros 144u: −12 → 72 uds\./).waitFor({ state: 'visible' });

  await rayosRow.getByRole('button', { name: /Quitar bloque 2 de 36 en Rayos/i }).click();
  assert.equal(await rayosQty.inputValue(), '36');
  assert.equal(await rayosRow.locator('[data-cart-batch-chip="true"]').count(), 0);
  await page.getByText(/Rayos Traseros 144u: −36 → 36 uds\./).waitFor({ state: 'visible' });

  // Volver a sumar +36 y +12 para seguir probando 84 -> 100 -> 120 -> 132 -> 144
  await rayosQty.click();
  await rayosQty.fill('+48');
  await rayosQty.press('Enter');
  assert.equal(await rayosQty.inputValue(), '84');
  assert.deepEqual(await rayosRow.locator('[data-cart-batch-chip="true"]').allInnerTexts(), ['36', '48']);

  // 2e. Escribir "84+16" directamente en la casilla principal suma 84 + 16 = 100
  await rayosQty.click();
  await rayosQty.fill('84+16');
  assert.equal((await rayosRow.locator('[data-cart-qty-preview="true"]').innerText()).trim(), '84 + 16 = 100');
  await rayosQty.press('Enter');
  assert.equal(await rayosQty.inputValue(), '100');
  assert.deepEqual(await rayosRow.locator('[data-cart-batch-chip="true"]').allInnerTexts(), ['36', '48', '16']);

  // 2f. Agregar el mismo artículo desde el buscador superior con Cantidad 20 suma 100 + 20 = 120 y avisa
  const topQty = page.locator('[data-sale-search-qty]');
  await topQty.fill('20');
  await search.fill('Rayos Traseros');
  await page.locator('.sale-search-catalog').getByRole('button', { name: /Rayos Traseros 144u/ }).click();
  assert.equal(await rayosQty.inputValue(), '120');
  await page.getByText(/Rayos Traseros 144u: 100 \+ 20 = 120 uds\./).waitFor({ state: 'visible' });

  // 2g. Verificar sin overflow en 1366x768 (14"), 1024x768 (compacto), móvil 390x844 y modo oscuro
  for (const vp of [{ width: 1366, height: 768 }, { width: 1024, height: 768 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(vp);
    const overflow = await page.evaluate(() => {
      const docOverflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      const scroller = document.querySelector('.sale-cart .overflow-x-auto');
      const tableOverflow = scroller ? scroller.scrollWidth - scroller.clientWidth : 0;
      return { docOverflow, tableOverflow };
    });
    assert.ok(overflow.docOverflow <= 1, `Sin overflow horizontal de documento en ${vp.width}px (fue ${overflow.docOverflow})`);
    assert.ok(overflow.tableOverflow <= 1, `Sin overflow horizontal de tabla en ${vp.width}px (fue ${overflow.tableOverflow})`);
  }

  // En móvil (390px) probar botón táctil "+ Sumar" + confirmar con ✓ (120 + 12 = 132)
  await rayosRow.getByRole('button', { name: /Sumar más cantidad a Rayos/i }).click();
  await addInput.fill('12');
  assert.equal((await rayosRow.locator('[data-cart-qty-preview="true"]').innerText()).trim(), '120 + 12 = 132');
  if (EVIDENCE_DIR) {
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'ventas-sumar-390-light.png'), animations: 'disabled' });
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'ventas-sumar-390-dark.png'), animations: 'disabled' });
    await page.evaluate(() => document.documentElement.classList.remove('dark'));
  }
  await rayosRow.getByRole('button', { name: /Confirmar suma para Rayos/i }).click();
  await addInput.waitFor({ state: 'hidden' });
  assert.equal(await rayosQty.inputValue(), '132');

  // 2h. En escritorio, F9 mientras se edita "+ Sumar" confirma la suma (132 + 12 = 144) y factura 144 unidades
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByLabel('Monto recibido').fill('2000');
  await rayosRow.getByRole('button', { name: /Sumar más cantidad a Rayos/i }).click();
  await addInput.fill('12');
  if (EVIDENCE_DIR) {
    await page.evaluate(() => document.documentElement.classList.add('dark'));
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'ventas-sumar-1440-dark.png'), animations: 'disabled' });
    await page.evaluate(() => document.documentElement.classList.remove('dark'));
  }
  await page.keyboard.press('F9');
  const receiptDlg = page.getByRole('dialog');
  await receiptDlg.getByText('Venta registrada', { exact: true }).waitFor({ state: 'visible' });
  assert.match(
    await receiptDlg.locator('.pos-receipt-document').innerText(),
    /144\s*[×x]\s*RD\$\s*10|Rayos Traseros 144u[\s\S]*144/,
    'F9 desde + Sumar debe facturar las 144 unidades sumadas',
  );
  // Confirmar en PostgreSQL que se facturó como UNA sola línea consolidada de 144 rayos
  const finalSnap = await readSnapshot(pool, 'Prueba');
  const billedSale = finalSnap.state.facturas[0];
  const rayosLines = billedSale.items.filter((i) => i.codigo === 'RAY-144');
  assert.equal(rayosLines.length, 1, 'La factura final debe consolidar todos los bloques en 1 sola línea');
  assert.equal(rayosLines[0].cant, 144);
  assert.deepEqual(pageErrors, [], 'Sin errores de JavaScript en consola');
});
