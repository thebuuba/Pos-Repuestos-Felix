import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { buildOperational } from '../scripts/build-operational.mjs';
import { migrateDatabase } from '../src/db/migrations.js';
import { createApp } from '../src/server.js';
import { temporaryPostgres } from './postgres.js';
import {
  analyzePurchaseDuplicates,
  computePaperInvoiceComparison,
  evaluatePurchaseDivision,
  evaluatePurchaseQuantity,
  purchaseLineAmounts,
  purchaseTotals,
} from '../frontend/src/data/operational-purchases.js';
import { buildRestockIntelligence } from '../frontend/src/data/restock-intelligence.js';

test('división de paquetes (/), multiplicación de cantidad (*), duplicados y ajuste exacto de factura en papel', () => {
  // 1. División exacta con "/"
  const gruesa = evaluatePurchaseDivision('1440/144');
  assert.equal(gruesa.isExpression, true);
  assert.equal(gruesa.error, undefined);
  assert.equal(gruesa.value, '10.00');
  assert.equal(gruesa.exactValue, '10.0000');

  const decena = evaluatePurchaseDivision('500/10');
  assert.equal(decena.value, '50.00');

  const docena = evaluatePurchaseDivision('1000/12');
  assert.equal(docena.exactValue, '83.3333');
  // 12 unidades a 83.3333 redondean exactamente a 1000.00 sin pérdida por flotantes
  assert.equal(purchaseLineAmounts('1000/12', '12').subtotal, '1000.00');

  const caja24 = evaluatePurchaseDivision('2400/24');
  assert.equal(caja24.value, '100.00');

  const divZero = evaluatePurchaseDivision('100/0');
  assert.ok(divZero.error, 'División por cero debe marcar error');

  // 2. Cantidad con "*" o "x"
  assert.equal(evaluatePurchaseQuantity('2*144').value, '288');
  assert.equal(evaluatePurchaseQuantity('3x12').value, '36');
  assert.equal(purchaseLineAmounts('1440/144', '1*144').subtotal, '1440.00');

  // 3. Detección de duplicados
  const dupAnalysis = analyzePurchaseDuplicates([
    { key: 'a', productId: 10, code: 'RAY-144', name: 'Rayos 144', quantity: '144', cost: '10.00' },
    { key: 'b', productId: 11, code: 'BUJ-1', name: 'Bujía', quantity: '5', cost: '50.00' },
    { key: 'c', productId: 10, code: 'RAY-144', name: 'Rayos 144', quantity: '22', cost: '10.00' },
  ]);
  assert.equal(dupAnalysis.groups.length, 1);
  assert.equal(dupAnalysis.groups[0].count, 2);
  assert.equal(dupAnalysis.groups[0].totalQuantity, 166);
  assert.equal(dupAnalysis.groups[0].allSameCost, true);
  assert.ok(dupAnalysis.byLineKey.has('a'));
  assert.ok(dupAnalysis.byLineKey.has('c'));
  assert.equal(dupAnalysis.byLineKey.has('b'), false);

  const diffCostDup = analyzePurchaseDuplicates([
    { key: 'a', productId: 10, code: 'RAY-144', name: 'Rayos 144', quantity: '10', cost: '10.00' },
    { key: 'c', productId: 10, code: 'RAY-144', name: 'Rayos 144', quantity: '10', cost: '12.00' },
  ]);
  assert.equal(diffCostDup.groups[0].allSameCost, false);

  // 4. Cuadre con factura física y ajuste al centavo exacto (incluso con cantidad != 1)
  const makePriced = (rows) => rows.map((r) => ({ ...r, ...purchaseLineAmounts(r.cost, r.quantity) }));
  const sampleLines = makePriced([
    { key: 'l1', name: 'Rayos', quantity: '12', cost: '83.3333' }, // 1000.00
    { key: 'l2', name: 'Bujía', quantity: '5', cost: '50.00' },     // 250.00
  ]);
  const sysTotal = purchaseTotals(sampleLines).total;
  assert.equal(sysTotal, '1250.00');

  const exactComp = computePaperInvoiceComparison(sampleLines, sysTotal, '1250.00');
  assert.equal(exactComp.status, 'exact');

  for (const paper of ['1250.37', '1249.73', '1250.01', '1249.99']) {
    const comp = computePaperInvoiceComparison(sampleLines, sysTotal, paper);
    assert.equal(comp.status, 'small-diff', `Esperado small-diff para ${paper}`);
    assert.ok(comp.adjustment, `Debe ofrecer ajuste exacto para ${paper}`);
    const updated = makePriced(
      sampleLines.map((l) => (l.key === comp.adjustment.lineKey ? { ...l, cost: comp.adjustment.newCostExact } : l)),
    );
    assert.equal(purchaseTotals(updated).total, paper, `El total ajustado debe coincidir exacto con ${paper}`);
  }

  const bigDiff = computePaperInvoiceComparison(sampleLines, sysTotal, '1600.00');
  assert.equal(bigDiff.status, 'large-diff');
  assert.equal(bigDiff.adjustment, null, 'Diferencia grande no debe autoajustarse');
});

