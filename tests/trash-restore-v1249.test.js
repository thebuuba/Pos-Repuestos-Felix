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
import { readSnapshot, readTrash, writeOperation } from '../src/pos/store.js';
import { readSyncBootstrap, writeSyncOperation } from '../src/pos/sync-operations.js';
import { allowedOperation } from '../src/pos/roles.js';
import { DesktopLedger } from '../src/desktop/ledger.js';
import { DesktopEngine } from '../src/desktop/engine.js';
import { temporaryPostgres } from './postgres.js';

const owner = { id: randomUUID(), name: 'felix', role: 'dueno' };

test('Papelera backend + permisos + choque de código alternativo + Windows offline sync', { timeout: 90_000 }, async (t) => {
  // 1. Permisos por rol: cajero no puede leer ni restaurar de la papelera
  assert.equal(allowedOperation('cajero', 'GET', '/api/papelera'), false);
  assert.equal(allowedOperation('cajero', 'POST', '/api/productos/1/restaurar'), false);
  assert.equal(allowedOperation('cajero', 'POST', '/api/clientes/1/restaurar'), false);
  assert.equal(allowedOperation('cajero', 'POST', '/api/suplidores/1/restaurar'), false);
  assert.equal(allowedOperation('cajero', 'POST', '/api/formulas/1/restaurar'), false);
  assert.equal(allowedOperation('dueno', 'GET', '/api/papelera'), true);
  assert.equal(allowedOperation('dueno', 'POST', '/api/productos/1/restaurar'), true);

  const db = await temporaryPostgres();
  const pool = new pg.Pool({ connectionString: db.connectionString });
  const deskDir = await mkdtemp(path.join(tmpdir(), 'felix-trash-desk-'));
  let engine;
  t.after(async () => {
    await engine?.close().catch(() => {});
    await pool.end();
    await db.stop();
    await rm(deskDir, { recursive: true, force: true });
  });

  await migrateDatabase(pool);
  const init = await readSnapshot(pool, 'Test');
  const dbId = init.databaseId;
  const write = (method, p, body) => writeOperation(pool, method, p, { databaseId: dbId, ...body }, randomUUID(), 'Test', owner);

  const fRes = await write('POST', '/api/formulas', { nombre: 'Fórmula Test Papelera', factorCosto: 1.1, recargo1: 45, recargo2: 25, recargo3: 25 });
  const sRes = await write('POST', '/api/suplidores', { nombre: 'Suplidor Papelera SRL', tel: '809-111-2222' });
  const cRes = await write('POST', '/api/clientes', { nombre: 'Cliente Papelera SRL', tel: '809-333-4444' });
  const p1Res = await write('POST', '/api/productos', { codigo: 'PAP-100', nombre: 'Banda Freno Papelera', stock: 8, costo: 100, precio1: 200, precio2: 160, precio3: 160 });
  const p2Res = await write('POST', '/api/productos', { codigo: 'PAP-200', nombre: 'Otro Artículo Activo', stock: 5, costo: 50, precio1: 100, precio2: 80, precio3: 80 });

  const snap1 = await readSnapshot(pool, 'Test');
  const fRow = snap1.state.formulas.find((x) => x.id === fRes.result.id);
  const sRow = snap1.state.suplidores.find((x) => x.id === sRes.result.id);
  const cRow = snap1.state.clientes.find((x) => x.id === cRes.result.id);
  const p1Row = snap1.state.productos.find((x) => x.id === p1Res.result.id);
  const p2Row = snap1.state.productos.find((x) => x.id === p2Res.result.id);

  // Eliminar los 4 registros (devuelven { id, version })
  const delF = await write('DELETE', `/api/formulas/${fRow.id}`, { version: fRow.version });
  const delS = await write('DELETE', `/api/suplidores/${sRow.id}`, { version: sRow.version });
  const delC = await write('DELETE', `/api/clientes/${cRow.id}`, { version: cRow.version });
  const delP1 = await write('DELETE', `/api/productos/${p1Row.id}`, { version: p1Row.version });
  assert.equal(delP1.result.version, p1Row.version + 1);

  const trash = await readTrash(pool, 'Test');
  assert.ok(trash.productos.some((x) => x.id === p1Row.id && x.version === delP1.result.version));
  assert.ok(trash.clientes.some((x) => x.id === cRow.id && x.version === delC.result.version));
  assert.ok(trash.suplidores.some((x) => x.id === sRow.id && x.version === delS.result.version));
  assert.ok(trash.formulas.some((x) => x.id === fRow.id && x.version === delF.result.version));

  // Protección doble contra choque de código alternativo:
  // 1) La API ya impide robar el código de un artículo inactivo;
  await assert.rejects(
    write('PUT', `/api/productos/${p2Row.id}`, {
      version: p2Row.version, codigo: p2Row.codigo, nombre: p2Row.nombre,
      stock: p2Row.stock, costo: p2Row.costo, precio1: p2Row.precio1, precio2: p2Row.precio2, precio3: p2Row.precio3,
      codigosAlternativos: ['PAP-100'],
    }),
    (err) => err.status === 409,
  );
  // 2) Incluso si existiera un choque legado en productos_codigos, restaurar bloquea con 409 claro
  await pool.query('INSERT INTO public.productos_codigos(producto_id, codigo) VALUES($1, $2)', [p2Row.id, 'PAP-100']);
  await assert.rejects(
    write('POST', `/api/productos/${p1Row.id}/restaurar`, { version: delP1.result.version }),
    (err) => err.status === 409 && /código alternativo/i.test(err.message),
  );
  await pool.query('DELETE FROM public.productos_codigos WHERE producto_id=$1 AND codigo=$2', [p2Row.id, 'PAP-100']);

  // Restaurar los 4 registros funciona y conserva su stock (8)
  await write('POST', `/api/productos/${p1Row.id}/restaurar`, { version: delP1.result.version });
  await write('POST', `/api/clientes/${cRow.id}/restaurar`, { version: delC.result.version });
  await write('POST', `/api/suplidores/${sRow.id}/restaurar`, { version: delS.result.version });
  await write('POST', `/api/formulas/${fRow.id}/restaurar`, { version: delF.result.version });

  const afterRestore = await readSnapshot(pool, 'Test');
  assert.equal(afterRestore.state.productos.find((x) => x.id === p1Row.id)?.stock, 8);
  assert.ok(afterRestore.state.clientes.some((x) => x.id === cRow.id));
  assert.ok(afterRestore.state.suplidores.some((x) => x.id === sRow.id));
  assert.ok(afterRestore.state.formulas.some((x) => x.id === fRow.id));

  // Offline en Windows: crear -> eliminar -> verificar engine.trash() -> restaurar -> sincronizar a Supabase
  engine = new DesktopEngine(new DesktopLedger(deskDir));
  await engine.adopt(await readSyncBootstrap(pool, 'Test'));
  const deskSnap = await engine.snapshot();
  const deskActor = { ...owner, generation: 'g1' };

  const createdOff = await engine.write('POST', '/api/productos', {
    databaseId: deskSnap.databaseId, codigo: 'OFF-PAP-1', nombre: 'Pieza Offline Papelera',
    stock: 4, costo: 80, precio1: 150, precio2: 120, precio3: 120,
  }, randomUUID(), deskActor);
  const offProd = createdOff.state.productos.find((x) => x.codigo === 'OFF-PAP-1');

  const delOff = await engine.write('DELETE', `/api/productos/${offProd.id}`, {
    databaseId: deskSnap.databaseId, version: offProd.version,
  }, randomUUID(), deskActor);
  const offTrash = await engine.trash();
  assert.ok(offTrash.productos.some((x) => x.codigo === 'OFF-PAP-1'));

  await engine.write('POST', `/api/productos/${offProd.id}/restaurar`, {
    databaseId: deskSnap.databaseId, version: delOff.result.version,
  }, randomUUID(), deskActor);
  assert.equal((await engine.trash()).productos.some((x) => x.codigo === 'OFF-PAP-1'), false);

  await engine.synchronize(async (url, opts) => {
    if (url === '/api/sync/operations') {
      return writeSyncOperation(pool, opts.body, 'Test', owner, { receiptOnly: opts.receiptOnly });
    }
    return readSyncBootstrap(pool, 'Test');
  }, deskActor);
  const finalServer = await readSnapshot(pool, 'Test');
  assert.equal(finalServer.state.productos.find((x) => x.codigo === 'OFF-PAP-1')?.stock, 4);
});

