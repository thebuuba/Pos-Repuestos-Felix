import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { computePaperInvoiceComparison, prorateCostsAcrossLines, purchaseOperation } from '../frontend/src/data/operational-purchases.js';
import { buildOperational } from '../scripts/build-operational.mjs';
import { migrateDatabase } from '../src/db/migrations.js';
import { DesktopEngine } from '../src/desktop/engine.js';
import { DesktopLedger } from '../src/desktop/ledger.js';
import { CURRENT_BACKUP_VERSION, exportBackup } from '../src/pos/relational-backup.js';
import { readSnapshot, writeOperation } from '../src/pos/store.js';
import { readSyncBootstrap, writeSyncOperation } from '../src/pos/sync-operations.js';
import { createApp } from '../src/server.js';
import { temporaryPostgres } from './postgres.js';

test('prorateCostsAcrossLines y computePaperInvoiceComparison manejan diferencias grandes positivas y negativas sin límite', () => {
  const lines = [
    { key: 'a', code: 'A1', name: 'Pieza A', quantity: '2', cost: '1000.00', units: 200n, cents: 200000n },
    { key: 'b', code: 'B1', name: 'Pieza B', quantity: '1', cost: '500.00', units: 100n, cents: 50000n },
  ];

  // Diferencia grande negativa (descuento Black Friday de -RD$ 375.00 sobre RD$ 2,500.00 -> RD$ 2,125.00)
  const largeNeg = computePaperInvoiceComparison(lines, '2500.00', '2125.00');
  assert.equal(largeNeg.active, true);
  assert.equal(largeNeg.status, 'large-diff');
  assert.equal(largeNeg.diffCents, -37500n);
  assert.equal(largeNeg.signedDiffMoney, '-375.00');

  const proratedNeg = prorateCostsAcrossLines(lines, largeNeg.paperCents);
  assert.ok(proratedNeg);
  assert.equal(proratedNeg.appliedCents, 212500n);
  assert.equal(proratedNeg.residualCents, 0n);

  // Diferencia grande positiva (+RD$ 410.07 -> RD$ 2,910.07)
  const largePos = computePaperInvoiceComparison(lines, '2500.00', '2910.07');
  assert.equal(largePos.diffCents, 41007n);
  const proratedPos = prorateCostsAcrossLines(lines, largePos.paperCents);
  assert.ok(proratedPos);
  assert.equal(proratedPos.appliedCents, 291007n);
  assert.equal(proratedPos.residualCents, 0n);

  const payload = purchaseOperation({
    databaseId: randomUUID(),
    supplierId: 1,
    supplierInvoice: 'BF-001',
    condition: 'credito',
    adjustment: '-375.00',
    adjustmentNote: 'Black Friday 15%',
    lines: [{ productId: 1, productVersion: 1, code: 'A1', name: 'Pieza A', quantity: '2', cost: '1000.00', prices: { p1: '1500', p2: '1300', p3: '1300' } }],
  }).payload;
  assert.equal(payload.ajuste, '-375.00');
  assert.equal(payload.notaAjuste, 'Black Friday 15%');
});

