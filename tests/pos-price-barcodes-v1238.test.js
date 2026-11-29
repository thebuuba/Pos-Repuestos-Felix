import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { BitArray, Code128Reader } from '@zxing/library';
import { temporaryPostgres } from './postgres.js';
import { migrateDatabase } from '../src/db/migrations.js';
import { createApp } from '../src/server.js';
import { readSnapshot, writeOperation } from '../src/pos/store.js';
import { readSyncBootstrap, writeSyncOperation } from '../src/pos/sync-operations.js';
import { DesktopEngine } from '../src/desktop/engine.js';
import { DesktopLedger } from '../src/desktop/ledger.js';
import { buildOperational } from '../scripts/build-operational.mjs';
import { encodeCode128, renderCode128Svg } from '../frontend/src/lib/barcode-code128.js';
import { buildBarcodePrintHtml, defaultBarcodeLabelSettings } from '../frontend/src/data/barcode-labels.js';
import { quoteSale, repriceSaleLines, setSaleLinePrice, updateSaleLine } from '../frontend/src/data/operational-sales.js';

function decodeEncodedCode128(encoded) {
  const quiet = 10;
  const scale = 2;
  const totalBits = (encoded.totalModules + quiet * 2) * scale;
  const row = new BitArray(totalBits);
  for (const run of encoded.runs) {
    if (!run.isBar) continue;
    for (let x = (run.x + quiet) * scale; x < (run.x + run.width + quiet) * scale; x += 1) {
      row.set(x);
    }
  }
  const reader = new Code128Reader();
  return reader.decodeRow(0, row, null).getText();
}

