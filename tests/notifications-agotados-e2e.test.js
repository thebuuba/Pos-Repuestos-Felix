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
  assets = await mkdtemp(path.join(tmpdir(), 'felix-notif-agotados-e2e-'));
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
    assert.ok(path.basename(assets).startsWith('felix-notif-agotados-e2e-'));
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

test('E2E campana de agotados: hora real, orden más reciente, filtro ?existencia=out-recientes limpia búsqueda previa, copia WhatsApp y Bajo inventario clicable', { timeout: 120_000 }, async (t) => {
  const p1 = (await apiWrite('productos', {
    codigo: 'HOT-1', referencia: 'CR8E', nombre: 'Bujía Reciente Uno', categoria: 'Motor',
    costo: '100.0000', precio1: '200.0000', precio2: '180.0000', precio3: '170.0000', stock: '1', stockMinimo: '4',
  })).result.id;
  const p2 = (await apiWrite('productos', {
    codigo: 'HOT-2', referencia: '428H', nombre: 'Cadena Reciente Dos', categoria: 'Transmisión',
    costo: '300.0000', precio1: '600.0000', precio2: '550.0000', precio3: '500.0000', stock: '1', stockMinimo: '3',
  })).result.id;
  await apiWrite('productos', {
    codigo: 'COLD-0', nombre: 'Pieza Vieja Sin Venta', categoria: 'Motor',
    costo: '50.0000', precio1: '100.0000', precio2: '90.0000', precio3: '85.0000', stock: '0', stockMinimo: '2',
  });
  await apiWrite('productos', {
    codigo: 'LOW-1', nombre: 'Filtro Bajo Mínimo', categoria: 'Filtros',
    costo: '80.0000', precio1: '160.0000', precio2: '150.0000', precio3: '140.0000', stock: '1', stockMinimo: '5',
  });
  await apiWrite('productos', {
    codigo: 'OK-1', nombre: 'Aceite Disponible', categoria: 'Lubricantes',
    costo: '200.0000', precio1: '350.0000', precio2: '320.0000', precio3: '300.0000', stock: '20', stockMinimo: '2',
  });

  const cash = await apiWrite('caja/abrir', { monto: '500' });
  const cajaId = cash.state.caja.session.id;
  const clienteId = cash.state.clientes[0].id;

  // Vender primero HOT-1 y luego HOT-2 para que HOT-2 quede más reciente
  await apiWrite('ventas', {
    cajaId, clienteId, condicion: 'Contado', metodoPago: 'efectivo', tipoComprobante: 'B02',
    items: [{ productoId: p1, cantidad: '1', nivelPrecio: 'precio1' }],
  });
  await new Promise((r) => setTimeout(r, 1100));
  await apiWrite('ventas', {
    cajaId, clienteId, condicion: 'Contado', metodoPago: 'efectivo', tipoComprobante: 'B02',
    items: [{ productoId: p2, cantidad: '1', nivelPrecio: 'precio1' }],
  });

  const page = await browser.newPage({ viewport: { width: 1366, height: 800 } });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.addInitScript(() => {
    window.__copiedTexts = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text) => { window.__copiedTexts.push(text); },
      },
    });
  });

  await page.goto(origin + '/inventario');
  const invSearch = page.getByLabel('Buscar por código, nombre o marca');
  await invSearch.waitFor();

  // Simular un filtro previo activo que antes hacía quedar la tabla vacía al ir a Ver agotados
  await invSearch.fill('Aceite');
  await page.getByText('Mostrando 1–1 de 1 producto').waitFor();

  // Abrir campana de notificaciones
  await page.getByRole('button', { name: 'Notificaciones' }).click();
  const hotAlert = page.locator('[data-alert-id="stock-out-hot"]');
  await hotAlert.waitFor();

  // Verificar hora real en la alerta
  const hotTime = await hotAlert.locator('.notif-time-row').innerText();
  assert.match(hotTime, /^Hoy \d{1,2}:\d{2}/, `Hora inesperada en stock-out-hot: ${hotTime}`);

  // Expandir Ver detalle (2) y comprobar orden más reciente primero (HOT-2 antes que HOT-1) + código + hora
  await hotAlert.getByRole('button', { name: /Ver detalle \(2\)/ }).click();
  const subRows = hotAlert.locator('.notif-subrow');
  assert.equal(await subRows.count(), 2);
  const firstSubText = await subRows.nth(0).innerText();
  const secondSubText = await subRows.nth(1).innerText();
  assert.match(firstSubText, /Cadena Reciente Dos/);
  assert.match(firstSubText, /HOT-2/);
  assert.match(firstSubText, /Hoy \d{1,2}:\d{2}/);
  assert.match(secondSubText, /Bujía Reciente Uno/);
  assert.match(secondSubText, /HOT-1/);

  // Comprobar que stock-out-other y stock-low también tienen Ver detalle
  await page.locator('[data-alert-id="stock-out-other"]').getByRole('button', { name: /Ver detalle \(1\)/ }).waitFor();
  await page.locator('[data-alert-id="stock-low"]').getByRole('button', { name: /Ver detalle \(1\)/ }).waitFor();

  // Clic en "Ver agotados" dentro de stock-out-hot -> debe limpiar "Aceite" y mostrar SOLO los 2 recientes en orden
  await hotAlert.getByRole('button', { name: 'Ver agotados', exact: true }).click();
  await page.locator('[data-testid="recent-out-banner"]').waitFor();
  assert.match(page.url(), /\/inventario\?existencia=out-recientes/);
  assert.equal(await invSearch.inputValue(), '');

  const bannerText = await page.locator('[data-testid="recent-out-banner"]').innerText();
  assert.match(bannerText, /Agotados con ventas recientes \(2\)/);
  assert.match(bannerText, /Último: Hoy \d{1,2}:\d{2}/);

  await page.getByText('Agotados recientes · Mostrando 1–2 de 2 productos').waitFor();
  const tableRows = page.locator('tbody tr');
  assert.equal(await tableRows.count(), 2);
  assert.match(await tableRows.nth(0).innerText(), /Cadena Reciente Dos/);
  assert.match(await tableRows.nth(1).innerText(), /Bujía Reciente Uno/);

  // Copiar para pedido (WhatsApp)
  await page.locator('[data-testid="recent-out-banner"]').getByRole('button', { name: 'Copiar para pedido' }).click();
  await page.waitForFunction(() => window.__copiedTexts.length > 0);
  const copied = await page.evaluate(() => window.__copiedTexts[0]);
  assert.match(copied, /Pedido de reposición — Repuestos Félix/);
  assert.match(copied, /HOT-2 \(Ref: 428H\) — Cadena Reciente Dos/);
  assert.match(copied, /HOT-1 \(Ref: CR8E\) — Bujía Reciente Uno/);

  // Cambiar a "Ver todos los agotados" -> muestra los 3 (incluye COLD-0)
  await page.locator('[data-testid="recent-out-banner"]').getByRole('button', { name: 'Ver todos los agotados' }).click();
  await page.getByText('Mostrando 1–3 de 3 productos').waitFor();
  assert.equal(await tableRows.count(), 3);

  // Clic en fila de la tarjeta lateral "Bajo inventario" -> filtra directo ese producto
  const lowCard = page.getByRole('heading', { name: /Bajo inventario/ }).locator('xpath=ancestor::section');
  await lowCard.getByRole('link', { name: /Filtro Bajo Mínimo/ }).click();
  await page.getByText('Mostrando 1–1 de 1 producto').waitFor();
  assert.equal(await invSearch.inputValue(), 'LOW-1');

  assert.deepEqual(errors, [], `Errores de página: ${errors.join('; ')}`);
});