test('E2E Compras: ajuste Black Friday sin límite, prorrateo en costos, Enter=Tab, respaldo v14/v15, Desktop offline sync y Ventas Nueva venta enfocada', { timeout: 150_000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'felix-purchase-adj-v1246-'));
  const desktopDir = await mkdtemp(path.join(tmpdir(), 'felix-purchase-adj-desk-'));
  const database = await temporaryPostgres();
  let server, pool, browser, deskEngine;
  t.after(async () => {
    await browser?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    await deskEngine?.pool?.end().catch(() => {});
    deskEngine?.ledger?.close();
    await pool?.end();
    await database.stop();
    await rm(directory, { recursive: true, force: true });
    await rm(desktopDir, { recursive: true, force: true });
  });

  const admin = new pg.Pool({ connectionString: database.connectionString });
  try { await migrateDatabase(admin); } finally { await admin.end(); }
  await buildOperational(directory);

  pool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  server = await createApp(pool, { assetsDirectory: pathToFileURL(directory + path.sep) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  const snap0 = await readSnapshot(pool, 'Test');
  const dbId = snap0.databaseId;
  const actor = { id: randomUUID(), name: 'felix', role: 'dueno' };
  const write = (method, urlPath, body) => writeOperation(pool, method, urlPath, body, randomUUID(), 'Test', actor);

  await write('POST', '/api/caja/abrir', { databaseId: dbId, monto: 2000 });
  const creditCustRes = await write('POST', '/api/clientes', {
    databaseId: dbId, nombre: 'Taller Crédito Descuento', rnc: '131000222', limiteCredito: 50000,
  });
  const supRes = await write('POST', '/api/suplidores', { databaseId: dbId, nombre: 'Suplidor Black Friday SRL', diasCredito: 15 });
  const p1 = await write('POST', '/api/productos', {
    databaseId: dbId, codigo: 'BF-P1', nombre: 'Kit Pistón AX100',
    stock: 2, minimo: 1, costo: 1000, precio1: 1500, precio2: 1350, precio3: 1350, itbis: false,
  });
  await write('POST', '/api/productos', {
    databaseId: dbId, codigo: 'BF-P2', nombre: 'Bujía Iridium Racing',
    stock: 4, minimo: 1, costo: 500, precio1: 750, precio2: 650, precio3: 650, itbis: false,
  });

  // Abrir Desktop engine/ledger con la base actual
  const ledger = new DesktopLedger(desktopDir);
  deskEngine = new DesktopEngine(ledger);
  await deskEngine.adopt(await readSyncBootstrap(pool, 'Test', undefined, CURRENT_BACKUP_VERSION));

  const evidence = path.resolve('dist/verification/purchase-adjust-v1246');
  await mkdir(evidence, { recursive: true });

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 }, locale: 'es-DO' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));

  await page.goto(origin + '/compras');
  await page.getByRole('heading', { name: 'Subir factura de compra', exact: true }).waitFor();

  // 1. Seleccionar suplidor -> Enter recorre No. Fact. -> Fecha -> Condición -> Vencimiento -> Buscar pieza
  await page.getByRole('combobox', { name: 'Suplidor', exact: true }).click();
  await page.getByRole('option', { name: 'Suplidor Black Friday SRL' }).click();
  await page.waitForFunction(() => document.activeElement?.id === 'purchase-invoice');
  await page.keyboard.type('BF-2026-01');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.id === 'purchase-date');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Condición');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.id === 'purchase-due-date');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Código');

  // Agregar primer artículo: 2 x 1000 = RD$ 2,000.00
  const codeInput = page.getByLabel('Código', { exact: true });
  await codeInput.fill('BF-P1');
  await page.keyboard.press('Enter');
  await page.keyboard.type('2');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.getByRole('cell', { name: /Kit Pistón AX100/ }).waitFor();

  // 1b. Salir a Inventario y volver a Compras -> el borrador sigue intacto (suplidor, No. Fact., líneas)
  await page.getByRole('link', { name: 'Inventario' }).click();
  await page.getByRole('heading', { name: 'Catálogo de artículos e inventario' }).waitFor();
  await page.getByRole('link', { name: 'Compras' }).click();
  await page.getByRole('heading', { name: 'Subir factura de compra', exact: true }).waitFor();
  assert.equal(await page.getByLabel('No. factura del suplidor').inputValue(), 'BF-2026-01');
  await page.getByRole('cell', { name: /Kit Pistón AX100/ }).waitFor();

  // 1c. Buscar BF-P2 -> botón "Editar producto" aparece al lado derecho y permite cambiar el código ahí mismo
  const codeInputBack = page.getByLabel('Código', { exact: true });
  await codeInputBack.fill('BF-P2');
  await page.keyboard.press('Enter');
  const editProductBtn = page.getByRole('button', { name: 'Editar producto', exact: true });
  await editProductBtn.waitFor();
  await page.screenshot({ path: path.join(evidence, 'purchase-edit-product-btn-1366-light.png') });
  await editProductBtn.click();
  const editSheet = page.getByRole('dialog');
  await editSheet.getByRole('heading', { name: 'Editar artículo' }).waitFor();
  await editSheet.getByLabel('Código', { exact: true }).fill('BF-P2-NEW');
  await editSheet.getByRole('button', { name: 'Guardar cambios' }).click();
  await editSheet.waitFor({ state: 'hidden' });
  assert.equal(await codeInputBack.inputValue(), 'BF-P2-NEW');
  await page.getByRole('button', { name: 'Agregar', exact: true }).click();
  await page.getByRole('cell', { name: /Bujía Iridium Racing.*BF-P2-NEW/ }).waitFor();

  // 2. Descuento grande de Black Friday en factura física: papel dice RD$ 1,850.00 (diferencia -650.00)
  const paperInput = page.getByLabel('Total factura en papel (RD$)');
  await paperInput.fill('1850.00');
  await page.getByText(/Sobran RD\$\s*650\.00 respecto al papel/).waitFor();
  await page.getByRole('button', { name: /Ajustar diferencia \(-650\.00\)/ }).click();
  await page.getByText('Cuadrada exacta con la factura en papel').waitFor();
  await page.getByLabel('Motivo del ajuste o descuento').fill('Black Friday');
  await page.screenshot({ path: path.join(evidence, 'purchase-black-friday-1366-light.png') });

  await page.getByRole('button', { name: 'Subir factura al inventario' }).click();
  await page.getByRole('row').filter({ hasText: 'BF-2026-01' }).waitFor();

  // Verificar que los costos del catálogo NO se dañaron (BF-P1 sigue en RD$ 1,000),
  // pero la compra y Cuentas x pagar guardaron Subtotal 2,500, Ajuste -650, Total 1,850!
  const snapAfter = await readSnapshot(pool, 'Test');
  const prod1 = snapAfter.state.productos.find((p) => p.codigo === 'BF-P1');
  assert.equal(prod1.costo, 1000, 'El ajuste global no debe sobrescribir el costo regular de catálogo');
  const savedBuy = snapAfter.state.compras.find((c) => c.numero === 'BF-2026-01');
  assert.equal(savedBuy.subtotal, 2500);
  assert.equal(savedBuy.ajuste, -650);
  assert.equal(savedBuy.notaAjuste, 'Black Friday');
  assert.equal(savedBuy.total, 1850);
  assert.equal(snapAfter.state.suplidores.find((s) => s.id === supRes.result.id).deuda, 1850);

  // Abrir factura guardada y confirmar desglose Subtotal / Ajuste / Total
  await page.getByRole('row').filter({ hasText: 'BF-2026-01' }).click();
  const invDialog = page.getByRole('dialog');
  await invDialog.getByText(/Ajuste \(Black Friday\)/).waitFor();
  assert.match(await invDialog.innerText(), /1,850\.00/);
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(evidence, 'purchase-invoice-dialog-1366-light.png') });
  await invDialog.getByRole('button', { name: 'Cerrar' }).click();
  await invDialog.waitFor({ state: 'hidden' });

  // Verificar en Cuentas x pagar que el Monto y Balance de BF-2026-01 son RD$ 1,850.00 (con descuento, NO 2,500)
  await page.getByRole('link', { name: 'Cuentas x pagar' }).click();
  await page.getByRole('heading', { name: 'Cuentas x pagar' }).waitFor();
  const payableRow = page.getByRole('row').filter({ hasText: 'BF-2026-01' });
  await payableRow.waitFor();
  const payableRowText = await payableRow.innerText();
  assert.match(payableRowText, /RD\$\s*1,850\.00/);
  assert.match(payableRowText, /Incl\. desc\. −RD\$\s*650\.00/);
  assert.doesNotMatch(payableRowText, /RD\$\s*2,500\.00/);
  await page.screenshot({ path: path.join(evidence, 'payables-discounted-1366-light.png') });
  await page.getByRole('link', { name: 'Compras' }).click();
  await page.getByRole('heading', { name: 'Subir factura de compra', exact: true }).waitFor();

  // 3. Probar "Repartir diferencia en los costos" para ajuste positivo (+RD$ 250 sobre RD$ 500 -> RD$ 750)
  await page.getByRole('combobox', { name: 'Suplidor', exact: true }).click();
  await page.getByRole('option', { name: 'Suplidor Black Friday SRL' }).click();
  await page.getByLabel('No. factura del suplidor').fill('BF-PRORATE-02');
  await page.getByLabel('Código', { exact: true }).fill('BF-P2-NEW');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.getByLabel('Total factura en papel (RD$)').fill('750.00');
  await page.getByRole('button', { name: 'Repartir diferencia en los costos' }).click();
  await page.getByText('Cuadrada exacta con la factura en papel').waitFor();
  await page.getByRole('button', { name: 'Subir factura al inventario' }).click();
  await page.getByRole('row').filter({ hasText: 'BF-PRORATE-02' }).waitFor();

  const snapAfterProrate = await readSnapshot(pool, 'Test');
  assert.equal(snapAfterProrate.state.productos.find((p) => p.codigo === 'BF-P2-NEW').costo, 750);

  // 4. Desktop offline sync con ajuste de compra + respaldo v14 y v15 compatible hacia atrás
  await deskEngine.adopt(await readSyncBootstrap(pool, 'Test', undefined, CURRENT_BACKUP_VERSION));
  const deskBuyRes = await deskEngine.write('POST', '/api/compras', {
    databaseId: dbId,
    suplidorId: supRes.result.id,
    numero: 'OFF-ADJ-03',
    condicion: 'Credito',
    ajuste: '-120.00',
    notaAjuste: 'Descuento especial offline',
    items: [{
      productoId: p1.result.id,
      versionProducto: prod1.version,
      codigo: 'BF-P1',
      nombre: 'Kit Pistón AX100',
      cantidad: '1',
      costo: '1000.0000',
      precio1: '1500.0000',
      precio2: '1350.0000',
      precio3: '1350.0000',
    }],
  }, randomUUID(), actor);
  assert.equal(deskBuyRes.state.compras.find((c) => c.numero === 'OFF-ADJ-03').total, 880);
  const pending = deskEngine.status().pending;
  assert.equal(pending, 1);
  // Sincronizar esa operación offline al PostgreSQL remoto (v15)
  const syncRemote = (urlPath, opts) => (
    urlPath === '/api/sync/bootstrap'
      ? readSyncBootstrap(pool, 'Test', undefined, CURRENT_BACKUP_VERSION)
      : writeSyncOperation(pool, opts.body, 'Test', actor, {
          receiptOnly: Boolean(opts.receiptOnly),
          backupVersion: CURRENT_BACKUP_VERSION,
        })
  );
  await deskEngine.synchronize(syncRemote, actor);
  assert.equal(deskEngine.status().pending, 0);
  const snapSynced = await readSnapshot(pool, 'Test');
  const syncedBuy = snapSynced.state.compras.find((c) => c.numero === 'OFF-ADJ-03');
  assert.equal(syncedBuy.ajuste, -120);
  assert.equal(syncedBuy.notaAjuste, 'Descuento especial offline');
  assert.equal(syncedBuy.total, 880);

  // Exportar respaldo actual (v16) y restaurarlo limpiamente
  const client = await pool.connect();
  let backup15;
  try {
    backup15 = await exportBackup(client, CURRENT_BACKUP_VERSION);
  } finally {
    client.release();
  }
  assert.equal(backup15.version, CURRENT_BACKUP_VERSION);
  assert.equal(backup15.tables.compras.find((c) => c.numero === 'BF-2026-01').ajuste, '-650.00');
  const preRestoreSnap = await readSnapshot(pool, 'Test');
  await write('POST', '/api/restore', { databaseId: dbId, revision: preRestoreSnap.revision, backup: backup15 });

  // 5. En Ventas: al registrar una venta, "Nueva venta" está enfocado por defecto (y no Imprimir)
  await page.goto(origin + '/ventas');
  await page.getByLabel('Código o nombre del producto').fill('BF-P1');
  await page.keyboard.press('Enter');
  await page.locator('.sale-cart tbody tr').waitFor();
  await page.getByLabel('Monto recibido', { exact: true }).fill('2000');
  await page.getByRole('button', { name: /Registrar venta/i }).click();
  const receiptDialog = page.getByRole('dialog');
  await receiptDialog.getByRole('heading', { name: 'Venta registrada' }).waitFor();
  assert.equal(
    await receiptDialog.getByRole('button', { name: /Nueva venta/ }).evaluate((el) => el === document.activeElement),
    true,
    'El botón Nueva venta debe quedar enfocado por defecto al cobrar',
  );
  await receiptDialog.getByRole('button', { name: /Nueva venta/ }).press('Enter');
  await receiptDialog.waitFor({ state: 'hidden' });

  // 6. En Ventas a crédito con descuento: escribir 250 y pulsar RD$ (y repetir RD$) NO borra el monto,
  //    y la deuda en Cuentas x cobrar + Clientes refleja el total CON descuento (1,500 - 250 = 1,250)
  await page.getByLabel('Código o nombre del producto').fill('BF-P1');
  await page.keyboard.press('Enter');
  await page.locator('.sale-cart tbody tr').waitFor();
  await page.getByRole('combobox', { name: 'Cliente' }).click();
  await page.getByRole('option', { name: /Taller Crédito Descuento/ }).click();
  await page.getByRole('combobox', { name: 'Condición' }).click();
  await page.getByRole('option', { name: /Crédito/ }).click();
  const customDiscount = page.getByLabel('Descuento personalizado');
  await customDiscount.fill('250');
  await page.getByRole('button', { name: 'Descuento en pesos', exact: true }).click();
  assert.equal(await customDiscount.inputValue(), '250', 'Cambiar a modo RD$ debe conservar el monto escrito');
  await page.getByRole('button', { name: 'Descuento en pesos', exact: true }).click();
  assert.equal(await customDiscount.inputValue(), '250', 'Volver a pulsar RD$ no debe borrar el descuento');
  await page.getByRole('button', { name: /Registrar venta/i }).click();
  const creditReceipt = page.getByRole('dialog');
  await creditReceipt.getByRole('heading', { name: 'Venta registrada' }).waitFor();
  await creditReceipt.getByRole('button', { name: /Nueva venta/ }).press('Enter');
  await creditReceipt.waitFor({ state: 'hidden' });

  const snapAfterCreditSale = await readSnapshot(pool, 'Test');
  assert.equal(
    snapAfterCreditSale.state.clientes.find((c) => c.id === creditCustRes.result.id).deuda,
    1250,
    'La deuda del cliente debe ser el total con descuento (1,250) y nunca el bruto (1,500)',
  );
  await page.getByRole('link', { name: 'Cuentas x cobrar' }).click();
  await page.getByRole('heading', { name: 'Cuentas x cobrar' }).waitFor();
  const recRow = page.getByRole('row').filter({ hasText: 'Taller Crédito Descuento' });
  await recRow.waitFor();
  const recRowText = await recRow.innerText();
  assert.match(recRowText, /RD\$\s*1,250\.00/);
  assert.match(recRowText, /Incl\. desc\. −RD\$\s*250\.00/);
  assert.doesNotMatch(recRowText, /RD\$\s*1,500\.00/);

  assert.deepEqual(errors, []);
});
