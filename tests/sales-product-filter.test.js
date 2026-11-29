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
import {
  buildSalesProductLookup,
  matchSaleByQuery,
  summarizeMatchedSaleLines,
} from '../frontend/src/lib/sales-search.js';

test('unidad sales-search: busca por código, código compacto, alterno, referencia, nombre y resume unidades netas excluyendo anuladas y devueltas', () => {
  const products = [
    { id: 1, code: 'RF-1025', reference: 'CR8E', altCodes: ['75012345'] },
    { id: 2, code: 'CAD-428', reference: '428H', altCodes: [] },
  ];
  const lookup = buildSalesProductLookup(products);
  const sales = [
    {
      id: 1, number: 'F-000001', customerName: 'Cliente Contado', ncf: null, status: 'pagada',
      lines: [{ productId: 1, code: 'RF-1025', name: 'Bujía NGK', quantity: 3, returned: 1, subtotal: 600 }],
    },
    {
      id: 2, number: 'F-000002', customerName: 'Taller Primo', ncf: 'B0200000002', status: 'pagada',
      lines: [{ productId: 1, code: 'RF-1025', name: 'Bujía NGK', quantity: 2, returned: 0, subtotal: 400 }],
    },
    {
      id: 3, number: 'F-000003', customerName: 'Anulada', ncf: null, status: 'anulada',
      lines: [{ productId: 1, code: 'RF-1025', name: 'Bujía NGK', quantity: 5, returned: 0, subtotal: 1000 }],
    },
    {
      id: 4, number: 'F-000004', customerName: 'Otra Venta', ncf: null, status: 'pagada',
      lines: [{ productId: 2, code: 'CAD-428', name: 'Cadena Dorada', quantity: 1, returned: 0, subtotal: 500 }],
    },
  ];

  // Búsqueda por código compacto sin guión (rf1025)
  const matches = sales
    .map((sale) => ({ sale, ...matchSaleByQuery(sale, 'rf1025', lookup) }))
    .filter((m) => m.matched);
  assert.deepEqual(matches.map((m) => m.sale.id), [1, 2, 3]);
  const summary = summarizeMatchedSaleLines(matches);
  assert.equal(summary.matchedLineInvoices, 3);
  assert.equal(summary.activeInvoices, 2);
  assert.equal(summary.netUnits, 4); // (3 - 1) + 2, excluyendo anulada
  assert.equal(summary.netTotal, 800); // 400 + 400

  // Búsqueda por código alternativo (escáner de caja) y por referencia
  assert.equal(matchSaleByQuery(sales[0], '75012345', lookup).matched, true);
  assert.equal(matchSaleByQuery(sales[0], 'cr8e', lookup).matched, true);
  assert.equal(matchSaleByQuery(sales[3], 'cr8e', lookup).matched, false);
  // Búsqueda por nombre sin tildes
  assert.equal(matchSaleByQuery(sales[0], 'bujia ngk', lookup).matched, true);
});

let database, pool, assets, server, origin, browser, databaseId;

before(async () => {
  database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  try { await migrateDatabase(admin); } finally { await admin.end(); }
  pool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  assets = await mkdtemp(path.join(tmpdir(), 'felix-sales-filter-e2e-'));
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
    assert.ok(path.basename(assets).startsWith('felix-sales-filter-e2e-'));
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

test('E2E Reportes y Facturas recientes (F6): filtrar facturas vendidas por código del producto con resumen y línea coincidente', { timeout: 120_000 }, async (t) => {
  const p1 = (await apiWrite('productos', {
    codigo: 'BUJ-1025', referencia: 'CR8E', codigosAlternativos: ['777001'], nombre: 'Bujía NGK Especial',
    costo: '100.0000', precio1: '200.0000', precio2: '180.0000', precio3: '160.0000', stock: '20',
  })).result.id;
  const p2 = (await apiWrite('productos', {
    codigo: 'CAD-900', referencia: '428H', nombre: 'Cadena Reforzada',
    costo: '250.0000', precio1: '500.0000', precio2: '450.0000', precio3: '400.0000', stock: '20',
  })).result.id;

  const cash = await apiWrite('caja/abrir', { monto: '500' });
  const cajaId = cash.state.caja.session.id;
  const clienteId = cash.state.clientes[0].id;

  await apiWrite('ventas', {
    cajaId, clienteId, condicion: 'Contado', metodoPago: 'efectivo', tipoComprobante: 'B02',
    items: [{ productoId: p1, cantidad: '2', nivelPrecio: 'precio1' }],
  });
  await apiWrite('ventas', {
    cajaId, clienteId, condicion: 'Contado', metodoPago: 'efectivo', tipoComprobante: 'B02',
    items: [{ productoId: p2, cantidad: '1', nivelPrecio: 'precio1' }],
  });
  await apiWrite('ventas', {
    cajaId, clienteId, condicion: 'Contado', metodoPago: 'efectivo', tipoComprobante: 'B02',
    items: [{ productoId: p1, cantidad: '3', nivelPrecio: 'precio1' }],
  });

  const page = await browser.newPage({ viewport: { width: 1366, height: 800 } });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  // 1. Reportes -> Facturas del período: filtrar por código BUJ-1025
  await page.goto(origin + '/reportes');
  const repSearch = page.getByLabel('Buscar facturas', { exact: true });
  await repSearch.waitFor();
  const facturasSection = page.getByRole('heading', { name: 'Facturas del período', exact: true }).locator('xpath=ancestor::section');
  const invoiceRows = facturasSection.locator('tbody tr');
  assert.equal(await invoiceRows.count(), 3);

  await repSearch.fill('BUJ-1025');
  assert.equal(await invoiceRows.count(), 2);
  const summaryText = await page.locator('[data-testid="sales-product-filter-summary"]').innerText();
  assert.match(summaryText, /2 facturas/);
  assert.match(summaryText, /5 und\. vendidas/);
  assert.match(summaryText, /RD\$\s*1,000\.00/);
  assert.match(await invoiceRows.first().innerText(), /BUJ-1025 · Bujía NGK Especial × 3/);

  // También encuentra por código alternativo (777001)
  await repSearch.fill('777001');
  assert.equal(await invoiceRows.count(), 2);

  // 2. Facturas recientes (F6) desde Ventas: filtrar por código CAD-900
  await page.goto(origin + '/ventas');
  await page.getByLabel('Código o nombre del producto', { exact: true }).waitFor();
  await page.keyboard.press('F6');
  const histDialog = page.getByRole('dialog');
  await histDialog.getByText('Facturas recientes', { exact: true }).waitFor();
  const histSearch = histDialog.getByLabel('Buscar factura para reimprimir', { exact: true });
  await histSearch.fill('CAD-900');
  assert.match(await histDialog.innerText(), /CAD-900 · Cadena Reforzada × 1/);
  assert.doesNotMatch(await histDialog.innerText(), /Bujía NGK Especial/);

  assert.deepEqual(errors, [], `Errores de página: ${errors.join('; ')}`);
});