test('Code 128 vectorial: decodificación exacta con ZXing (alfanumérico, numérico par/impar, mixto) y HTML de impresión rollo + Carta', () => {
  for (const sample of ['RF-10025', 'BUJ-NGK-01', '12345678', '12345', 'A123456B', '0042', 'P/12-99']) {
    const encoded = encodeCode128(sample);
    assert.ok(encoded, `Falló codificación de ${sample}`);
    assert.equal(decodeEncodedCode128(encoded), sample, `ZXing decodificó distinto para ${sample}`);
    const svg = renderCode128Svg(sample);
    assert.match(svg, /^<svg[^>]+viewBox="0 0 \d+ 40"/);
    assert.match(svg, /<rect /);
  }

  // Rollo térmico 50x25mm (predeterminado: solo código de barras + código numérico)
  const rollCfg = defaultBarcodeLabelSettings();
  assert.equal(rollCfg.preset, 'roll-50x25');
  assert.equal(rollCfg.showCodeText, true);
  assert.equal(rollCfg.showName, false);
  assert.equal(rollCfg.showPrice, false);
  const rollHtml = buildBarcodePrintHtml({
    entries: [{ code: 'RF-10025', name: 'Bujía NGK', price: 250, copies: 3 }],
    config: rollCfg,
  });
  assert.match(rollHtml, /@page\s*\{\s*size:\s*50mm 25mm;\s*margin:\s*0;\s*\}/);
  assert.equal((rollHtml.match(/class="label-cell"/g) || []).length, 3);
  assert.doesNotMatch(rollHtml, /Bujía NGK/);

  // Hoja Carta 3x10 con nombre y precio activados
  const sheetHtml = buildBarcodePrintHtml({
    entries: [{ code: '12345678', name: 'Cadena Dorada', reference: '428H', price: 450, copies: 2 }],
    config: { preset: 'sheet-letter-30', showCodeText: true, showName: true, showPrice: true, showReference: true },
  });
  assert.match(sheetHtml, /@page\s*\{\s*size:\s*letter portrait;/);
  assert.match(sheetHtml, /grid-template-columns:\s*repeat\(3,/);
  assert.equal((sheetHtml.match(/class="label-cell"/g) || []).length, 2);
  assert.match(sheetHtml, /Cadena Dorada/);
  assert.match(sheetHtml, /Ref: 428H/);
  assert.match(sheetHtml, /RD\$\s*450\.00/);
});

test('unidad ventas: repriceSaleLines actualiza todas las líneas y fusiona duplicados; setSaleLinePrice edita y restaura', () => {
  const p1 = { id: 1, version: 1, databaseId: 'db', name: 'A', stock: 10, taxable: true, prices: { p1: 300, p2: 240, p3: 200 }, pricesExact: { p1: '300.0000', p2: '240.0000', p3: '200.0000' } };
  const p2 = { id: 2, version: 1, databaseId: 'db', name: 'B', stock: 10, taxable: true, prices: { p1: 500, p2: 400, p3: 350 }, pricesExact: { p1: '500.0000', p2: '400.0000', p3: '350.0000' } };
  let items = updateSaleLine([], p1, 'p1', 2);
  items = updateSaleLine(items, p2, 'p1', 1);
  assert.equal(quoteSale(items, 18).totals.total, 1100);

  // Cambiar a P2 actualiza ambas líneas
  items = repriceSaleLines(items, 'p2');
  assert.equal(items.every((l) => l.priceLevel === 'p2'), true);
  assert.equal(quoteSale(items, 18).totals.total, 880);

  // Editar precio unitario de p1 a 215 y marcar updateCatalogPrice
  items = setSaleLinePrice(items, '1-p2', '215', true);
  const qEdited = quoteSale(items, 18);
  assert.equal(qEdited.totals.total, 830);
  const editedLine = qEdited.lines.find((l) => l.key === '1-p2');
  assert.equal(editedLine.priceEdited, true);
  assert.equal(editedLine.updateCatalogPrice, true);

  // Restaurar precio original
  items = setSaleLinePrice(items, '1-p2', null);
  assert.equal(quoteSale(items, 18).totals.total, 880);
});

test('backend + permisos + SQLite offline: cajero edita precio libremente, solo dueño guarda en catálogo, y sync offline converge', async (t) => {
  const db = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: db.connectionString });
  await migrateDatabase(admin);
  const appPool = new pg.Pool({ connectionString: db.connectionString, options: '-c role=pos_app' });
  t.after(async () => {
    await appPool.end();
    await admin.end();
    await db.stop();
  });

  const init = await readSnapshot(appPool, 'Pruebas');
  const dbId = init.databaseId;
  const owner = { id: randomUUID(), name: 'Dueño', role: 'dueno' };
  const cashier = { id: randomUUID(), name: 'Cajero', role: 'cajero' };

  const pRes = await writeOperation(appPool, 'POST', '/api/productos', {
    databaseId: dbId, codigo: 'PRC-1', nombre: 'Repuesto Editable',
    costo: '100.0000', precio1: '250.0000', precio2: '210.0000', precio3: '190.0000', stock: '20',
  }, randomUUID(), 'Pruebas', owner);
  const prod = pRes.state.productos.find((p) => p.codigo === 'PRC-1');
  const clienteId = pRes.state.clientes[0].id;
  const cashRes = await writeOperation(appPool, 'POST', '/api/caja/abrir', { databaseId: dbId, monto: '500' }, randomUUID(), 'Pruebas', owner);
  const cajaId = cashRes.state.caja.session.id;

  // 1. Cajero puede editar precio libremente SOLO para esa factura (sin tocar el catálogo)
  const cashierSale = await writeOperation(appPool, 'POST', '/api/ventas', {
    databaseId: dbId, cajaId, clienteId, condicion: 'Contado', metodoPago: 'efectivo', tipoComprobante: 'B02',
    items: [{ productoId: prod.id, versionProducto: prod.version, nivelPrecio: 'precio1', cantidad: '2', precioUnitario: '175.0000' }],
  }, randomUUID(), 'Pruebas', cashier);
  const saleDoc1 = cashierSale.state.facturas.find((f) => f.id === cashierSale.result.id);
  assert.equal(saleDoc1.total, 350);
  assert.equal(saleDoc1.items[0].precio, 175);
  const prodAfterCashier = cashierSale.state.productos.find((p) => p.id === prod.id);
  assert.equal(prodAfterCashier.precio1, 250, 'Cajero no modifica el precio del catálogo');

  // 2. Cajero NO puede marcar actualizarPrecioCatalogo -> 403
  await assert.rejects(
    () => writeOperation(appPool, 'POST', '/api/ventas', {
      databaseId: dbId, cajaId, clienteId, condicion: 'Contado', metodoPago: 'efectivo', tipoComprobante: 'B02',
      items: [{
        productoId: prod.id, versionProducto: prodAfterCashier.version, nivelPrecio: 'precio1',
        cantidad: '1', precioUnitario: '180.0000', actualizarPrecioCatalogo: true,
      }],
    }, randomUUID(), 'Pruebas', cashier),
    (err) => err.status === 403,
  );

  // 3. Dueño edita precio Y marca actualizarPrecioCatalogo -> guarda en factura y en Inventario
  const ownerSale = await writeOperation(appPool, 'POST', '/api/ventas', {
    databaseId: dbId, cajaId, clienteId, condicion: 'Contado', metodoPago: 'efectivo', tipoComprobante: 'B02',
    items: [{
      productoId: prod.id, versionProducto: prodAfterCashier.version, nivelPrecio: 'precio1',
      cantidad: '1', precioUnitario: '220.0000', actualizarPrecioCatalogo: true,
    }],
  }, randomUUID(), 'Pruebas', owner);
  const saleDoc2 = ownerSale.state.facturas.find((f) => f.id === ownerSale.result.id);
  assert.equal(saleDoc2.total, 220);
  const prodAfterOwner = ownerSale.state.productos.find((p) => p.id === prod.id);
  assert.equal(prodAfterOwner.precio1, 220, 'Dueño actualizó Precio 1 en Inventario');

  // 4. Windows SQLite offline: venta con precioUnitario + actualizarPrecioCatalogo sincroniza sin conflicto
  const dir = await mkdtemp(path.join(tmpdir(), 'felix-v1238-desktop-'));
  const remote = (reqPath, opts) => reqPath === '/api/sync/bootstrap'
    ? readSyncBootstrap(appPool, 'Nube')
    : writeSyncOperation(appPool, opts.body, 'Nube', owner);
  const engine = new DesktopEngine(new DesktopLedger(dir));
  t.after(async () => {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  });
  await engine.adopt(await remote('/api/sync/bootstrap'));
  const localSnap = await engine.snapshot();
  const localProd = localSnap.state.productos.find((p) => p.codigo === 'PRC-1');
  await engine.write('POST', '/api/ventas', {
    databaseId: localSnap.databaseId,
    cajaId: localSnap.state.caja.session.id,
    clienteId: localSnap.state.clientes[0].id,
    condicion: 'Contado',
    metodoPago: 'efectivo',
    tipoComprobante: 'B02',
    versionConfiguracion: localSnap.state.configuracion.version,
    items: [{
      productoId: localProd.id,
      versionProducto: localProd.version,
      nivelPrecio: 'precio2',
      cantidad: '1',
      precioUnitario: '195.0000',
      actualizarPrecioCatalogo: true,
    }],
  }, randomUUID(), owner);
  const synced = await engine.synchronize(remote, owner);
  assert.equal(synced.pending, 0, JSON.stringify(synced));
  assert.equal(synced.conflict, null);
  const remoteFinal = await readSnapshot(appPool, 'Nube');
  assert.equal(remoteFinal.state.productos.find((p) => p.codigo === 'PRC-1').precio2, 195);
});