test('inteligencia de reposición: combina mínimo manual y rotación 30d e ignora saldos CXC-NETPOS', () => {
  const now = new Date('2026-11-29T16:00:00Z');
  const products = [
    // Alta rotación (60 uds en 30d => 2/día => min sugerido 14), stock 8 > min manual 2 pero <= min sugerido 14
    { id: 1, code: 'BUJ-FAST', name: 'Bujía Rápida', stock: 8, minStock: 2, notifyMinStock: true, cost: 80, active: true },
    // Sin rotación pero bajo mínimo manual del dueño (stock 3 <= min 5)
    { id: 2, code: 'RET-MAN', name: 'Retén Manual', stock: 3, minStock: 5, notifyMinStock: true, cost: 120, active: true },
    // Stock 0 con mínimo manual 0 y sin ventas => agotado pero sin urgencia de demanda
    { id: 3, code: 'CERO-LENTO', name: 'Pieza Sin Rotación', stock: 0, minStock: 0, notifyMinStock: true, cost: 50, active: true },
    // Silenciado explícitamente por el dueño
    { id: 4, code: 'SIL-1', name: 'Silenciado', stock: 1, minStock: 10, notifyMinStock: false, cost: 40, active: true },
    // Placeholder financiero inactivo
    { id: 7694, code: 'SALDO-NETPOS', name: 'Saldo migrado', stock: 0, minStock: 0, notifyMinStock: false, cost: 0, active: false },
  ];
  const sales = [
    {
      id: 100,
      status: 'activa',
      date: '2026-11-20',
      lines: [{ productId: 1, code: 'BUJ-FAST', quantity: 60 }],
    },
    // Venta financiera CXC-NETPOS reciente NO debe sumar rotación al catálogo real
    {
      id: 101,
      status: 'activa',
      date: '2026-11-25',
      lines: [
        { productId: 3, code: 'CXC-NETPOS', quantity: 99 },
        { productId: 7694, code: 'CXC-NETPOS', quantity: 1 },
      ],
    },
  ];

  const report = buildRestockIntelligence({ products, sales, now });
  const fast = report.byProductId.get(1);
  assert.equal(fast.sold30, 60);
  assert.equal(fast.suggestedMin, 14);
  assert.equal(fast.effectiveMin, 14);
  assert.equal(fast.shouldReorder, true);
  assert.equal(fast.suggestUpdateMin, true);
  assert.equal(fast.recommendedOrderQty, 20); // target 14d (28) - stock 8

  const manual = report.byProductId.get(2);
  assert.equal(manual.effectiveMin, 5);
  assert.equal(manual.shouldReorder, true);
  assert.equal(manual.bucket, 'manual');

  const slowZero = report.byProductId.get(3);
  assert.equal(slowZero.sold30, 0, 'CXC-NETPOS nunca debe sumar ventas de rotación');
  assert.equal(slowZero.suggestedMin, null);

  // Silenciado no entra a la lista activa de compras recomendadas, pero sí conserva su dato en byProductId
  assert.equal(report.recommendations.some((r) => r.product.id === 4), false);
  assert.ok(report.byProductId.has(4));
  // BUJ-FAST debe quedar entre urgentes por días de cobertura (4 días <= 7)
  assert.ok(report.counts.urgent >= 1);
});

let database, pool, assets, server, origin, browser, databaseId, supplierId;

before(async () => {
  database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  try { await migrateDatabase(admin); } finally { await admin.end(); }
  pool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  assets = await mkdtemp(path.join(tmpdir(), 'felix-compras-v1235-'));
  await buildOperational(assets);
  server = await createApp(pool, { assetsDirectory: pathToFileURL(assets + path.sep) });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  origin = 'http://127.0.0.1:' + server.address().port;
  databaseId = (await (await fetch(origin + '/api/state')).json()).databaseId;

  const formula = await write('formulas', {
    nombre: 'Importadora Fórmula (1.12 / 13% / 15%)',
    factorCosto: '1.12',
    recargo2: '13',
    recargo1: '15',
    recargo3: '0',
  });
  supplierId = (await write('suplidores', {
    nombre: 'Importadora Repuestos RD',
    rnc: '131555666',
    diasCredito: 30,
    formulaId: formula.result.id,
  })).result.id;

  browser = await chromium.launch({ channel: 'msedge', headless: true });
});

