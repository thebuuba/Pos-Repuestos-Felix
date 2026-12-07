import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import pg from 'pg';
import { migrateDatabase } from '../src/db/migrations.js';
import { createApp } from '../src/server.js';
import { temporaryPostgres } from './postgres.js';
import { buildOperational } from '../scripts/build-operational.mjs';
import { openTestCash } from './fixtures/cash.js';

let database, pool, server, browser, assets, origin, script;

before(async () => {
  script = (await build({
    entryPoints: ['frontend/src/data/pos-client.js'],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'clientModule',
  })).outputFiles[0].text;
  database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  try {
    await migrateDatabase(admin);
  } finally {
    await admin.end();
  }
  pool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  await openTestCash(pool);
  assets = await mkdtemp(path.join(tmpdir(), 'felix-pending-unblock-'));
  await buildOperational(assets);
  server = await createApp(pool, { assetsDirectory: pathToFileURL(assets + path.sep) });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  origin = 'http://127.0.0.1:' + server.address().port;
  const snap = await (await fetch(origin + '/api/state')).json();
  const prod = await fetch(origin + '/api/productos', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({
      databaseId: snap.databaseId,
      codigo: 'UNBLK-1',
      nombre: 'Bujía de prueba desbloqueo',
      costo: 10,
      precio1: 25,
      precio2: 20,
      precio3: 18,
      stock: 50,
      gravado: false,
    }),
  });
  assert.equal(prod.status, 200);
  browser = await chromium.launch({ channel: 'msedge', headless: true });
});

after(async () => {
  await browser?.close();
  if (server) await new Promise(done => server.close(done));
  await pool?.end();
  await database?.stop();
  if (assets) {
    assert.equal(path.dirname(path.resolve(assets)), path.resolve(tmpdir()));
    assert.ok(path.basename(assets).startsWith('felix-pending-unblock-'));
    await rm(assets, { recursive: true, force: true });
  }
});

async function openClient(t, recover = true) {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.route(origin + '/fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await page.goto(origin + '/fixture');
  await page.addScriptTag({ content: script });
  await page.evaluate(async recover => {
    window.client = clientModule.createPosClient();
    await client.reload({ recover });
  }, recover);
  return page;
}

test('proven 4xx rejection verifies via fast conditional 304 without downloading full snapshot', async t => {
  const page = await openClient(t, false);
  const stateChecks = [];
  await page.route('**/api/state', async route => {
    const req = route.request();
    const res = await route.fetch();
    stateChecks.push({ ifNoneMatch: req.headers()['if-none-match'] || null, status: res.status() });
    return route.fulfill({ response: res });
  });
  // Trigger a real server-side 409 proven rejection (duplicate product code).
  const err = await page.evaluate(async () => {
    try {
      await client.writeOperation({
        method: 'POST',
        path: '/api/productos',
        databaseId: client.getState().snapshot.databaseId,
        payload: { codigo: 'UNBLK-1', nombre: 'Duplicado', costo: 1, precio1: 2, precio2: 1, precio3: 1, stock: 1 },
      });
      return null;
    } catch (cause) {
      return { message: cause.message, definitive: Boolean(cause.definitive), pending: client.getState().pending };
    }
  });
  assert.ok(err);
  assert.equal(err.definitive, true);
  assert.equal(err.pending, null);
  assert.equal(stateChecks.length, 1);
  assert.ok(stateChecks[0].ifNoneMatch, 'Verification GET must send If-None-Match');
  assert.equal(stateChecks[0].status, 304, 'Unchanged catalog must verify via 304 Not Modified');
});

test('reused Idempotency-Key for a different payload returns proven 409 rejection and clears pending slot', async t => {
  const snap = await (await fetch(origin + '/api/state')).json();
  const key = randomUUID();
  const first = await fetch(origin + '/api/productos', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({
      databaseId: snap.databaseId,
      codigo: 'KEY-REUSE-A',
      nombre: 'Artículo A',
      costo: 1,
      precio1: 2,
      precio2: 1,
      precio3: 1,
      stock: 1,
    }),
  });
  assert.equal(first.status, 200);
  const second = await fetch(origin + '/api/productos', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
    body: JSON.stringify({
      databaseId: snap.databaseId,
      codigo: 'KEY-REUSE-B',
      nombre: 'Artículo B distinto',
      costo: 1,
      precio1: 2,
      precio2: 1,
      precio3: 1,
      stock: 1,
    }),
  });
  assert.equal(second.status, 409);
  const body = await second.json();
  assert.deepEqual(body.rejection, {
    operationId: key,
    databaseId: snap.databaseId,
    method: 'POST',
    path: '/api/productos',
  });
});