let database, pool, assets, server, origin, browser, databaseId;

before(async () => {
  database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  try { await migrateDatabase(admin); } finally { await admin.end(); }
  pool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  assets = await mkdtemp(path.join(tmpdir(), 'felix-v1238-e2e-'));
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
    assert.ok(path.basename(assets).startsWith('felix-v1238-e2e-'));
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

test('E2E navegador v1.2.38: cambio de nivel actualiza carrito, eliminar vuelve a búsqueda, editar precio + guardar en inventario, retorno automático a Precio 1, e impresión/configuración de códigos de barras', { timeout: 120_000 }, async (t) => {
  await apiWrite('productos', {
    codigo: 'ART-1', referencia: 'R-10', nombre: 'Bujía Prueba Uno',
    costo: '120.0000', precio1: '300.0000', precio2: '240.0000', precio3: '200.0000', stock: '10',
  });
  await apiWrite('productos', {
    codigo: 'ART-2', referencia: 'R-20', nombre: 'Correa Prueba Dos',
    costo: '200.0000', precio1: '500.0000', precio2: '420.0000', precio3: '380.0000', stock: '10',
  });
  await apiWrite('caja/abrir', { monto: '1000' });

  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.addInitScript(() => {
    window.__printedIframes = [];
    const origCreate = document.createElement.bind(document);
    document.createElement = function (tag, ...rest) {
      const el = origCreate(tag, ...rest);
      if (String(tag).toLowerCase() === 'iframe') {
        Object.defineProperty(el, 'contentWindow', {
          configurable: true,
          get() {
            const win = HTMLIFrameElement.prototype.__lookupGetter__('contentWindow').call(el);
            if (!win) return win;
            return new Proxy(win, {
              get(target, prop) {
                if (prop === 'print') {
                  return () => {
                    window.__printedIframes.push(el.contentDocument?.documentElement?.outerHTML || '');
                  };
                }
                if (prop === 'focus') return () => {};
                const val = target[prop];
                return typeof val === 'function' ? val.bind(target) : val;
              },
            });
          },
        });
      }
      return el;
    };
  });

  await page.goto(origin + '/ventas');
  const search = page.getByLabel('Código o nombre del producto', { exact: true });
  await search.waitFor();

  // Agregar ART-1 y ART-2 en Precio 1 (300 + 500 = 800)
  await search.fill('ART-1');
  await search.press('Enter');
  await search.fill('ART-2');
  await search.press('Enter');
  assert.equal(await page.locator('.sale-cart tbody tr').count(), 2);
  await page.locator('.sale-summary').getByText(/800/).first().waitFor();

  // Cambiar nivel de precio a Precio 2 · Por mayor (F4) -> TODAS las líneas del detalle cambian a P2 (240 + 420 = 660)
  await page.keyboard.press('F4');
  await page.locator('.sale-summary').getByText(/660/).first().waitFor();
  assert.equal(await page.locator('.sale-cart tbody').getByText('P2', { exact: true }).count(), 2);

  // Eliminar ART-2 (primera fila por último agregado) -> cursor DEBE caer en búsqueda
  await page.locator('.sale-cart tbody tr').first().getByRole('button', { name: 'Eliminar', exact: true }).click();
  assert.equal(await page.locator('.sale-cart tbody tr').count(), 1);
  await page.waitForFunction(() => Boolean(document.activeElement?.matches('[data-sale-search]')));

  // Editar precio unitario de ART-1 inline (240 -> 210) y marcar "Guardar P2" (solo dueño)
  const priceInput = page.getByLabel('Precio unitario de Bujía Prueba Uno');
  await priceInput.click();
  await priceInput.fill('210');
  await priceInput.press('Enter');
  await page.locator('.sale-summary').getByText(/210/).first().waitFor();
  await page.waitForFunction(() => Boolean(document.activeElement?.matches('[data-sale-search]')));
  await page.getByLabel('Guardar P2').check();

  // Cobrar en efectivo (F8 -> 210 -> Enter)
  await page.keyboard.press('F8');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Monto recibido');
  await page.keyboard.type('210');
  await page.waitForTimeout(450);
  await page.keyboard.press('Enter');

  const receipt = page.getByRole('dialog');
  await receipt.getByText('Venta registrada', { exact: true }).waitFor();
  assert.match(await receipt.innerText(), /RD\$\s*210\.00/);
  await receipt.getByRole('button', { name: 'Nueva venta', exact: true }).click();
  await receipt.waitFor({ state: 'hidden' });

  // Al terminar venta al por mayor, el nivel de precio debe haber vuelto a Precio 1 · Detalle
  const levelTrigger = page.getByLabel('Nivel de precio', { exact: true });
  assert.match(await levelTrigger.innerText(), /Precio 1/);

  // Verificar en Inventario que ART-1 tiene P2 actualizado a RD$ 210.00 e imprimir su código de barras
  await page.goto(origin + '/inventario');
  const art1Row = page.locator('tbody tr', { hasText: 'ART-1' });
  await art1Row.waitFor();
  assert.match(await art1Row.innerText(), /210\.00/);

  await art1Row.getByRole('button', { name: 'Imprimir código de barras', exact: true }).click();
  const bcDialog = page.getByRole('dialog');
  await bcDialog.getByText('Imprimir códigos de barras', { exact: true }).waitFor();
  await bcDialog.locator('[data-testid="barcode-dialog-preview"] svg[aria-label="Código de barras ART-1"]').waitFor();
  await bcDialog.getByLabel('Copias de ART-1', { exact: true }).fill('3');
  await bcDialog.getByRole('button', { name: 'Imprimir etiquetas (3)', exact: true }).click();
  await page.waitForFunction(() => window.__printedIframes.length > 0);
  const printedHtml = await page.evaluate(() => window.__printedIframes[0]);
  assert.equal((printedHtml.match(/class="label-cell"/g) || []).length, 3);
  assert.match(printedHtml, /Código de barras ART-1/);
  await bcDialog.getByRole('button', { name: 'Cerrar', exact: true }).click();

  // Verificar Configuración -> Facturación -> Etiquetas de códigos de barras + dimensiones personalizadas editables
  await page.goto(origin + '/configuracion');
  await page.getByRole('tab', { name: 'Facturación' }).click();
  await page.getByText('Etiquetas de códigos de barras (este equipo)').waitFor();
  await page.locator('[data-testid="barcode-settings-preview"] svg').waitFor();
  await page.locator('#barcode-preset').click();
  await page.getByRole('option', { name: /Medida personalizada/i }).click();
  await page.getByLabel('Ancho (mm)').fill('60');
  await page.getByLabel('Alto (mm)').fill('30');
  assert.equal(await page.getByLabel('Ancho (mm)').inputValue(), '60');
  assert.equal(await page.getByLabel('Alto (mm)').inputValue(), '30');
  await page.getByRole('button', { name: 'Guardar formato', exact: true }).click();
  await page.getByText('Configuración de etiquetas guardada en este equipo').waitFor();

  // Verificar etiquetas individuales y selección Todos/Ninguno desde Compras
  const supRes = await apiWrite('suplidores', {
    nombre: '01 Suplidor Etiquetas', rnc: '131000011',
  });
  const snapBeforeBuy = await (await fetch(origin + '/api/state')).json();
  const p1Buy = snapBeforeBuy.state.productos.find((p) => p.codigo === 'ART-1');
  const p2Buy = snapBeforeBuy.state.productos.find((p) => p.codigo === 'ART-2');
  await apiWrite('compras', {
    suplidorId: supRes.result.id, numero: 'FAC-BC-01', condicion: 'Contado',
    items: [
      { productoId: p1Buy.id, versionProducto: p1Buy.version, codigo: p1Buy.codigo, nombre: p1Buy.nombre, cantidad: '2', costo: '100.0000', precio1: '300.0000', precio2: '210.0000', precio3: '200.0000' },
      { productoId: p2Buy.id, versionProducto: p2Buy.version, codigo: p2Buy.codigo, nombre: p2Buy.nombre, cantidad: '3', costo: '200.0000', precio1: '500.0000', precio2: '420.0000', precio3: '400.0000' },
    ],
  });

  await page.goto(origin + '/compras');
  const histRow = page.locator('tbody tr', { hasText: 'FAC-BC-01' });
  await histRow.waitFor();
  await histRow.getByRole('button', { name: /Ver|Detalle|FAC-BC-01/i }).first().click();
  const invDialog = page.getByRole('dialog');
  await invDialog.getByRole('heading', { name: /Factura de compra FAC-BC-01/ }).waitFor();
  // 1. Botón individual en la fila de ART-2 abre diálogo SOLO con ART-2
  await invDialog.getByRole('button', { name: 'Etiqueta de ART-2', exact: true }).click();
  const singleDlg = page.getByRole('dialog');
  await singleDlg.getByText('Etiquetas de compra (códigos de barras)', { exact: true }).waitFor();
  assert.equal(await singleDlg.getByLabel('Copias de ART-2', { exact: true }).inputValue(), '3');
  assert.equal(await singleDlg.getByLabel('Copias de ART-1', { exact: true }).count(), 0);
  await singleDlg.getByRole('button', { name: 'Cerrar', exact: true }).click();

  // 2. Botón general "Etiquetas" abre ambos con checkboxes Todos/Ninguno + botón Imprimir solo X por fila
  await histRow.getByRole('button', { name: /Ver|Detalle|FAC-BC-01/i }).first().click();
  await invDialog.getByRole('button', { name: 'Etiquetas', exact: true }).click();
  const batchDlg = page.getByRole('dialog');
  await batchDlg.getByText('2 de 2 seleccionados', { exact: true }).waitFor();
  await batchDlg.getByRole('button', { name: 'Ninguno', exact: true }).click();
  await batchDlg.getByText('0 de 2 seleccionados', { exact: true }).waitFor();
  assert.equal(await batchDlg.getByRole('button', { name: 'Imprimir etiquetas (0)', exact: true }).isDisabled(), true);
  await batchDlg.getByLabel('Seleccionar ART-1', { exact: true }).check();
  await batchDlg.getByText('1 de 2 seleccionados', { exact: true }).waitFor();
  const beforeSelectedPrint = await page.evaluate(() => window.__printedIframes.length);
  await batchDlg.getByRole('button', { name: 'Imprimir etiquetas (2)', exact: true }).click();
  await page.waitForFunction((n) => window.__printedIframes.length > n, beforeSelectedPrint);
  const selectedHtml = await page.evaluate(() => window.__printedIframes.at(-1));
  assert.equal((selectedHtml.match(/class="label-cell"/g) || []).length, 2);
  assert.match(selectedHtml, /Código de barras ART-1/);
  assert.doesNotMatch(selectedHtml, /Código de barras ART-2/);

  // 3. Botón rápido "Imprimir solo ART-2" imprime solo las 3 copias de ART-2 sin marcar su casilla
  const beforeSoloPrint = await page.evaluate(() => window.__printedIframes.length);
  await batchDlg.getByRole('button', { name: 'Imprimir solo ART-2', exact: true }).click();
  await page.waitForFunction((n) => window.__printedIframes.length > n, beforeSoloPrint);
  const soloHtml = await page.evaluate(() => window.__printedIframes.at(-1));
  assert.equal((soloHtml.match(/class="label-cell"/g) || []).length, 3);
  assert.match(soloHtml, /Código de barras ART-2/);
  assert.doesNotMatch(soloHtml, /Código de barras ART-1/);
  await batchDlg.getByRole('button', { name: 'Cerrar', exact: true }).click();

  assert.deepEqual(errors, [], `Errores de página: ${errors.join('; ')}`);
});
