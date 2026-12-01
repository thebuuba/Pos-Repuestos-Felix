import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import pg from 'pg';
import { HELP_ARTICLES, HELP_CATEGORIES, searchHelpArticles } from '../frontend/src/data/help-catalog.js';
import { buildOperational } from '../scripts/build-operational.mjs';
import { migrateDatabase } from '../src/db/migrations.js';
import { createApp } from '../src/server.js';
import { temporaryPostgres } from './postgres.js';

test('help-catalog: cubre todos los módulos, entiende sinónimos dominicanos y filtra por rol', () => {
  assert.ok(HELP_ARTICLES.length >= 25, `esperaba >= 25 guías, tiene ${HELP_ARTICLES.length}`);
  assert.ok(HELP_CATEGORIES.length >= 10);

  const ids = new Set();
  for (const a of HELP_ARTICLES) {
    assert.ok(a.id && !ids.has(a.id), `id duplicado o vacío: ${a.id}`);
    ids.add(a.id);
    assert.ok(a.title && a.summary && a.moduleLabel);
    assert.ok(Array.isArray(a.steps) && a.steps.length >= 2, `guía sin pasos suficientes: ${a.id}`);
  }

  // Compatibilidad con reporting-runtime.test.js
  const voidArticle = HELP_ARTICLES.find((a) => /Me equivoqué/.test(a.title));
  assert.ok(voidArticle, 'debe conservar pregunta "Me equivoqué en una factura"');
  assert.ok(voidArticle.steps.some((s) => /anular indicando el motivo/i.test(s)));

  // Sinónimos dominicanos y búsquedas sin tilde
  const expectations = [
    ['fiar', 'ventas-credito-cliente-rapido'],
    ['black friday', 'compras-ajuste-black-friday'],
    ['vuelto', 'ventas-cobrar-devuelta'],
    ['paquete', 'compras-paquetes-division-multiplicacion'],
    ['gaveta', 'caja-entradas-salidas-gaveta'],
    ['sin internet', 'windows-offline-sincronizacion'],
    ['etiquetas', 'inventario-etiquetas-barras'],
    ['dejar en', 'ventas-descuentos'],
    ['cambiar codigo', 'compras-editar-producto-en-linea'],
    ['credito', 'ventas-credito-cliente-rapido'],
    ['formula', 'compras-formulas-sugerencias'],
    ['espera', 'ventas-en-espera'],
    ['devolver', 'ventas-devolucion-parcial'],
  ];
  for (const [query, expectedId] of expectations) {
    const res = searchHelpArticles(HELP_ARTICLES, query, 'all', true);
    assert.ok(res.length > 0, `sin resultados para "${query}"`);
    assert.ok(
      res.slice(0, 3).some((r) => r.id === expectedId),
      `para "${query}" esperaba "${expectedId}" en top 3, obtuvo: ${res.slice(0, 3).map((r) => r.id).join(', ')}`,
    );
  }

  // Filtrado por rol: cajero no ve guías exclusivas de dueño (compras, fórmulas, costo, usuarios)
  const ownerAll = searchHelpArticles(HELP_ARTICLES, '', 'all', true);
  const cashierAll = searchHelpArticles(HELP_ARTICLES, '', 'all', false);
  assert.ok(cashierAll.length > 0 && cashierAll.length < ownerAll.length);
  assert.equal(cashierAll.some((a) => a.ownerOnly), false);
  assert.equal(searchHelpArticles(HELP_ARTICLES, 'black friday', 'all', false).length, 0);
  assert.ok(searchHelpArticles(HELP_ARTICLES, 'fiar', 'all', false).length > 0);
  assert.ok(searchHelpArticles(HELP_ARTICLES, 'gaveta', 'all', false).length > 0);
});