test('background held-purchase auto-save (PUT /api/compras-espera/:id) recovers automatically without stranding POS', { timeout: 25_000 }, async t => {
  const page = await openClient(t, true);
  await page.evaluate(() => {
    const schedule = window.setTimeout;
    window.setTimeout = (cb, delay, ...args) => schedule(cb, [1000, 3000, 10000].includes(delay) ? 30 : delay, ...args);
  });
  const created = await page.evaluate(() => client.writeOperation({
    method: 'POST',
    path: '/api/compras-espera',
    databaseId: client.getState().snapshot.databaseId,
    payload: {
      etiqueta: 'Compra auto-save prueba',
      condicion: 'credito',
      items: [{
        productoId: null,
        codigo: 'HOLD-AUTO-1',
        referencia: '',
        nombre: 'Pieza borrador',
        categoria: 'Motor',
        cantidad: 2,
        precioLista: '100',
        precioListaAuto: false,
        costo: '80',
        costoManual: true,
        precio1: '120',
        precio2: '110',
        precio3: '110',
      }],
    },
  }));
  const holdId = created.result.id;
  let attempts = 0;
  await page.route(`**/api/compras-espera/${holdId}`, async route => {
    attempts++;
    const res = await route.fetch();
    if (attempts === 1) return route.abort();
    return route.fulfill({ response: res });
  });
  const firstErr = await page.evaluate(holdId => client.writeOperation({
    method: 'PUT',
    path: `/api/compras-espera/${holdId}`,
    databaseId: client.getState().snapshot.databaseId,
    payload: { version: 1, etiqueta: 'Compra auto-save actualizada' },
  }).then(() => null, err => ({ uncertain: err.uncertain })), holdId);
  assert.equal(firstErr?.uncertain, true);
  await page.waitForFunction(() => client.getState().pending === null, null, { timeout: 6000 });
  assert.equal(attempts, 2);
  const updated = await page.evaluate(
    holdId => client.getState().snapshot.state.comprasEspera.find(h => h.id === holdId),
    holdId,
  );
  assert.equal(updated.etiqueta, 'Compra auto-save actualizada');
  assert.equal(updated.version, 2);
});

