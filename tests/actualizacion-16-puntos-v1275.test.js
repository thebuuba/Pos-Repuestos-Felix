import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import pg from 'pg';
import { buildOperational } from '../scripts/build-operational.mjs';
import { migrateDatabase } from '../src/db/migrations.js';
import { createApp } from '../src/server.js';
import { hostingConfig } from '../src/hosting.js';
import { readSnapshot, writeOperation } from '../src/pos/store.js';
import { openTestCash } from './fixtures/cash.js';
import { testAuthService } from './fixtures/supabase-auth.js';
import { temporaryPostgres } from './postgres.js';

const ownerActor = { id: 'owner-1275', name: 'Dueño Félix', role: 'dueno' };

const EVIDENCE_DIR = process.env.V1275_EVIDENCE_DIR || '';

async function assertNoOverflow(page, label) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `Desbordamiento horizontal en ${label}: ${overflow}px`);
}

test('E2E v1.2.75: verificación integral de los 16 puntos de actualización en navegador real', { timeout: 180_000 }, async (t) => {
  const assetsDir = await mkdtemp(path.join(tmpdir(), 'felix-v1275-'));
  await buildOperational(assetsDir);
  const db = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: db.connectionString });
  await migrateDatabase(admin);
  const pool = new pg.Pool({ connectionString: db.connectionString, options: '-c role=pos_app' });

  let server;
  let cashierServer;
  let browser;
  t.after(async () => {
    await browser?.close().catch(() => {});
    if (server) await new Promise((r) => server.close(r));
    if (cashierServer) await new Promise((r) => cashierServer.close(r));
    await pool.end().catch(() => {});
    await admin.end().catch(() => {});
    await db.stop().catch(() => {});
    await rm(assetsDir, { recursive: true, force: true }).catch(() => {});
  });

  if (EVIDENCE_DIR) await mkdir(EVIDENCE_DIR, { recursive: true });
  const shot = async (page, name) => {
    if (!EVIDENCE_DIR) return;
    await page.screenshot({ path: path.join(EVIDENCE_DIR, `${name}.png`), fullPage: false, animations: 'disabled' });
  };

  const write = async (method, urlPath, payload) => {
    const snap = await readSnapshot(pool, 'Prueba');
    return writeOperation(pool, method, urlPath, { databaseId: snap.databaseId, ...payload }, randomUUID(), 'Prueba', ownerActor);
  };

  const cajaId = await openTestCash(admin);

  // Sembrar cliente con tilde para #13, suplidor + fórmula para #8/#9/#11, artículos iniciales
  const formulaRes = await write('POST', '/api/formulas', {
    nombre: '01 IMPORTADORA',
    factorCosto: 0.85,
    recargo1: 30,
    recargo2: 20,
    recargo3: 20,
  });
  const formulaId = formulaRes.result.id;

  const supRes = await write('POST', '/api/suplidores', {
    nombre: '01 IMPORTADORA DEL CARIBE',
    rnc: '131000111',
    contacto: 'Carlos Méndez',
    tel: '809-555-2211',
    diasCredito: 30,
    formulaId,
  });
  const suplidorId = supRes.result.id;

  const custRes = await write('POST', '/api/clientes', {
    nombre: 'Taller Los Prímos',
    rnc: '101999888',
    tel: '809-555-4433',
  });
  const clienteId = custRes.result.id;

  const prod1 = (await write('POST', '/api/productos', {
    codigo: 'BUJ-001',
    referencia: 'NGK-7',
    nombre: 'Bujía Iridium C7',
    costo: '100.00',
    precio1: '200.00',
    precio2: '160.00',
    precio3: '120.00',
    stock: '10',
    stockMinimo: '2',
    gravado: true,
  })).result;

  const prod2 = (await write('POST', '/api/productos', {
    codigo: 'FIL-002',
    referencia: 'FLT-9',
    nombre: 'Filtro de Aceite Moto',
    costo: '150.00',
    precio1: '260.00',
    precio2: '220.00',
    precio3: '180.00',
    stock: '15',
    stockMinimo: '3',
    gravado: true,
  })).result;

  // Sembrar 10 artículos extra para scroll en Compras (#6)
  for (let i = 1; i <= 10; i++) {
    await write('POST', '/api/productos', {
      codigo: `EXT-${String(i).padStart(2, '0')}`,
      referencia: `RF-${i}`,
      nombre: `Repuesto Extra ${i}`,
      costo: '50.00',
      precio1: '90.00',
      precio2: '75.00',
      precio3: '60.00',
      stock: '20',
      stockMinimo: '2',
      gravado: true,
    });
  }

  // Sembrar factura a crédito en CxC (Taller Los Prímos) y compra a crédito en CxP (con fecha de hace 5 días)
  const snap1 = await readSnapshot(pool, 'Prueba');
  await writeOperation(pool, 'POST', '/api/ventas', {
    databaseId: snap1.databaseId,
    clienteId,
    condicion: 'Credito',
    tipoComprobante: 'B02',
    cajaId,
    metodoPago: 'credito',
    items: [{ productoId: prod1.id, cantidad: '2', nivelPrecio: 'precio1' }],
  }, randomUUID(), 'Prueba', ownerActor);

  const bizTodayParts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santo_Domingo' }).format(new Date()).split('-').map(Number);
  const fiveDaysAgo = new Date(Date.UTC(bizTodayParts[0], bizTodayParts[1] - 1, bizTodayParts[2] - 5)).toISOString().slice(0, 10);
  await write('POST', '/api/compras', {
    suplidorId,
    numero: 'FAC-PEND-5D',
    fecha: fiveDaysAgo,
    condicion: 'Credito',
    items: [{
      productoId: prod2.id,
      versionProducto: snap1.state.productos.find((p) => p.id === prod2.id).version,
      codigo: 'FIL-002',
      nombre: 'Filtro de Aceite Moto',
      cantidad: '2',
      costo: '150.00',
      precio1: '260.00',
      precio2: '220.00',
      precio3: '180.00',
    }],
  });

  // Levantar app en modo local dueño y navegador
  server = await createApp(pool, {
    assetsDirectory: pathToFileURL(assetsDir + path.sep),
    databaseLabel: 'Prueba',
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'es-DO', timezoneId: 'America/Santo_Domingo', reducedMotion: 'reduce' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console.error: ${m.text()}`); });

  // Activar PIN 4820 en Configuración (#3)
  await page.goto(`${origin}/configuracion`, { waitUntil: 'networkidle' });
  await page.getByRole('tab', { name: 'Facturación' }).click();
  await page.locator('#edit-pin-new').fill('4820');
  await page.locator('#edit-pin-confirm').fill('4820');
  await page.getByRole('button', { name: 'Activar PIN' }).click();
  await page.locator('[data-pin-status="active"]').waitFor();

  // ===== #5, #4 (search bar), #7, #10 (drag), #14 (cart ConfirmDialog Enter) en /ventas =====
  await page.goto(`${origin}/ventas`, { waitUntil: 'networkidle' });
  const search = page.locator('[data-sale-search]');
  await search.waitFor();

  // #5: columna derecha oculta inicialmente y columna izquierda expandida (~1100+ px en 1440)
  assert.equal(await page.locator('.sale-summary').count(), 0, '#5: Datos de factura oculto inicialmente');
  const leftWidth = await page.locator('.sale-items').evaluate((el) => el.getBoundingClientRect().width);
  assert.ok(leftWidth > 1050, `#5: columna izquierda debe ocupar todo el ancho (fue ${leftWidth}px)`);
  await shot(page, 'ventas-expandida-1440-light');

  // #4 en resultados de búsqueda de Ventas: Exist. | C Costo | May P/Mayor | Detalle
  await search.fill('Bujía Iridium');
  const dropBtn = page.locator('.sale-search-catalog button.sale-search-result').first();
  await dropBtn.waitFor();
  const dropText = await dropBtn.innerText();
  const iDisp = dropText.indexOf('disp.');
  const iCost = dropText.indexOf('C RD$');
  const iMay = dropText.indexOf('May RD$');
  const iDet = dropText.lastIndexOf('RD$');
  assert.ok(iDisp >= 0 && iCost > iDisp && iMay > iCost && iDet > iMay, `#4 búsqueda Ventas orden incorrecto: ${dropText}`);
  await dropBtn.click();

  // Con artículo agregado sigue oculta hasta pulsar Enter (#5)
  assert.equal(await page.locator('.sale-summary').count(), 0, '#5: sigue oculta hasta pulsar Enter');
  assert.ok(await page.locator('[data-sale-summary-trigger="true"]').isVisible());

  // Pulsar Enter -> aparece Datos de factura (#5)
  await page.keyboard.press('Enter');
  await page.locator('.sale-summary').waitFor({ state: 'visible' });
  await shot(page, 'ventas-resumen-enter-1440-light');

  // Escribir/enfocar búsqueda -> desaparece automáticamente (#5)
  await search.focus();
  await search.fill('FIL-002');
  await page.locator('.sale-summary').waitFor({ state: 'hidden' });
  await search.press('Enter');
  await page.keyboard.press('Enter');
  await page.locator('.sale-summary').waitFor({ state: 'visible' });

  // #7: Agregar cliente nuevo desde Ventas con Dirección opcional
  await page.locator('[data-sale-customer]').click();
  await page.getByRole('button', { name: /Agregar cliente/i }).click();
  const custDlg = page.getByRole('dialog');
  await custDlg.waitFor();
  await custDlg.getByLabel(/Nombre/i).fill('Cliente Con Dirección Test');
  const dirInput = custDlg.getByLabel(/Dirección/i);
  await dirInput.waitFor();
  await dirInput.fill('Av. 27 de Febrero #450');

  // #10: Arrastrar diálogo desde su cabecera y verificar desplazamiento
  await page.waitForTimeout(250);
  const dlgBox0 = await custDlg.boundingBox();
  await page.mouse.move(dlgBox0.x + 120, dlgBox0.y + 18);
  await page.mouse.down();
  await page.mouse.move(dlgBox0.x + 200, dlgBox0.y + 78, { steps: 6 });
  await page.mouse.up();
  const dlgBox1 = await custDlg.boundingBox();
  assert.ok(Math.abs((dlgBox1.x - dlgBox0.x) - 80) <= 15 && Math.abs((dlgBox1.y - dlgBox0.y) - 60) <= 15, `#10: diálogo debe moverse al arrastrar cabecera (${JSON.stringify({ dlgBox0, dlgBox1 })})`);

  await custDlg.getByRole('button', { name: /Guardar|Crear cliente/i }).click();
  await custDlg.waitFor({ state: 'hidden' });
  const snapCust = await (await fetch(`${origin}/api/state`)).json();
  const createdCust = snapCust.state.clientes.find((c) => c.nombre === 'Cliente Con Dirección Test');
  assert.equal(createdCust?.direccion, 'Av. 27 de Febrero #450', '#7: Dirección debe persistirse');

  // #14: Borrar fila del carrito abre ConfirmDialog y Enter confirma
  await page.locator('.sale-cart tbody tr').first().getByRole('button', { name: 'Eliminar', exact: true }).click();
  const confirmDel = page.getByRole('alertdialog');
  await confirmDel.waitFor({ state: 'visible' });
  await page.keyboard.press('Enter');
  await confirmDel.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.sale-cart tbody tr').count(), 1, '#14: Enter debe confirmar eliminación en carrito');

  // Volver a vaciar carrito con ConfirmDialog + Enter (#14)
  await page.getByRole('button', { name: 'Vaciar' }).click();
  await confirmDel.waitFor({ state: 'visible' });
  await page.keyboard.press('Enter');
  await confirmDel.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.sale-cart tbody tr').count(), 0);

  // ===== #4: Orden en Catálogo completo (F2) =====
  await page.keyboard.press('F2');
  const catDlg = page.getByRole('dialog');
  await catDlg.waitFor();
  const catHeaders = await catDlg.locator('.catalog-grid-header button, .catalog-grid-header > div').allInnerTexts();
  const cleanedCat = catHeaders.map((t) => t.replace(/\s+/g, ' ').trim());
  const cExist = cleanedCat.findIndex((t) => t.includes('Exist.'));
  assert.equal(cleanedCat[cExist + 1], 'P/Lista', `#4 Catálogo header: ${JSON.stringify(cleanedCat)}`);
  assert.equal(cleanedCat[cExist + 2], 'Costo');
  assert.equal(cleanedCat[cExist + 3], 'P/Mayor');
  assert.equal(cleanedCat[cExist + 4], 'Detalle');
  await shot(page, 'catalogo-orden-1440-light');
  await page.keyboard.press('Escape');

  // ===== #1, #3, #4 (tabla Inventario) y #15 (Enter secuencia en ProductFormSheet) en /inventario =====
  await page.goto(`${origin}/inventario`, { waitUntil: 'networkidle' });
  const invHeaders = await page.locator('thead th').allInnerTexts();
  const invClean = invHeaders.map((t) => t.replace(/\s+/g, ' ').trim());
  const iExist = invClean.indexOf('Existencia');
  assert.deepEqual(invClean.slice(iExist, iExist + 5), ['Existencia', 'P/Lista', 'Costo', 'P/Mayor', 'Detalle'], `#4 Inventario orden: ${JSON.stringify(invClean)}`);

  // #15: Nuevo artículo con Enter campo por campo: Código -> Nombre -> Referencia -> Existencia -> Mínimo -> Fórmula -> P/Lista -> Costo -> P/Mayor -> Detalle -> Guardar
  await page.getByRole('button', { name: 'Nuevo artículo', exact: true }).click();
  const sheet = page.getByRole('dialog');
  await sheet.waitFor();
  const assertFocusedLabel = async (pattern) => {
    const labelText = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el) return '';
      const id = el.getAttribute('id');
      const lbl = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null;
      return (lbl?.textContent || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.tagName).trim();
    });
    assert.match(labelText, pattern, `#15: se esperaba foco en ${pattern}, pero está en "${labelText}"`);
  };

  await assertFocusedLabel(/Código/i);
  await sheet.getByLabel('Código', { exact: true }).fill('TEST-ENTER-15');
  await page.keyboard.press('Enter');
  await assertFocusedLabel(/Nombre/i);
  await sheet.getByLabel('Nombre', { exact: true }).fill('Pieza Orden Enter');
  await page.keyboard.press('Enter');
  await assertFocusedLabel(/Referencia/i);
  await sheet.getByLabel('Referencia', { exact: true }).fill('REF-15');
  await page.keyboard.press('Enter');
  await assertFocusedLabel(/Existencia/i);
  await sheet.getByLabel('Existencia', { exact: true }).fill('8');
  await page.keyboard.press('Enter');
  await assertFocusedLabel(/Mínimo/i);
  await sheet.getByLabel('Mínimo', { exact: true }).fill('2');
  await page.keyboard.press('Enter');
  await assertFocusedLabel(/Fórmula de precios|Buscar o elegir fórmula/i);
  await page.keyboard.press('Enter'); // salta a Precio de lista (P/Lista)
  await assertFocusedLabel(/Precio de lista|P\/Lista/i);
  await sheet.getByLabel(/Precio de lista/i).fill('53*2'); // también valida #8 (53*2=106) y luego Costo -> P/Mayor -> Detalle -> Guardar
  await page.keyboard.press('Enter');
  await assertFocusedLabel(/Costo base/i);
  await sheet.getByLabel('Costo base RD$', { exact: true }).fill('106');
  await page.keyboard.press('Enter');
  await assertFocusedLabel(/Por mayor/i);
  await sheet.getByLabel(/Por mayor/i).fill('140');
  await page.keyboard.press('Enter');
  await assertFocusedLabel(/Detalle/i);
  await sheet.getByLabel(/Detalle/i).fill('180');
  await page.keyboard.press('Enter');
  await sheet.waitFor({ state: 'hidden' });

  const snapProd = await (await fetch(`${origin}/api/state`)).json();
  assert.ok(snapProd.state.productos.some((p) => p.codigo === 'TEST-ENTER-15' && p.stock === 8), '#15: artículo guardado al dar Enter en Detalle');

  // #1 y #3: Ajustar existencia -> pestaña "Agregar unidades" + PIN auto-guardado + Enter
  const rowBuj = page.locator('tbody tr', { hasText: 'BUJ-001' }).first();
  await rowBuj.getByRole('button', { name: /Ajustar existencia/i }).click();
  const adjDlg = page.getByRole('dialog');
  await adjDlg.getByRole('button', { name: 'Agregar unidades' }).click();
  assert.equal(await adjDlg.getByRole('button', { name: 'Fijar cantidad real' }).count(), 0, '#1: no debe existir Fijar cantidad real');
  await adjDlg.locator('#quick-stock-qty').fill('2');
  await adjDlg.locator('#quick-stock-qty').press('Enter'); // confirma con Enter

  // #3 primera vez: PIN 4820 + Enter (remember desactivado) -> 8 + 2 = 10
  const pinInput = page.locator('#owner-edit-pin-input');
  await pinInput.waitFor();
  await pinInput.fill('4820');
  await pinInput.press('Enter');
  await pinInput.waitFor({ state: 'hidden' });
  await adjDlg.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => {
    const rows = [...document.querySelectorAll('tbody tr')];
    const row = rows.find((tr) => tr.textContent?.includes('BUJ-001'));
    return row && [...row.querySelectorAll('span')].some((s) => s.textContent?.trim() === '10');
  }, null, { timeout: 6000 });

  // #3 segunda vez: recordar la longitud (4) -> al escribir 4820 guarda SIN pulsar Enter ni clic -> 10 + 3 = 13
  await rowBuj.getByRole('button', { name: /Ajustar existencia/i }).click();
  await adjDlg.getByRole('button', { name: 'Agregar unidades' }).click();
  await adjDlg.locator('#quick-stock-qty').fill('3');
  await adjDlg.getByRole('button', { name: 'Guardar ajuste' }).click();
  await pinInput.waitFor();
  await pinInput.fill('4820');
  await pinInput.waitFor({ state: 'hidden', timeout: 4000 });
  await adjDlg.waitFor({ state: 'hidden', timeout: 4000 });
  await page.waitForFunction(() => {
    const rows = [...document.querySelectorAll('tbody tr')];
    const row = rows.find((tr) => tr.textContent?.includes('BUJ-001'));
    return row && [...row.querySelectorAll('span')].some((s) => s.textContent?.trim() === '13');
  }, null, { timeout: 6000 });

  // ===== #6, #8, #9, #14 (compras línea), #16 (Ctrl+M / Ctrl+A) en /compras =====
  await page.goto(`${origin}/compras`, { waitUntil: 'networkidle' });
  // Elegir suplidor 01 IMPORTADORA (con fórmula factor 0.85)
  await page.getByRole('combobox', { name: 'Suplidor', exact: true }).click();
  await page.getByRole('option', { name: /01 IMPORTADORA DEL CARIBE/ }).click();

  // #8: P/Lista = 53*2 -> 106.00 (costo = 106 * 0.85 = 90.10), cantidad = 4
  const cCode = page.getByLabel('Código', { exact: true });
  const cQty = page.getByLabel('Cantidad', { exact: true });
  const cList = page.getByLabel('Precio de lista', { exact: true });
  const cCost = page.getByLabel(/Costo/i).first();

  await cCode.fill('Bujía Iridium');
  await page.locator('ul[aria-label="Artículos encontrados"] li button', { hasText: /Bujía Iridium C7/ }).first().click();
  await cQty.fill('4');
  await cList.fill('53*2');
  await page.getByText(/P\/Lista:\s*53 × 2 = RD\$ 106/).first().waitFor();
  assert.equal(Number(await cCost.inputValue()), 90.1, '#8: 53*2=106 * formula 0.85 debe calcular costo 90.10');
  await page.getByRole('button', { name: 'Agregar', exact: true }).click();

  // #9a: Cantidad con * delante (*10) y P/Lista = 100 -> ITBIS directo × 1.18 -> Costo = 118.00
  await cCode.fill('FIL-002');
  await cQty.fill('*10');
  await cList.fill('100');
  assert.equal(Number(await cCost.inputValue()), 118, '#9: * en cantidad debe aplicar 1*1.18 en costo = 118.00');
  await page.getByRole('button', { name: 'Agregar', exact: true }).click();

  // #9b: Cantidad = 3 y P/Lista con * delante (*100) -> ITBIS directo × 1.18 -> Costo = 118.00 + 10 líneas extra para scroll sticky
  await cCode.fill('EXT-01');
  await cQty.fill('3');
  await cList.fill('*100');
  assert.equal(Number(await cCost.inputValue()), 118, '#9: * en P/Lista (*100) debe calcular costo 118.00');
  await page.getByRole('button', { name: 'Agregar', exact: true }).click();

  for (let i = 2; i <= 10; i++) {
    await cCode.fill(`EXT-${String(i).padStart(2, '0')}`);
    await page.getByRole('button', { name: 'Agregar', exact: true }).click();
  }

  // #16: Ctrl+M enfoca P/Mayor y Ctrl+A enfoca Detalle en la fila activa
  await page.keyboard.press('Control+m');
  const activeAfterCtrlM = await page.evaluate(() => document.activeElement?.getAttribute('data-row-field'));
  assert.equal(activeAfterCtrlM, 'p2', '#16: Ctrl+M debe enfocar P/Mayor (p2)');
  await page.keyboard.press('Control+a');
  const activeAfterCtrlA = await page.evaluate(() => document.activeElement?.getAttribute('data-row-field'));
  assert.equal(activeAfterCtrlA, 'p1', '#16: Ctrl+A debe enfocar Detalle (p1)');

  // #6: Verificar sticky en Compras al hacer scroll vertical
  const stickyPos = await page.locator('.purchase-entry-sticky').evaluate((el) => getComputedStyle(el).position);
  assert.equal(stickyPos, 'sticky', '#6: la barra de entrada en Compras debe ser position: sticky');
  await page.evaluate(() => window.scrollTo(0, 600));
  await page.waitForTimeout(150);
  const stickyTop = await page.locator('.purchase-entry-sticky').evaluate((el) => el.getBoundingClientRect().top);
  assert.ok(stickyTop >= 60 && stickyTop <= 80, `#6: .purchase-entry-sticky debe quedar pegado arriba al hacer scroll (top=${stickyTop})`);
  await shot(page, 'compras-sticky-1440-light');
  await page.evaluate(() => window.scrollTo(0, 0));

  // #14: Eliminar línea de compra abre ConfirmDialog y Enter confirma
  const countBeforeRemove = await page.locator('tbody tr').count();
  await page.locator('tbody tr').first().getByRole('button', { name: 'Quitar', exact: true }).click();
  await confirmDel.waitFor({ state: 'visible' });
  await page.keyboard.press('Enter');
  await confirmDel.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('tbody tr').count(), countBeforeRemove - 1, '#14: Enter debe confirmar borrar línea de compra');

  // ===== #11: Suplidores solo Lista + 390px sin overflow =====
  await page.goto(`${origin}/suplidores`, { waitUntil: 'networkidle' });
  await page.getByRole('table').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Tarjetas', exact: true }).count(), 0, '#11: no debe existir vista Tarjetas');
  assert.equal(await page.getByRole('button', { name: 'Lista', exact: true }).count(), 0, '#11: no debe existir selector Lista/Tarjetas');
  await shot(page, 'suplidores-lista-1440-light');

  // ===== #12 y #13: Cuentas x Cobrar =====
  await page.goto(`${origin}/cuentas-por-cobrar`, { waitUntil: 'networkidle' });
  const cxcSearch = page.getByPlaceholder(/Buscar cliente|Buscar/i).first();
  await cxcSearch.fill('primos 001'); // #13: sin orden y sin tilde
  await page.getByText('Taller Los Prímos').first().waitFor();
  await cxcSearch.fill('');

  // #12: Cobrar en CxC inicia con Monto a abonar vacío y concepto Abono
  await page.getByRole('button', { name: 'Cobrar', exact: true }).first().click();
  const cobDlg = page.getByRole('dialog');
  await cobDlg.waitFor();
  const paySpin = cobDlg.getByRole('spinbutton').first();
  assert.equal(await paySpin.inputValue(), '', '#12: monto a abonar en CxC debe abrir vacío');
  await page.waitForFunction(() => {
    const dlg = document.querySelector('[role="dialog"]');
    const btn = [...(dlg?.querySelectorAll('button') || [])].find((b) => b.textContent?.trim() === 'Abono');
    return btn?.getAttribute('aria-pressed') === 'true';
  }, null, { timeout: 4000 }).catch(async (err) => {
    const states = await cobDlg.locator('button[aria-pressed]').evaluateAll((els) => els.map((e) => [e.textContent?.trim(), e.getAttribute('aria-pressed')]));
    throw new Error(`#12: Concepto Abono no activo (buttons=${JSON.stringify(states)}, text=${JSON.stringify(await cobDlg.innerText())}): ${err.message}`);
  });
  await shot(page, 'cxc-vacio-1440-light');
  await page.keyboard.press('Escape');

  // ===== #2: Cuentas x Pagar muestra días pendientes =====
  await page.goto(`${origin}/cuentas-por-pagar`, { waitUntil: 'networkidle' });
  await page.getByText(/5 días pendiente/).first().waitFor();
  await shot(page, 'cxp-dias-1440-light');
  // Verificar que Pagar en CxP conserva su prellenado
  await page.getByRole('button', { name: 'Pagar', exact: true }).first().click();
  const pagDlg = page.getByRole('dialog');
  await pagDlg.waitFor();
  assert.notEqual(await pagDlg.getByRole('spinbutton').first().inputValue(), '', '#12: CxP conserva prellenado');
  await page.keyboard.press('Escape');

  // ===== Vistas responsivas y temas (1366x768 light/dark + 390x844 dark/light) =====
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto(`${origin}/ventas`, { waitUntil: 'networkidle' });
  await assertNoOverflow(page, 'ventas-1366');
  await page.getByRole('button', { name: 'Cambiar tema' }).click();
  await page.waitForTimeout(150);
  await shot(page, 'ventas-1366-dark');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/suplidores`, { waitUntil: 'networkidle' });
  await assertNoOverflow(page, 'suplidores-390-dark');
  await shot(page, 'suplidores-390-dark');

  await page.goto(`${origin}/inventario`, { waitUntil: 'networkidle' });
  await assertNoOverflow(page, 'inventario-390-dark');
  await shot(page, 'inventario-390-dark');

  await page.goto(`${origin}/cuentas-por-pagar`, { waitUntil: 'networkidle' });
  await assertNoOverflow(page, 'cxp-390-dark');
  await shot(page, 'cxp-390-dark');

  // ===== #4 rol Cajero: no ve P/Lista ni Costo =====
  const cashierAuth = await testAuthService({ role: 'cajero' });
  t.after(async () => { await cashierAuth.close().catch(() => {}); });
  cashierServer = await createApp(pool, {
    assetsDirectory: pathToFileURL(assetsDir + path.sep),
    databaseLabel: 'Prueba',
    hosting: hostingConfig({ ...cashierAuth.env }),
  });
  await new Promise((r) => cashierServer.listen(0, '127.0.0.1', r));
  const cOrigin = `http://127.0.0.1:${cashierServer.address().port}`;
  const cCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'es-DO', timezoneId: 'America/Santo_Domingo' });
  const cPage = await cCtx.newPage();
  cPage.on('pageerror', (e) => errors.push(`cashier pageerror: ${e.message}`));
  await cPage.goto(`${cOrigin}/login`);
  await cPage.getByLabel('Usuario').fill('felix');
  await cPage.getByLabel('Contraseña', { exact: true }).fill('clave-navegador-sintetica-12345');
  await cPage.getByRole('button', { name: /Entrar|Iniciar sesión/ }).click();
  await cPage.waitForURL((u) => !u.pathname.startsWith('/login'));

  await cPage.goto(`${cOrigin}/inventario`, { waitUntil: 'networkidle' });
  const cInvHeaders = await cPage.locator('thead th').allInnerTexts();
  assert.equal(cInvHeaders.some((t) => /P\/Lista|Costo/i.test(t)), false, `#4 cajero no debe ver P/Lista ni Costo: ${JSON.stringify(cInvHeaders)}`);
  await cCtx.close();

  assert.deepEqual(errors, [], `No debe haber errores de consola/página: ${JSON.stringify(errors)}`);
});
