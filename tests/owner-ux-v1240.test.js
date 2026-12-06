import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { temporaryPostgres } from './postgres.js';
import { migrateDatabase } from '../src/db/migrations.js';
import { createApp } from '../src/server.js';
import { buildOperational } from '../scripts/build-operational.mjs';

let database, pool, assets, server, origin, browser, databaseId;

before(async () => {
  database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  try { await migrateDatabase(admin); } finally { await admin.end(); }
  pool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  assets = await mkdtemp(path.join(tmpdir(), 'felix-owner-ux-v1240-'));
  await buildOperational(assets);
  server = await createApp(pool, { assetsDirectory: pathToFileURL(assets + path.sep) });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  origin = 'http://127.0.0.1:' + server.address().port;
  databaseId = (await (await fetch(origin + '/api/state')).json()).databaseId;
  browser = await chromium.launch({ channel: 'msedge', headless: true });
});

after(async () => {
  await browser?.close();
  if (server) await new Promise((done) => server.close(done));
  await pool?.end();
  await database?.stop();
  if (assets) {
    assert.equal(path.dirname(path.resolve(assets)), path.resolve(tmpdir()));
    assert.ok(path.basename(assets).startsWith('felix-owner-ux-v1240-'));
    await rm(assets, { recursive: true, force: true });
  }
});

async function apiWrite(resource, payload, method = 'POST') {
  const response = await fetch(origin + '/api/' + resource, {
    method,
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ ...payload, databaseId }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

test('E2E v1.2.40: Abrir caja con 6 denominaciones precargadas (RD$ 10,600), Tab hacia precio unitario sin recorte y columna Costo en F2 solo para Dueño', { timeout: 120_000 }, async (t) => {
  await apiWrite('productos', {
    codigo: 'UX-01', referencia: 'R-01', nombre: 'Bujía Tab Prueba',
    costo: '125.5000', precio1: '350.0000', precio2: '290.0000', precio3: '260.0000', stock: '15',
  });
  await apiWrite('productos', {
    codigo: 'UX-02', referencia: 'R-02', nombre: 'Correa Tab Dos',
    costo: '210.0000', precio1: '450.0000', precio2: '390.0000', precio3: '360.0000', stock: '15',
  });

  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  // 1. Abrir caja: 6 denominaciones exactas precargadas (40x5, 40x10, 40x25, 40x50, 40x100, 6x500 = 10,600); 200/1000/2000 desactivadas por defecto
  await page.goto(origin + '/caja');
  const openingInput = page.getByLabel('Fondo inicial', { exact: true });
  await openingInput.waitFor();
  assert.equal(await openingInput.inputValue(), '10600');
  assert.equal(await page.locator('.cash-open-denom-input').count(), 6);
  assert.equal(await page.getByLabel('Cantidad de RD$ 5', { exact: true }).inputValue(), '40');
  assert.equal(await page.getByLabel('Cantidad de RD$ 10', { exact: true }).inputValue(), '40');
  assert.equal(await page.getByLabel('Cantidad de RD$ 25', { exact: true }).inputValue(), '40');
  assert.equal(await page.getByLabel('Cantidad de RD$ 50', { exact: true }).inputValue(), '40');
  assert.equal(await page.getByLabel('Cantidad de RD$ 100', { exact: true }).inputValue(), '40');
  assert.equal(await page.getByLabel('Cantidad de RD$ 500', { exact: true }).inputValue(), '6');
  assert.equal(await page.getByLabel('Cantidad de RD$ 200').count(), 0);
  assert.equal(await page.getByLabel('Cantidad de RD$ 1,000').count(), 0);
  assert.equal(await page.getByLabel('Cantidad de RD$ 2,000').count(), 0);

  // Editar 500 de 6 -> 4 reduce 1,000 (10,600 -> 9,600)
  await page.getByLabel('Cantidad de RD$ 500', { exact: true }).fill('4');
  assert.equal(await openingInput.inputValue(), '9600');

  // En 0 -> Base (10,600) -> editar 5 de 40 a 30 (10,550) y abrir con Enter
  await page.getByRole('button', { name: 'En 0', exact: true }).click();
  assert.equal(await openingInput.inputValue(), '0');
  await page.getByRole('button', { name: 'Base (10,600)', exact: true }).click();
  assert.equal(await openingInput.inputValue(), '10600');
  const denom5 = page.getByLabel('Cantidad de RD$ 5', { exact: true });
  await denom5.fill('30');
  assert.equal(await openingInput.inputValue(), '10550');
  await denom5.press('Enter');
  await page.getByText('Efectivo esperado en caja').waitFor();
  assert.match(await page.locator('main').innerText(), /10,550/);

  // 2. Ventas: F2 Catálogo muestra columna Costo para Dueño
  await page.goto(origin + '/ventas');
  const search = page.getByLabel('Código o nombre del producto', { exact: true });
  await search.waitFor();
  await page.keyboard.press('F2');
  const catalogDialog = page.getByRole('dialog');
  await catalogDialog.getByRole('button', { name: 'Costo', exact: true }).waitFor();
  assert.match(await catalogDialog.innerText(), /125\.50/);
  await page.keyboard.press('Escape');
  await catalogDialog.waitFor({ state: 'hidden' });

  // 3. Ventas: Tab navega Buscador -> Cantidad 1 -> Precio 1 -> Cantidad 2 y sin recorte de texto en 1366px
  await search.fill('UX-01');
  await search.press('Enter');
  await search.fill('UX-02');
  await search.press('Enter');
  assert.equal(await page.locator('.sale-cart tbody tr').count(), 2);

  // Desde Buscador -> Tab va a Cantidad fila 1 (UX-02)
  await search.focus();
  await page.keyboard.press('Tab');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Cantidad de Correa Tab Dos');
  // Tab desde Cantidad fila 1 -> va a Precio unitario fila 1
  await page.keyboard.press('Tab');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Precio unitario de Correa Tab Dos');
  // Editar a 300 y confirmar con Enter -> vuelve a búsqueda, precio editado NO recortado
  await page.keyboard.type('300');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => Boolean(document.activeElement?.matches('[data-sale-search]')));

  const priceClipped = await page.evaluate(() => {
    const input = document.querySelector('.sale-cart-price-input');
    const td = input?.closest('td');
    return {
      inputClipped: input ? input.scrollWidth > input.clientWidth + 1 : true,
      cellClipped: td ? td.scrollWidth > td.clientWidth + 1 : true,
      value: input?.value || '',
    };
  });
  assert.equal(priceClipped.value, 'RD$ 300.00');
  assert.equal(priceClipped.inputClipped, false, 'El monto editado RD$ 300.00 no debe recortarse dentro del input');
  assert.equal(priceClipped.cellClipped, false, 'La celda de precio no debe recortarse en 1366px');

  // Tab desde Precio fila 1 -> Cantidad fila 2 (UX-01), Shift+Tab regresa a Precio fila 1
  await page.locator('.sale-cart-price-input').first().focus();
  await page.keyboard.press('Tab');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Cantidad de Bujía Tab Prueba');
  await page.keyboard.press('Shift+Tab');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Precio unitario de Correa Tab Dos');

  assert.deepEqual(errors, [], `Errores de página: ${errors.join('; ')}`);
});