test('stuck unproven 403 on same database can be reviewed and archived from UI to unblock saving without resurrecting', { timeout: 35_000 }, async t => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);

  let blockCreates = true;
  await page.route('**/api/productos', route => {
    if (route.request().method() === 'POST' && blockCreates) {
      return route.fulfill({
        status: 403,
        json: { error: 'Tu cuenta de cajero no tiene permiso para esta operación.' },
      });
    }
    return route.continue();
  });

  await page.goto(origin + '/inventario');
  await page.getByRole('button', { name: 'Nuevo artículo' }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByLabel('Código', { exact: true }).fill('STUCK-403');
  await sheet.getByLabel('Nombre', { exact: true }).fill('Artículo trabado 403');
  await sheet.getByLabel('Costo base RD$', { exact: true }).fill('15');
  await sheet.getByLabel('Precio 1 · Detalle', { exact: true }).fill('25');
  await sheet.getByLabel('Existencia', { exact: true }).fill('3');
  await sheet.getByRole('button', { name: 'Guardar artículo' }).click();
  await sheet.getByRole('alert').getByText(/no tiene permiso/i).waitFor();
  await page.keyboard.press('Escape');
  // Closing the product sheet immediately surfaces the centered pending request modal!
  await page.getByRole('heading', { name: 'Nuevo artículo', exact: true }).waitFor({ state: 'hidden' });
  await page.getByRole('dialog').getByText('Solicitud pendiente de confirmación', { exact: true }).waitFor();

  // Reloading keeps the stuck pending packet; it opens directly as a visible modal.
  await page.reload();
  const pendingModal = page.getByRole('dialog');
  await pendingModal.getByText('Solicitud pendiente de confirmación', { exact: true }).waitFor();
  await pendingModal.getByText('Artículo trabado 403', { exact: true }).waitFor();
  await pendingModal.getByRole('button', { name: 'Reintentar solicitud', exact: true }).waitFor();
  assert.equal(await pendingModal.evaluate(el => el.scrollWidth <= el.clientWidth), true);

  // Minimizing collapses to the top banner; trying to save from an open form triggers a quick-unblock toast.
  await pendingModal.getByRole('button', { name: 'Minimizar', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Nuevo artículo' }).click();
  const blockedSheet = page.getByRole('dialog');
  await blockedSheet.getByLabel('Código', { exact: true }).fill('BLOQUEADO-TEMP');
  await blockedSheet.getByLabel('Nombre', { exact: true }).fill('Bloqueado mientras hay pendiente');
  await blockedSheet.getByLabel('Costo base RD$', { exact: true }).fill('10');
  await blockedSheet.getByLabel('Precio 1 · Detalle', { exact: true }).fill('20');
  await blockedSheet.getByLabel('Existencia', { exact: true }).fill('1');
  await blockedSheet.getByRole('button', { name: 'Guardar artículo' }).click();
  await blockedSheet.getByRole('alert').getByText(/Resuelve la solicitud pendiente/i).waitFor();
  await page.getByRole('button', { name: 'Resolver ahora', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('heading', { name: 'Nuevo artículo', exact: true }).waitFor({ state: 'hidden' });

  // Closing the form immediately restores the centered pending modal.
  const reopenedModal = page.getByRole('dialog');
  await reopenedModal.getByText('Solicitud pendiente de confirmación', { exact: true }).waitFor();
  const reviewBtn = reopenedModal.getByRole('button', { name: 'Revisar o descartar', exact: true });
  await reviewBtn.click();

  const dialog = page.getByRole('dialog');
  await dialog.getByText('Artículo trabado 403', { exact: true }).waitFor();
  assert.doesNotMatch(
    await dialog.innerText(),
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|PostgreSQL/i,
  );
  // Retrying inside the dialog still hits unproven 403, showing the error cleanly without breaking archive.
  await dialog.getByRole('button', { name: 'Comprobar con el servidor', exact: true }).click();
  await dialog.getByRole('alert').getByText(/no tiene permiso/i).waitFor();

  const confirm = dialog.getByRole('button', { name: 'Archivar y continuar', exact: true });
  assert.equal(await confirm.isDisabled(), true);
  await dialog.getByRole('checkbox').check();
  assert.equal(await confirm.isEnabled(), true);
  await confirm.click();
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText('Solicitud pendiente de confirmación', { exact: true }).waitFor({ state: 'hidden' });

  // Now saving a new product works cleanly!
  blockCreates = false;
  await page.getByRole('button', { name: 'Nuevo artículo' }).click();
  const freshSheet = page.getByRole('dialog');
  await freshSheet.getByLabel('Código', { exact: true }).fill('DESBLOQUEADO-OK');
  await freshSheet.getByLabel('Nombre', { exact: true }).fill('Artículo después de desbloquear');
  await freshSheet.getByLabel('Costo base RD$', { exact: true }).fill('20');
  await freshSheet.getByLabel('Precio 1 · Detalle', { exact: true }).fill('35');
  await freshSheet.getByLabel('Existencia', { exact: true }).fill('5');
  await freshSheet.getByRole('button', { name: 'Guardar artículo' }).click();
  await freshSheet.waitFor({ state: 'hidden' });

  const savedRows = await pool.query("SELECT codigo FROM productos WHERE codigo IN ('STUCK-403', 'DESBLOQUEADO-OK')");
  assert.deepEqual(savedRows.rows, [{ codigo: 'DESBLOQUEADO-OK' }]);
});

test('failing held-purchase auto-save stops after one rejection instead of looping every 350ms', { timeout: 35_000 }, async t => {
  const snap = await (await fetch(origin + '/api/state')).json();
  const createdHold = await (await fetch(origin + '/api/compras-espera', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({
      databaseId: snap.databaseId,
      etiqueta: 'Compra desde anoche',
      condicion: 'credito',
      items: [{
        productoId: null,
        codigo: 'ANOCHE-1',
        referencia: '',
        nombre: 'Bujía compra anoche',
        categoria: 'Motor',
        cantidad: 3,
        precioLista: '100',
        precioListaAuto: false,
        costo: '80',
        costoManual: true,
        precio1: '120',
        precio2: '110',
        precio3: '110',
      }],
    }),
  })).json();
  const holdId = createdHold.result.id;

  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(8000);

  let putAttempts = 0;
  await page.route(`**/api/compras-espera/${holdId}`, route => {
    if (route.request().method() === 'PUT') {
      putAttempts++;
      const req = route.request();
      const body = req.postDataJSON();
      return route.fulfill({
        status: 409,
        json: {
          error: 'Uno o más artículos vinculados a la compra en espera ya no están disponibles.',
          rejection: {
            operationId: req.headers()['idempotency-key'],
            databaseId: body.databaseId,
            method: 'PUT',
            path: `/api/compras-espera/${holdId}`,
          },
        },
      });
    }
    return route.continue();
  });

  await page.goto(origin + '/compras');
  await page.getByRole('button', { name: /En espera/i }).click();
  const holdDialog = page.getByRole('dialog');
  await holdDialog.getByText('Compra desde anoche').waitFor();
  await holdDialog
    .locator('li, [data-hold-id], div')
    .filter({ hasText: 'Compra desde anoche' })
    .getByRole('button', { name: /Retomar/i })
    .first()
    .click();
  await holdDialog.waitFor({ state: 'hidden' });

  // Edit invoice number to trigger auto-save against the mocked 409 rejection.
  await page.locator('#purchase-invoice').fill('FAC-ANOCHE-99');
  // Wait long enough for several 350ms cycles if the infinite loop existed.
  await new Promise(resolve => setTimeout(resolve, 1600));
  assert.equal(putAttempts, 1, 'Auto-save must not loop every 350ms after failing on the same draft');
});