test('E2E v1.2.48: Centro de ayuda buscable y adaptación 13 pulgadas sin desbordamiento en los 13 paneles', { timeout: 120_000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'felix-help-13in-'));
  const database = await temporaryPostgres();
  let server, pool, browser;
  t.after(async () => {
    await browser?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool?.end();
    await database.stop();
    assert.equal(path.dirname(directory), path.resolve(tmpdir()));
    await rm(directory, { recursive: true, force: true });
  });

  const admin = new pg.Pool({ connectionString: database.connectionString });
  try { await migrateDatabase(admin); } finally { await admin.end(); }
  await buildOperational(directory);

  pool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  server = await createApp(pool, { assetsDirectory: pathToFileURL(directory + path.sep) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const snapshot = async () => (await fetch(origin + '/api/state')).json();
  const { databaseId } = await snapshot();
  const post = async (resource, data) => {
    const response = await fetch(origin + '/api/' + resource, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ databaseId, ...data }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).result.id;
  };

  // Seed realista para probar tablas con datos reales (Inventario, Suplidores, Panel, Ventas, Compras, Reportes, CxC, CxP)
  const formulaId = await post('formulas', {
    nombre: 'Fórmula Importadora 13"',
    factorCosto: 1.062,
    recargo1: 40,
    recargo2: 20,
    recargo3: 20,
  });
  const suplidorId = await post('suplidores', {
    nombre: '01 IMPORTADORA CENTRAL DE REPUESTOS SRL',
    rnc: '130-45210-1',
    contacto: 'Carlos Pérez',
    tel: '809-555-0101',
    diasCredito: 30,
    formulaId,
  });
  const p1Id = await post('productos', {
    codigo: '33204',
    referencia: 'Z3000 290526',
    nombre: 'ROBERI TRANSMISION CG150/200 NK15/12 Z3000',
    categoria: 'Transmisión',
    ubicacion: 'A-12',
    stock: 24,
    minStock: 6,
    costo: 56.25,
    precio1: 110,
    precio2: 85,
    precio3: 85,
    gravado: true,
  });
  const p2Id = await post('productos', {
    codigo: '41099',
    referencia: 'BUJ-NGK-C7',
    nombre: 'BUJIA NGK C7HSA ORIGINAL MOTOR 110/125',
    categoria: 'Encendido',
    ubicacion: 'B-04',
    stock: 2,
    minStock: 10,
    costo: 75,
    precio1: 150,
    precio2: 120,
    precio3: 120,
    gravado: true,
  });
  const clienteId = await post('clientes', {
    nombre: 'Taller Los Hermanos SRL',
    tel: '809-555-0202',
    limiteCredito: 50000,
  });
  const cajaId = await post('caja/abrir', { monto: 10600 });
  await post('ventas', {
    cajaId,
    metodoPago: 'efectivo',
    clienteId,
    condicion: 'Contado',
    tipoComprobante: 'B02',
    montoRecibido: 500,
    items: [{ productoId: p1Id, cantidad: 2, nivelPrecio: 'precio1' }],
  });
  await post('compras', {
    suplidorId,
    numero: 'FAC-13IN-01',
    condicion: 'Credito',
    items: [{
      productoId: p2Id,
      versionProducto: (await snapshot()).state.productos.find((p) => p.id === p2Id).version,
      codigo: '41099',
      nombre: 'BUJIA NGK C7HSA ORIGINAL MOTOR 110/125',
      cantidad: 5,
      costo: 75,
      precio1: 150,
      precio2: 120,
      precio3: 120,
    }],
  });

  const shotsDir = path.join(process.cwd(), 'dist', 'verification', 'help-13in-v1248');
  await mkdir(shotsDir, { recursive: true });

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, locale: 'es-DO' });
  page.setDefaultTimeout(10000);
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  // 1. Verificar Centro de ayuda interactivo en 1280x720 (claro y oscuro)
  await page.goto(origin + '/ayuda');
  const helpSearch = page.getByLabel('Buscar en el Centro de ayuda');
  await helpSearch.waitFor();
  await page.getByText('Guías más consultadas').waitFor();
  await page.getByText('Abrir Catálogo completo').first().waitFor();
  await page.getByText('Facturas recientes / reimprimir').first().waitFor();
  await page.screenshot({ path: path.join(shotsDir, 'help-1280x720-light.png') });

  // Buscar "black friday" -> debe autoexpandir guía de ajuste global y ofrecer enlace a /compras
  await helpSearch.fill('black friday');
  await page.getByText(/Resultados para «black friday»/).waitFor();
  await page.getByText(/Ajustar diferencias y descuentos grandes/i).waitFor();
  await page.getByRole('link', { name: 'Ir a Compras' }).first().waitFor();

  // Cambiar a tema oscuro y capturar captura de búsqueda
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.waitForTimeout(100);
  await page.screenshot({ path: path.join(shotsDir, 'help-search-1280x720-dark.png') });
  await page.evaluate(() => document.documentElement.classList.remove('dark'));

  // Escape limpia la búsqueda
  await helpSearch.focus();
  await page.keyboard.press('Escape');
  assert.equal(await helpSearch.inputValue(), '');

  // Expandir todos los atajos y luego filtrar sección "Compras"
  await page.getByRole('button', { name: 'Ver todos los atajos' }).click();
  await page.getByText('Abrir Facturas recientes').first().waitFor();
  await page.getByRole('button', { name: 'Mostrar solo los principales' }).click();
  await page.getByRole('group', { name: 'Filtrar guías por sección' }).getByRole('button', { name: 'Compras', exact: true }).click();
  await page.getByRole('heading', { name: 'Compras' }).waitFor();

  // 2. Auditoría de los 13 paneles en 1280x720, 1280x660, 1093x640 y 1366x768
  const routes = [
    '/panel', '/ventas', '/inventario', '/compras', '/caja', '/clientes',
    '/suplidores', '/reportes', '/cuentas-por-cobrar', '/cuentas-por-pagar',
    '/recordatorios', '/configuracion', '/ayuda',
  ];

  // Agregar un artículo en Ventas y en Compras para probar tablas con filas activas
  await page.goto(origin + '/ventas');
  const saleSearch = page.locator('[data-shortcut-search="true"]').first();
  await saleSearch.fill('33204');
  await saleSearch.press('Enter');
  await page.locator('.sale-cart tbody tr').first().waitFor();

  await page.goto(origin + '/compras');
  const purchaseCode = page.getByLabel('Código', { exact: true });
  await purchaseCode.fill('33204');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.locator('.purchase-lines-table tbody tr').first().waitFor();

  const viewports = [
    { width: 1280, height: 720 },
    { width: 1280, height: 660 },
    { width: 1093, height: 640 },
    { width: 1366, height: 768 },
  ];

  for (const vp of viewports) {
    await page.setViewportSize(vp);
    for (const route of routes) {
      await page.goto(origin + route);
      await page.waitForTimeout(120);
      const metrics = await page.evaluate(() => {
        const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
        const innerOverflows = [];
        for (const el of document.querySelectorAll('table, .peak-heatmap-inner')) {
          const p = el.parentElement;
          if (!p) continue;
          const diff = p.scrollWidth - p.clientWidth;
          if (diff > 2 && p.offsetWidth > 0) {
            innerOverflows.push({ cls: el.className.toString().slice(0, 60), diff });
          }
        }
        const checkoutBtn = document.querySelector('.sale-checkout-btn');
        const checkoutBottom = checkoutBtn ? Math.round(checkoutBtn.getBoundingClientRect().bottom) : null;
        return { docOverflow, innerOverflows, checkoutBottom };
      });

      assert.ok(
        metrics.docOverflow <= 1,
        `${route} @ ${vp.width}x${vp.height}: docOverflow=${metrics.docOverflow}px`,
      );
      assert.deepEqual(
        metrics.innerOverflows,
        [],
        `${route} @ ${vp.width}x${vp.height}: overflow interno ${JSON.stringify(metrics.innerOverflows)}`,
      );
      if (route === '/ventas') {
        assert.ok(
          metrics.checkoutBottom !== null && metrics.checkoutBottom <= vp.height,
          `/ventas @ ${vp.width}x${vp.height}: botón Cobrar fuera del pliegue (bottom=${metrics.checkoutBottom} > ${vp.height})`,
        );
      }

      // Capturas clave de verificación visual
      if (vp.width === 1280 && vp.height === 720 && route === '/inventario') {
        await page.screenshot({ path: path.join(shotsDir, 'inventory-1280x720-light.png') });
      }
      if (vp.width === 1280 && vp.height === 720 && route === '/suplidores') {
        await page.screenshot({ path: path.join(shotsDir, 'suppliers-1280x720-light.png') });
      }
      if (vp.width === 1093 && vp.height === 640 && route === '/ventas') {
        await page.screenshot({ path: path.join(shotsDir, 'ventas-1093x640-light.png') });
      }
      if (vp.width === 1093 && vp.height === 640 && route === '/compras') {
        await page.screenshot({ path: path.join(shotsDir, 'compras-1093x640-light.png') });
      }
    }
  }

  // 3. Verificar diálogos clave (Catálogo F2 y Facturas recientes F6) en 1280x660
  await page.setViewportSize({ width: 1280, height: 660 });
  await page.goto(origin + '/ventas');
  await page.locator('.sale-checkout-btn').waitFor();
  await page.keyboard.press('F2');
  const dialog = page.getByRole('dialog');
  await dialog.waitFor();
  const f2Box = await dialog.boundingBox();
  assert.ok(f2Box && f2Box.y >= 0 && f2Box.y + f2Box.height <= 662, `F2 fuera de 1280x660: ${JSON.stringify(f2Box)}`);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });

  await page.keyboard.press('F6');
  await dialog.waitFor();
  const f6Box = await dialog.boundingBox();
  assert.ok(f6Box && f6Box.y >= 0 && f6Box.y + f6Box.height <= 662, `F6 fuera de 1280x660: ${JSON.stringify(f6Box)}`);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });

  assert.deepEqual(pageErrors, [], `errores en página: ${pageErrors.join('; ')}`);
});