test('E2E v1.2.49: botón Deshacer inmediato, Configuración → Papelera, Centro de ayuda y 13 pulgadas', { timeout: 120_000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'felix-trash-ui-'));
  const database = await temporaryPostgres();
  let server, pool, browser;
  t.after(async () => {
    await browser?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool?.end();
    await database.stop();
    await rm(directory, { recursive: true, force: true });
  });

  const admin = new pg.Pool({ connectionString: database.connectionString });
  try { await migrateDatabase(admin); } finally { await admin.end(); }
  await buildOperational(directory);

  pool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  server = await createApp(pool, { assetsDirectory: pathToFileURL(directory + path.sep) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { databaseId } = await (await fetch(origin + '/api/state')).json();
  const post = async (resource, data) => {
    const res = await fetch(origin + '/api/' + resource, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ databaseId, ...data }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()).result.id;
  };

  await post('productos', { codigo: 'UNDO-01', referencia: 'REF-UNDO', nombre: 'Filtro Aceite Deshacer', stock: 12, costo: 60, precio1: 120, precio2: 100, precio3: 100 });
  await post('productos', { codigo: 'TRASH-02', referencia: 'REF-TRASH', nombre: 'Cadena 428H Papelera', stock: 6, costo: 180, precio1: 350, precio2: 290, precio3: 290 });
  await post('clientes', { nombre: 'Taller Prueba Papelera', tel: '809-555-9090' });
  await post('suplidores', { nombre: '05 IMPORTADORA PAPELERA SRL', tel: '809-555-8080' });

  const shotsDir = path.join(process.cwd(), 'dist', 'verification', 'trash-v1249');
  await mkdir(shotsDir, { recursive: true });

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, locale: 'es-DO' });
  page.setDefaultTimeout(10000);
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  // 1. Eliminar artículo en Inventario y recuperarlo al instante con "Deshacer"
  await page.goto(origin + '/inventario');
  const undoRow = page.locator('tbody tr', { hasText: 'Filtro Aceite Deshacer' });
  await undoRow.waitFor();
  await undoRow.getByRole('button', { name: 'Eliminar' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Eliminar' }).click();
  await undoRow.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Deshacer' }).click();
  await undoRow.waitFor({ state: 'visible' });

  // 2. Eliminar segundo artículo y un cliente para verlos en Configuración → Papelera
  const trashRow = page.locator('tbody tr', { hasText: 'Cadena 428H Papelera' });
  await trashRow.getByRole('button', { name: 'Eliminar' }).click();
  const dlg2 = page.getByRole('alertdialog');
  await dlg2.waitFor();
  await dlg2.getByRole('button', { name: 'Eliminar' }).click();
  await dlg2.waitFor({ state: 'hidden' }).catch(async () => {
    throw new Error('ConfirmDialog no cerró: ' + await dlg2.innerText());
  });
  await trashRow.waitFor({ state: 'hidden' });

  await page.goto(origin + '/clientes');
  const custRow = page.locator('tbody tr', { hasText: 'Taller Prueba Papelera' });
  await custRow.waitFor();
  await custRow.getByRole('button', { name: 'Eliminar' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Eliminar' }).click();
  await custRow.waitFor({ state: 'hidden' });

  // 3. Buscar en el Centro de ayuda "borre por error" y saltar directo a Papelera
  await page.goto(origin + '/ayuda');
  await page.getByLabel('Buscar en el Centro de ayuda').fill('borre por error');
  await page.getByRole('link', { name: 'Abrir Papelera' }).first().click();

  // 4. Verificar pestaña Papelera activa en 1280x720 (claro y oscuro) con 0px overflow
  await page.getByLabel('Buscar en la papelera').waitFor();
  await page.getByText('Cadena 428H Papelera').waitFor();
  await page.getByText('Taller Prueba Papelera').waitFor();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `Papelera @ 1280x720 overflow=${overflow}px`);

  await page.screenshot({ path: path.join(shotsDir, 'papelera-1280x720-light.png') });
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.waitForTimeout(100);
  await page.screenshot({ path: path.join(shotsDir, 'papelera-1280x720-dark.png') });
  await page.evaluate(() => document.documentElement.classList.remove('dark'));

  // 5. Filtrar y restaurar producto desde Papelera
  await page.getByLabel('Buscar en la papelera').fill('TRASH-02');
  const itemCard = page.locator('[data-trash-item]', { hasText: 'Cadena 428H Papelera' });
  await itemCard.waitFor();
  await itemCard.getByRole('button', { name: 'Restaurar' }).click();
  await itemCard.waitFor({ state: 'hidden' });

  await page.goto(origin + '/inventario');
  await page.locator('tbody tr', { hasText: 'Cadena 428H Papelera' }).waitFor();

  // 6. Verificar impresión térmica 80 mm en @media print sobre cabezal real de 72 mm (272 px @ 96 dpi) sin recortes a la derecha
  await post('caja/abrir', { monto: 0 });
  await page.goto(origin + '/ventas');
  const saleSearch = page.locator('[data-shortcut-search="true"]').first();
  await saleSearch.fill('UNDO-01');
  await saleSearch.press('Enter');
  await page.locator('.sale-cart tbody tr').first().waitFor();
  await page.getByLabel('Monto recibido', { exact: true }).fill('315');
  await page.getByRole('button', { name: /Registrar venta/i }).click();
  await page.locator('.pos-receipt-document').waitFor();

  await page.setViewportSize({ width: 272, height: 640 });
  await page.emulateMedia({ media: 'print' });
  await page.waitForTimeout(100);
  const printMetrics = await page.evaluate(() => {
    const doc = document.querySelector('.pos-receipt-document');
    const docRect = doc.getBoundingClientRect();
    let maxChildRight = 0;
    for (const el of doc.querySelectorAll('span, p')) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.right > maxChildRight) maxChildRight = r.right;
    }
    return {
      docWidth: Math.round(docRect.width),
      docRight: Math.round(docRect.right),
      maxChildRight: Math.round(maxChildRight),
      overflowX: Math.max(0, doc.scrollWidth - doc.clientWidth),
      viewportW: window.innerWidth,
    };
  });
  assert.equal(printMetrics.overflowX, 0, `Ticket 80mm con overflow horizontal: ${JSON.stringify(printMetrics)}`);
  assert.ok(
    printMetrics.docRight <= 262 && printMetrics.maxChildRight <= 260,
    `Ticket 80mm se pasa del cabezal real de 72mm (272px): ${JSON.stringify(printMetrics)}`,
  );
  await page.screenshot({ path: path.join(shotsDir, 'ticket-80mm-print.png') });
  await page.emulateMedia({ media: 'screen' });

  assert.deepEqual(pageErrors, [], `errores en página: ${pageErrors.join('; ')}`);
});