after(async () => {
  await browser?.close();
  if (server) await new Promise((done) => server.close(done));
  await pool?.end();
  await database?.stop();
  if (assets) {
    assert.equal(path.dirname(path.resolve(assets)), path.resolve(tmpdir()));
    assert.ok(path.basename(assets).startsWith('felix-compras-v1235-'));
    await rm(assets, { recursive: true, force: true });
  }
});

async function write(resource, payload, method = 'POST') {
  const response = await fetch(origin + '/api/' + resource, {
    method,
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ ...payload, databaseId }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

test('E2E Compras e Inventario v1.2.35: escritura directa, división /, scroll >3, Sug sin solape, duplicados+combinar, filtro en lista, flechas ↑↓, cuadre factura papel y reposición inteligente', { timeout: 120000 }, async (t) => {
  // Crear productos de prueba
  const pRayos = await write('productos', {
    codigo: 'RAYOS-144',
    referencia: 'GRUESA-144',
    nombre: 'Rayos rin 18 (gruesa 144 uds)',
    marca: 'Osaka',
    categoria: 'Ruedas',
    costo: '11.2000',
    precio1: '25.0000',
    precio2: '20.0000',
    precio3: '20.0000',
    stock: '20',
    stockMinimo: '10',
  });
  const pFast = await write('productos', {
    codigo: 'BUJ-VEL',
    referencia: 'CR7-FAST',
    nombre: 'Bujía Alta Rotación',
    marca: 'NGK',
    categoria: 'Encendido',
    costo: '75.0000',
    precio1: '150.0000',
    precio2: '130.0000',
    precio3: '130.0000',
    stock: '45',
    stockMinimo: '2',
  });
  await write('productos', {
    codigo: 'CAD-428',
    referencia: 'CH-428H',
    nombre: 'Cadena reforzada 428H',
    marca: 'DID',
    categoria: 'Transmisión',
    costo: '250.0000',
    precio1: '500.0000',
    precio2: '450.0000',
    precio3: '450.0000',
    stock: '12',
    stockMinimo: '4',
  });
  await write('productos', {
    codigo: 'ACE-20W50',
    referencia: 'OIL-2050',
    nombre: 'Aceite 4T 20W-50 litro',
    marca: 'Motul',
    categoria: 'Lubricantes',
    costo: '310.0000',
    precio1: '450.0000',
    precio2: '420.0000',
    precio3: '420.0000',
    stock: '18',
    stockMinimo: '6',
  });
  await write('productos', {
    codigo: 'FIL-AIR',
    referencia: 'FLT-150',
    nombre: 'Filtro de aire CG-150',
    marca: 'Honda',
    categoria: 'Motor',
    costo: '95.0000',
    precio1: '200.0000',
    precio2: '170.0000',
    precio3: '170.0000',
    stock: '15',
    stockMinimo: '4',
  });

  // Abrir caja y registrar una venta real de 40 unidades de BUJ-VEL para activar inteligencia por rotación
  // (stock baja de 45 -> 5, 40 uds en 30d => ~1.33/día => mín. sugerido 10 > mín. manual 2)
  const openedCash = await write('caja/abrir', { monto: '0' });
  const stateBeforeSale = (await (await fetch(origin + '/api/state')).json()).state;
  const contadoClient = stateBeforeSale.clientes.find((c) => c.esContado);
  const fastProdSnap = stateBeforeSale.productos.find((p) => p.id === pFast.result.id);
  await write('ventas', {
    cajaId: openedCash.result.id,
    clienteId: contadoClient.id,
    tipoComprobante: 'B02',
    condicion: 'Contado',
    metodoPago: 'efectivo',
    items: [{
      productoId: fastProdSnap.id,
      versionProducto: fastProdSnap.version,
      cantidad: '40',
      nivelPrecio: 'precio1',
    }],
  });

  const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(origin + '/compras');
  const main = page.getByRole('main');
  await main.getByRole('combobox', { name: 'Suplidor', exact: true }).waitFor();

  // Seleccionar suplidor y número de factura
  await main.getByRole('combobox', { name: 'Suplidor', exact: true }).click();
  await page.getByRole('option', { name: 'Importadora Repuestos RD' }).click();
  await main.getByLabel('No. factura del suplidor').fill('FAC-V1235-01');

  // 1. Escritura directa sin clicar el buscador de piezas (y sin robar hacia Ventas)
  await page.locator('h1').click();
  await page.keyboard.type('RAYOS');
  const codeInput = main.getByLabel('Código', { exact: true });
  assert.equal(await codeInput.inputValue(), 'RAYOS', 'Teclear fuera de inputs en Compras debe escribir en el buscador de piezas');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Código');
  await main.getByRole('option').filter({ hasText: 'RAYOS-144' }).waitFor();
  await codeInput.press('Enter');
  assert.equal(await codeInput.inputValue(), 'RAYOS-144');

  // 2. División de paquete con "/" en P/Lista (1440/144 => 10.00 => Costo 11.20) y cantidad con "*" (1*144 => 144)
  const qtyInput = main.getByLabel('Cantidad', { exact: true });
  await qtyInput.fill('1*144');
  await main.getByText(/Paquete:\s*1\s*×\s*144\s*=\s*144\s*uds\./).waitFor();
  await qtyInput.press('Enter');
  assert.equal(await qtyInput.inputValue(), '144');

  const listInput = main.getByLabel('Precio de lista', { exact: true });
  await listInput.fill('1440/144');
  await main.getByText(/P\/Lista c\/u:\s*1440\s*÷\s*144\s*=\s*RD\$\s*10\.00/).waitFor();
  assert.equal(await main.getByLabel('Costo unitario', { exact: true }).inputValue(), '11.2');
  await listInput.press('Enter');
  assert.equal(await listInput.inputValue(), '1440/144');
  await page.keyboard.press('Enter');

  assert.equal(await main.locator('table.purchase-lines-table tbody tr').count(), 1);
  assert.equal(await main.getByLabel('Cantidad de la línea').first().inputValue(), '144');
  assert.equal(await main.getByLabel('P/Lista de la línea').first().inputValue(), '1440/144');
  assert.equal(await main.getByLabel('Costo de la línea').first().inputValue(), '11.20');

  // 3. Detección de duplicados + advertencia en barra y tabla + botón Combinar
  await codeInput.fill('RAYOS-144');
  await codeInput.press('Enter');
  await main.getByText(/Ya en esta compra \(1 vez · 144 uds\.\)/).waitFor();
  await qtyInput.fill('10');
  await main.getByRole('button', { name: 'Agregar', exact: true }).click();
  assert.equal(await main.locator('table.purchase-lines-table tbody tr').count(), 2);
  await main.getByRole('button', { name: /Duplicados \(1\)/ }).waitFor();
  await main.getByText(/Duplicado ×2 · 154 uds\./).first().waitFor();
  await main.getByText(/pueden afectar el cuadre exacto contra la factura física/i).waitFor();

  // Combinar los duplicados en 1 clic -> 1 línea con 154 uds
  await main.getByRole('button', { name: 'Combinar' }).first().click();
  assert.equal(await main.locator('table.purchase-lines-table tbody tr').count(), 1);
  assert.equal(await main.getByLabel('Cantidad de la línea').first().inputValue(), '154');
  assert.equal(await main.getByRole('button', { name: /Duplicados/ }).count(), 0);

  // 4. Agregar 3 artículos más (total 4 líneas) -> activa scroll interno y conserva geometría de Sug. sin solape
  for (const [code, qty] of [['CAD-428', '2'], ['ACE-20W50', '3'], ['FIL-AIR', '4']]) {
    await codeInput.fill(code);
    await codeInput.press('Enter');
    await qtyInput.fill(qty);
    await main.getByRole('button', { name: 'Agregar', exact: true }).click();
  }
  assert.equal(await main.locator('table.purchase-lines-table tbody tr').count(), 4);

  const scrollAndSugMetrics = await page.evaluate(() => {
    const scrollBox = document.querySelector('.purchase-lines-scroll');
    const scStyle = getComputedStyle(scrollBox);
    const sugBtn = document.querySelector('.purchase-price-suggestion');
    const p2Input = document.querySelector('input[aria-label="P/Mayor"]');
    const costInput = document.querySelector('input[aria-label="Costo de la línea"]');
    const sugRect = sugBtn.getBoundingClientRect();
    const p2Rect = p2Input.getBoundingClientRect();
    const costRect = costInput.getBoundingClientRect();
    return {
      scrollableAttr: scrollBox.getAttribute('data-scrollable'),
      overflowY: scStyle.overflowY,
      maxHeightPx: parseFloat(scStyle.maxHeight),
      scrollHeight: scrollBox.scrollHeight,
      clientHeight: scrollBox.clientHeight,
      scrollTop: scrollBox.scrollTop,
      atBottom: scrollBox.scrollTop > 0 && scrollBox.scrollTop + scrollBox.clientHeight >= scrollBox.scrollHeight - 2,
      sugClipped: sugBtn.scrollWidth > sugBtn.clientWidth + 1,
      sugOverlap: sugRect.bottom > p2Rect.top + 0.5,
      baselineDelta: Math.abs(costRect.top - p2Rect.top),
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  assert.equal(scrollAndSugMetrics.scrollableAttr, 'true', 'Con 4 artículos debe activar scroll interno');
  assert.equal(scrollAndSugMetrics.overflowY, 'auto');
  assert.ok(scrollAndSugMetrics.maxHeightPx > 180 && scrollAndSugMetrics.maxHeightPx <= 300, `Altura compacta (~3 filas): ${scrollAndSugMetrics.maxHeightPx}`);
  assert.ok(scrollAndSugMetrics.scrollHeight > scrollAndSugMetrics.clientHeight, `Con 4 artículos debe existir scroll interno real (${scrollAndSugMetrics.scrollHeight} > ${scrollAndSugMetrics.clientHeight})`);
  assert.equal(scrollAndSugMetrics.atBottom, true, `Al agregar el 4.º artículo el scroll debe bajar al final (scrollTop=${scrollAndSugMetrics.scrollTop}, client=${scrollAndSugMetrics.clientHeight}, total=${scrollAndSugMetrics.scrollHeight})`);
  // Comprobar también en monitor grande (1920x1080) que con 4 artículos sigue teniendo scroll interno
  await page.setViewportSize({ width: 1920, height: 1080 });
  const largeMetrics = await page.evaluate(() => {
    const scrollBox = document.querySelector('.purchase-lines-scroll');
    return {
      maxHeightPx: parseFloat(getComputedStyle(scrollBox).maxHeight),
      scrollHeight: scrollBox.scrollHeight,
      clientHeight: scrollBox.clientHeight,
    };
  });
  assert.ok(largeMetrics.maxHeightPx <= 300, `En 1920x1080 también debe quedar compacto (~3 filas): ${largeMetrics.maxHeightPx}`);
  assert.ok(largeMetrics.scrollHeight > largeMetrics.clientHeight, `En 1920x1080 con 4 artículos debe existir scroll interno (${largeMetrics.scrollHeight} > ${largeMetrics.clientHeight})`);
  await page.setViewportSize({ width: 1366, height: 768 });
  assert.equal(scrollAndSugMetrics.sugClipped, false, 'La sugerencia de precio no debe recortarse');
  assert.equal(scrollAndSugMetrics.sugOverlap, false, 'La sugerencia no debe tapar el campo de precio');
  assert.ok(scrollAndSugMetrics.baselineDelta <= 2, `Inputs deben quedar alineados: delta=${scrollAndSugMetrics.baselineDelta}`);
  assert.ok(scrollAndSugMetrics.pageOverflow <= 0, `Sin scroll horizontal global: ${scrollAndSugMetrics.pageOverflow}`);

  // 5. Buscador integrado al lado de "Artículo"
  const listSearch = main.getByLabel('Filtrar artículos en esta compra');
  await listSearch.fill('ACE-20W50');
  assert.equal(await main.locator('table.purchase-lines-table tbody tr').count(), 1);
  await main.getByText('1 de 4').waitFor();
  await main.getByRole('button', { name: 'Limpiar filtro de lista' }).click();
  assert.equal(await main.locator('table.purchase-lines-table tbody tr').count(), 4);

  // 6. Navegación por teclado con flechas ↑ / ↓ en la lista (fila y celdas)
  const firstRow = main.locator('table.purchase-lines-table tbody tr').nth(0);
  const secondRow = main.locator('table.purchase-lines-table tbody tr').nth(1);
  const thirdRow = main.locator('table.purchase-lines-table tbody tr').nth(2);
  await firstRow.locator('td.purchase-col-article').click();
  assert.equal(await firstRow.getAttribute('data-active-row'), 'true');
  await page.keyboard.press('ArrowDown');
  assert.equal(await secondRow.getAttribute('data-active-row'), 'true');
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Cantidad de la línea');
  const row2QtyBefore = await secondRow.getByLabel('Cantidad de la línea').inputValue();
  await page.keyboard.press('ArrowDown');
  assert.equal(await secondRow.getByLabel('Cantidad de la línea').inputValue(), row2QtyBefore, 'ArrowDown no debe alterar el número');
  assert.equal(await thirdRow.getAttribute('data-active-row'), 'true');

  // 7. Reposición inteligente en Compras ("Sugeridos" / "Por reponer"): guardar mínimo y agregar a la compra
  await main.getByRole('button', { name: /Sugeridos/ }).click();
  const restockDialog = page.getByRole('dialog');
  await restockDialog.getByText('Recomendados para comprar').waitFor();
  const fastItemCard = restockDialog.locator('li').filter({ hasText: 'BUJ-VEL' }).first();
  await fastItemCard.getByText(/Mín\. sug\.\s*10/).waitFor();
  await fastItemCard.getByRole('button', { name: /Guardar mín\.\s*10/ }).click();
  await fastItemCard.getByRole('button', { name: 'Agregar' }).click();
  await page.keyboard.press('Escape');
  await restockDialog.waitFor({ state: 'hidden' });
  assert.equal(await main.locator('table.purchase-lines-table tbody tr').count(), 5);

  // 8. Casilla "Total factura en papel (RD$)" + ajuste exacto de diferencia mínima + guardado real
  // Calcular el total actual desde la suma mostrada en el resumen y sumar +0.37
  const summaryTotalText = await main.locator('.purchase-summary-card').innerText();
  const totalMatch = /RD\$\s*([\d,]+)\s*(\.\d{2})/.exec(summaryTotalText);
  assert.ok(totalMatch, `No se encontró total en resumen: ${summaryTotalText}`);
  const currentTotalNum = Number(totalMatch[1].replace(/,/g, '') + totalMatch[2]);
  const targetPaperStr = (currentTotalNum + 0.37).toFixed(2);

  const paperInput = main.getByLabel('Total factura en papel (RD$)');
  await paperInput.fill(targetPaperStr);
  await main.getByText(/Faltan RD\$\s*0\.37 respecto al papel/).waitFor();
  await main.getByRole('button', { name: /Ajustar diferencia/ }).click();
  await main.getByText('Cuadrada exacta con la factura en papel').waitFor();

  await main.getByRole('button', { name: 'Subir factura al inventario' }).click();
  await main.getByRole('row').filter({ hasText: 'FAC-V1235-01' }).waitFor();

  // Verificar en /api/state que la compra se guardó con el monto exacto de la factura en papel y el mínimo inteligente persistió
  const afterState = (await (await fetch(origin + '/api/state')).json()).state;
  const savedPurchase = afterState.compras.find((c) => c.numero === 'FAC-V1235-01');
  assert.ok(savedPurchase, 'La compra debe existir en PostgreSQL');
  assert.equal(savedPurchase.total.toFixed(2), targetPaperStr, 'El total guardado debe coincidir exacto con la factura en papel');
  const savedFastProd = afterState.productos.find((p) => p.codigo === 'BUJ-VEL');
  assert.equal(savedFastProd.stockMinimo, 10, 'El mínimo sugerido guardado debe persistir en PostgreSQL');

  // 9. Verificar en Inventario que el formulario de producto muestra el mínimo inteligente sugerido
  await page.goto(origin + '/inventario');
  const invSearch = page.getByRole('textbox', { name: 'Buscar por código, nombre o marca' });
  await invSearch.fill('BUJ-VEL');
  const invRow = page.getByRole('row').filter({ hasText: 'BUJ-VEL' });
  await invRow.getByRole('button', { name: 'Editar' }).click();
  const sheet = page.getByRole('dialog');
  assert.equal(await sheet.getByLabel('Mínimo').inputValue(), '10');
  await sheet.getByText(/Mínimo inteligente sugerido:\s*10\s*uds\./).waitFor();
  await sheet.getByRole('button', { name: 'Cancelar' }).click();

  // 10. Confirmar que escribir en Compras NO contaminó el carrito de Ventas
  await page.goto(origin + '/ventas');
  await page.getByLabel('Código o nombre del producto', { exact: true }).waitFor();
  assert.equal(await page.getByRole('table').count(), 0, 'Escribir en Compras nunca debe agregar artículos al carrito de Ventas');

  assert.deepEqual(errors, []);
});
