import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { buildOperational } from '../scripts/build-operational.mjs';
import { migrateDatabase } from '../src/db/migrations.js';
import { createApp } from '../src/server.js';
import { readAuditLog, readSnapshot, writeOperation } from '../src/pos/store.js';
import { redactBackupTablesForRole, redactSnapshotForRole } from '../src/pos/roles.js';
import { readSyncBootstrap, writeSyncOperation } from '../src/pos/sync-operations.js';
import { CURRENT_BACKUP_VERSION } from '../src/pos/relational-backup.js';
import { DesktopLedger } from '../src/desktop/ledger.js';
import { DesktopEngine } from '../src/desktop/engine.js';
import { temporaryPostgres } from './postgres.js';
import { hostingConfig } from '../src/hosting.js';
import { handleRequest } from '../src/http/app.js';
import { testAuthService } from './fixtures/supabase-auth.js';

const ownerActor = { id: randomUUID(), name: 'Félix Dueño', role: 'owner' };
const cashierActor = { id: randomUUID(), name: 'María Cajera', role: 'cajero' };

test('API + Roles + Windows offline SQLite: PIN de autorización para editar productos existentes y bitácora persistente', { timeout: 120000 }, async t => {
  const database = await temporaryPostgres();
  const cloud = new pg.Pool({ connectionString: database.connectionString });
  const dir = await mkdtemp(path.join(tmpdir(), 'felix-pin-audit-'));
  let engine;
  let authCashier;
  let cashierServer;
  t.after(async () => {
    await engine?.close();
    if (cashierServer) {
      cashierServer.closeAllConnections?.();
      await new Promise(done => cashierServer.close(done));
    }
    await authCashier?.close();
    await cloud.end();
    await database.stop();
    await rm(dir, { recursive: true, force: true });
  });

  await migrateDatabase(cloud);
  const init = await readSnapshot(cloud, 'Prueba');
  const dbId = init.databaseId;
  const write = (method, p, body, actor = ownerActor) =>
    writeOperation(cloud, method, p, { databaseId: dbId, ...body }, randomUUID(), 'Prueba', actor);

  // 1. Crear producto inicial y turno de caja antes de activar el PIN
  const turn = await write('POST', '/api/caja/abrir', { monto: '1000', nota: 'Apertura prueba' });
  const prod = await write('POST', '/api/productos', {
    codigo: 'PIN-001', nombre: 'Bujía NGK Estándar', costo: '100', precio1: '250', precio2: '210', precio3: '210', stock: '15',
  });
  const snap0 = await readSnapshot(cloud, 'Prueba');
  assert.equal(snap0.state.configuracion.pinEdicionActivo, false);
  assert.equal(Object.hasOwn(snap0.state.configuracion, 'pin_edicion_hash'), false);
  assert.ok(snap0.state.bitacora.length >= 2, 'La bitácora debe registrar apertura de caja y creación de producto');

  // 2. Cajero no puede configurar PIN
  await assert.rejects(
    write('PUT', '/api/configuracion', { version: snap0.state.configuracionVersion, pinEdicion: '4820' }, cashierActor),
    err => err.status === 403,
  );

  // 3. Dueño activa PIN de 4 dígitos ('4820')
  const cfgOn = await write('PUT', '/api/configuracion', {
    version: snap0.state.configuracionVersion,
    pinEdicion: '4820',
  });
  assert.equal(cfgOn.state.configuracion.pinEdicionActivo, true);
  assert.equal(JSON.stringify(cfgOn.state).includes('4820'), false, 'El PIN jamás debe viajar en texto plano en el estado');
  assert.equal(JSON.stringify(cfgOn.state).includes('pbkdf2'), false, 'El hash del PIN jamás debe viajar al cliente');

  const p0 = cfgOn.state.productos.find(p => p.id === prod.result.id);

  // 4. Editar producto existente SIN PIN -> 403 PIN_REQUIRED + producto intacto + alerta guardada en bitácora
  await assert.rejects(
    write('PUT', `/api/productos/${p0.id}`, {
      version: p0.version, codigo: p0.codigo, nombre: 'Bujía Hackeada',
      costo: '100', precio1: '10', precio2: '10', precio3: '10', stock: '15',
    }, cashierActor),
    err => err.status === 403 && err.code === 'PIN_REQUIRED',
  );

  // 5. Editar producto existente CON PIN INCORRECTO -> 403 PIN_INVALID + producto intacto + alerta guardada en bitácora
  await assert.rejects(
    write('PUT', `/api/productos/${p0.id}`, {
      version: p0.version, codigo: p0.codigo, nombre: 'Bujía Hackeada',
      costo: '100', precio1: '10', precio2: '10', precio3: '10', stock: '15',
      pinAutorizacion: '1111',
    }, cashierActor),
    err => err.status === 403 && err.code === 'PIN_INVALID',
  );

  const afterRejected = await readSnapshot(cloud, 'Prueba');
  assert.equal(afterRejected.state.productos.find(p => p.id === p0.id).precio1, 250, 'El producto no debe alterarse tras rechazo de PIN');
  const failedAudit = await readAuditLog(cloud, { severity: 'alerta' });
  assert.ok(failedAudit.items.some(e => e.accion === 'pin_fallido' && e.usuarioNombre === 'María Cajera'), 'El intento fallido debe persistir en bitácora');

  // 6. Guardar producto existente SIN cambios reales -> NO exige PIN
  const noopEdit = await write('PUT', `/api/productos/${p0.id}`, {
    version: p0.version, codigo: p0.codigo, nombre: p0.nombre,
    costo: '100', precio1: '250', precio2: '210', precio3: '210', stock: '15',
  }, cashierActor);
  const p1 = noopEdit.state.productos.find(p => p.id === p0.id);

  // 7. Crear artículo NUEVO no exige PIN
  const prod2 = await write('POST', '/api/productos', {
    codigo: 'PIN-002', nombre: 'Filtro Nuevo Libre', costo: '120', precio1: '300', precio2: '260', precio3: '260', stock: '10',
  }, ownerActor);
  assert.ok(prod2.result.id > 0);

  // 8. Editar producto existente CON PIN CORRECTO ('4820') -> guarda y registra «antes → después» en bitácora
  const edited = await write('PUT', `/api/productos/${p1.id}`, {
    version: p1.version, codigo: p1.codigo, nombre: 'Bujía NGK Iridium',
    costo: '100', precio1: '320', precio2: '280', precio3: '280', stock: '18',
    motivoAjuste: 'Conteo físico',
    pinAutorizacion: '4820',
  }, cashierActor);
  const p2 = edited.state.productos.find(p => p.id === p1.id);
  assert.equal(p2.nombre, 'Bujía NGK Iridium');
  assert.equal(p2.precio1, 320);
  assert.equal(p2.stock, 18);
  const editEvent = edited.state.bitacora.find(e => e.accion === 'editar_producto' && e.entidadId === p1.id);
  assert.ok(editEvent, 'Debe registrar evento editar_producto en bitácora');
  assert.match(editEvent.detalle, /Detalle \(P1\): RD\$ 250\.00 → RD\$ 320\.00/);
  assert.match(editEvent.detalle, /Existencia: 15 → 18/);
  assert.match(editEvent.detalle, /PIN verificado/);

  // 8b. Atajo rápido: PIN pegado al final de Existencia ('174820' -> guarda 17; '04820' -> guarda 0; '304829' -> 403 PIN_REQUIRED sin alterar stock)
  const inline17 = await write('PUT', `/api/productos/${p2.id}`, {
    version: p2.version, codigo: p2.codigo, nombre: p2.nombre,
    costo: '100', precio1: '320', precio2: '280', precio3: '280', stock: '174820',
  }, ownerActor);
  assert.equal(inline17.result.resolvedStock, 17);
  assert.equal(inline17.result.inlineStockPinUsed, true);
  const p2b = inline17.state.productos.find(p => p.id === p2.id);
  assert.equal(p2b.stock, 17);
  const inline0 = await write('PUT', `/api/productos/${p2b.id}`, {
    version: p2b.version, codigo: p2b.codigo, nombre: p2b.nombre,
    costo: '100', precio1: '320', precio2: '280', precio3: '280', stock: '04820',
  }, ownerActor);
  assert.equal(inline0.result.resolvedStock, 0);
  const p2c = inline0.state.productos.find(p => p.id === p2b.id);
  assert.equal(p2c.stock, 0);
  await assert.rejects(
    write('PUT', `/api/productos/${p2c.id}`, {
      version: p2c.version, codigo: p2c.codigo, nombre: p2c.nombre,
      costo: '100', precio1: '320', precio2: '280', precio3: '280', stock: '304829',
    }, ownerActor),
    err => err.status === 403 && err.code === 'PIN_REQUIRED',
  );
  // Volver a 18 con atajo para continuar el flujo de venta siguiente
  const inline18 = await write('PUT', `/api/productos/${p2c.id}`, {
    version: p2c.version, codigo: p2c.codigo, nombre: p2c.nombre,
    costo: '100', precio1: '320', precio2: '280', precio3: '280', stock: '184820',
  }, ownerActor);
  const p2Ready = inline18.state.productos.find(p => p.id === p2c.id);
  assert.equal(p2Ready.stock, 18);

  // 9. Venta con actualizarPrecioCatalogo=true: cajero bloqueado por rol; dueño exige PIN; con PIN válido actualiza catálogo
  const sPreSale = await readSnapshot(cloud, 'Prueba');
  const contado = sPreSale.state.clientes.find(c => c.esContado);
  await assert.rejects(
    write('POST', '/api/ventas', {
      cajaId: turn.result.id, clienteId: contado.id, versionConfiguracion: sPreSale.state.configuracionVersion,
      condicion: 'Contado', tipoComprobante: 'B02', metodoPago: 'efectivo',
      items: [{ productoId: p2Ready.id, versionProducto: p2Ready.version, nivelPrecio: 'precio1', cantidad: '1', precioUnitario: '340', actualizarPrecioCatalogo: true }],
    }, cashierActor),
    err => err.status === 403,
  );
  await assert.rejects(
    write('POST', '/api/ventas', {
      cajaId: turn.result.id, clienteId: contado.id, versionConfiguracion: sPreSale.state.configuracionVersion,
      condicion: 'Contado', tipoComprobante: 'B02', metodoPago: 'efectivo',
      items: [{ productoId: p2Ready.id, versionProducto: p2Ready.version, nivelPrecio: 'precio1', cantidad: '1', precioUnitario: '340', actualizarPrecioCatalogo: true }],
    }, ownerActor),
    err => err.status === 403 && err.code === 'PIN_REQUIRED',
  );
  const saleOk = await write('POST', '/api/ventas', {
    cajaId: turn.result.id, clienteId: contado.id, versionConfiguracion: sPreSale.state.configuracionVersion,
    condicion: 'Contado', tipoComprobante: 'B02', metodoPago: 'efectivo',
    pinAutorizacion: '4820',
    items: [{ productoId: p2Ready.id, versionProducto: p2Ready.version, nivelPrecio: 'precio1', cantidad: '1', precioUnitario: '340', actualizarPrecioCatalogo: true }],
  }, ownerActor);
  assert.equal(saleOk.state.productos.find(p => p.id === p2Ready.id).precio1, 340);

  // 10. Eliminar producto existente exige PIN
  const pDel = saleOk.state.productos.find(p => p.id === prod2.result.id);
  await assert.rejects(
    write('DELETE', `/api/productos/${pDel.id}`, { version: pDel.version }, ownerActor),
    err => err.status === 403 && err.code === 'PIN_REQUIRED',
  );
  const delOk = await write('DELETE', `/api/productos/${pDel.id}`, { version: pDel.version, pinAutorizacion: '4820' }, ownerActor);
  assert.equal(delOk.state.productos.some(p => p.id === pDel.id), false);

  // 11. Redacción de rol cajero: sin bitácora ni pin_edicion_hash y GET /api/bitacora -> 403
  const fullSnap = await readSnapshot(cloud, 'Prueba');
  const redactedSnap = redactSnapshotForRole(fullSnap, 'cajero');
  assert.equal(redactedSnap.state.bitacora.length, 0);
  const rawBackup = await readSnapshot(cloud, 'Prueba', true);
  assert.ok(rawBackup.tables.configuracion[0].pin_edicion_hash.startsWith('v1:'));
  const redactedBackup = redactBackupTablesForRole(rawBackup, 'cajero');
  assert.equal(redactedBackup.tables.configuracion[0].pin_edicion_hash, '');
  assert.equal(redactedBackup.tables.bitacora_actividad.length, 0);

  authCashier = await testAuthService({ role: 'cajero' });
  const cOrigin = 'https://pos.example';
  const cHosting = hostingConfig({ ...authCashier.env, PUBLIC_ORIGIN: cOrigin });
  const callCashier = (reqPath, { method = 'GET', body, cookie = '' } = {}) =>
    handleRequest(new Request(cOrigin + reqPath, {
      method,
      headers: {
        Origin: cOrigin,
        'X-Forwarded-Proto': 'https',
        'Content-Type': 'application/json',
        Cookie: cookie,
      },
      body: body ? JSON.stringify(body) : undefined,
    }), { hosting: cHosting, pool: cloud, readAsset: () => 'asset' });
  const loginRes = await callCashier('/login', { method: 'POST', body: { username: 'felix', password: 'clave-navegador-sintetica-12345' } });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  const bitacoraRes = await callCashier('/api/bitacora', { cookie });
  assert.equal(bitacoraRes.status, 403, 'Cajero no debe poder leer GET /api/bitacora');

  // 12. Windows Offline SQLite (DesktopEngine): valida el PIN sin internet y sincroniza sin conflictos
  const ledger = new DesktopLedger(dir);
  engine = new DesktopEngine(ledger);
  const remote = (urlPath, opts) => (
    urlPath === '/api/sync/bootstrap'
      ? readSyncBootstrap(cloud, 'Prueba', undefined, { backupVersion: CURRENT_BACKUP_VERSION })
      : writeSyncOperation(cloud, opts.body, 'Prueba', ownerActor, {
          receiptOnly: Boolean(opts.receiptOnly),
          backupVersion: CURRENT_BACKUP_VERSION,
        })
  );
  const boot = await remote('/api/sync/bootstrap');
  await engine.adopt(boot);
  const localSnap = await engine.snapshot();
  const localP = localSnap.state.productos.find(p => p.codigo === 'PIN-001');

  await assert.rejects(
    engine.write('PUT', `/api/productos/${localP.id}`, {
      databaseId: localSnap.databaseId, version: localP.version, codigo: localP.codigo,
      nombre: localP.nombre, costo: '100', precio1: '360', precio2: '280', precio3: '280', stock: String(localP.stock),
    }, randomUUID(), ownerActor),
    err => err.status === 403 && err.code === 'PIN_REQUIRED',
  );
  await assert.rejects(
    engine.write('PUT', `/api/productos/${localP.id}`, {
      databaseId: localSnap.databaseId, version: localP.version, codigo: localP.codigo,
      nombre: localP.nombre, costo: '100', precio1: '360', precio2: '280', precio3: '280', stock: String(localP.stock),
      pinAutorizacion: '9999',
    }, randomUUID(), ownerActor),
    err => err.status === 403 && err.code === 'PIN_INVALID',
  );
  const offlineInline = await engine.write('PUT', `/api/productos/${localP.id}`, {
    databaseId: localSnap.databaseId, version: localP.version, codigo: localP.codigo,
    nombre: localP.nombre, costo: '100', precio1: '360', precio2: '280', precio3: '280', stock: '254820',
  }, randomUUID(), ownerActor);
  assert.equal(offlineInline.result.resolvedStock, 25);
  assert.equal(engine.status().pending, 1);

  const synced = await engine.synchronize(remote, ownerActor);
  assert.equal(synced.pending, 0, JSON.stringify(synced));
  assert.equal(synced.conflict, null);
  const cloudAfterSync = await readSnapshot(cloud, 'Prueba');
  const cloudP = cloudAfterSync.state.productos.find(p => p.codigo === 'PIN-001');
  assert.equal(cloudP.precio1, 360);
  assert.equal(cloudP.stock, 25, 'El atajo de existencia+PIN offline debe sincronizar con 25 exactos en la nube');

  // 13. Cambiar y desactivar PIN requiere PIN actual correcto
  await assert.rejects(
    write('PUT', '/api/configuracion', {
      version: cloudAfterSync.state.configuracionVersion,
      pinEdicion: '9150',
      pinEdicionActual: '0000',
    }),
    err => err.status === 403 && err.code === 'PIN_INVALID',
  );
  const changed = await write('PUT', '/api/configuracion', {
    version: cloudAfterSync.state.configuracionVersion,
    pinEdicion: '9150',
    pinEdicionActual: '4820',
  });
  const disabled = await write('PUT', '/api/configuracion', {
    version: changed.state.configuracionVersion,
    pinEdicion: null,
    pinEdicionActual: '9150',
  });
  assert.equal(disabled.state.configuracion.pinEdicionActivo, false);

  // 14. Consulta filtrada readAuditLog con búsqueda textual en resumen y detalle
  const searchLog = await readAuditLog(cloud, { query: '360', module: 'inventario' });
  assert.ok(searchLog.items.length >= 1, 'La búsqueda por detalle/resumen en bitácora debe encontrar el cambio a 360');
});

test('E2E navegador: Bitácora en Panel, activar PIN en Configuración, validación + recordar 5 min y bloqueo inmediato', { timeout: 120000 }, async t => {
  const assets = await mkdtemp(path.join(tmpdir(), 'felix-pin-ui-'));
  const database = await temporaryPostgres();
  const admin = new pg.Pool({ connectionString: database.connectionString });
  let pool;
  let server;
  let browser;
  t.after(async () => {
    await browser?.close();
    if (server) {
      server.closeAllConnections?.();
      await new Promise(done => server.close(done));
    }
    await pool?.end();
    await admin.end();
    await database.stop();
    await rm(assets, { recursive: true, force: true });
  });

  await buildOperational(assets);
  await migrateDatabase(admin);
  pool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  const init = await readSnapshot(pool, 'Prueba E2E');
  const write = (method, p, body) =>
    writeOperation(pool, method, p, { databaseId: init.databaseId, ...body }, randomUUID(), 'Prueba E2E', ownerActor);
  await write('POST', '/api/caja/abrir', { monto: '2000', nota: 'Turno E2E' });
  await write('POST', '/api/productos', {
    codigo: 'E2E-10', nombre: 'Cadena Reforzada 428H', costo: '400', precio1: '900', precio2: '800', precio3: '800', stock: '12',
  });

  server = await createApp(pool, {
    assetsDirectory: pathToFileURL(path.resolve(assets) + path.sep),
    databaseLabel: 'Prueba E2E',
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${server.address().port}`;

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  // 1. Panel: muestra tarjeta Actividad en lugar de Meta del día
  await page.goto(origin + '/panel');
  const activityCard = page.locator('[data-activity-log-card="true"]');
  await activityCard.getByRole('heading', { name: 'Actividad' }).waitFor();
  assert.equal(await page.getByText('Meta del día').count(), 0, 'Meta del día no debe mostrarse en el Panel');
  await activityCard.getByRole('button', { name: 'Ver todo' }).click();
  const logDlg = page.getByRole('dialog');
  await logDlg.getByText('Cadena Reforzada 428H').first().waitFor();
  await page.keyboard.press('Escape');
  await logDlg.waitFor({ state: 'hidden' });

  // 2. Configuración -> Facturación: sin Meta diaria de ventas, activar PIN 4820
  await page.goto(origin + '/configuracion');
  await page.getByRole('tab', { name: 'Facturación' }).click();
  assert.equal(await page.locator('#billing-daily-goal').count(), 0, 'Meta diaria de ventas debe haberse eliminado');
  await page.locator('#edit-pin-new').fill('4820');
  await page.locator('#edit-pin-confirm').fill('4820');
  await page.getByRole('button', { name: 'Activar PIN' }).click();
  await page.locator('[data-pin-status="active"]').waitFor();

  // 3. Inventario -> Editar artículo existente -> PIN incorrecto rechazado -> PIN correcto con Recordar 5 min
  await page.goto(origin + '/inventario');
  await page.getByRole('table').getByText('Cadena Reforzada 428H').waitFor();
  await page.getByRole('table').getByRole('button', { name: 'Editar', exact: true }).first().click();
  const editSheet = page.getByRole('dialog');
  await editSheet.getByLabel('Precio 1 · Detalle').fill('950');
  await editSheet.getByRole('button', { name: 'Guardar cambios' }).click();

  // Modal de PIN debe aparecer
  const pinInput = page.locator('#owner-edit-pin-input');
  await pinInput.waitFor();
  await pinInput.fill('1111');
  await page.getByRole('button', { name: 'Confirmar PIN' }).click();
  await page.getByRole('alert').filter({ hasText: /PIN de autorización incorrecto/i }).waitFor();

  // Ahora PIN correcto con "Recordar autorización"
  await pinInput.fill('4820');
  await page.getByRole('switch', { name: /Recordar autorización/i }).click();
  await page.getByRole('button', { name: 'Confirmar PIN' }).click();
  await pinInput.waitFor({ state: 'hidden' });
  await page.getByRole('table').getByText('RD$ 950.00').first().waitFor();

  // Badge "PIN libre ..." debe aparecer
  const lockBadge = page.getByRole('button', { name: /PIN libre .* Bloquear/i });
  await lockBadge.waitFor();

  // 4. Ajustar existencia mientras el PIN está recordado -> guarda directo sin volver a pedir PIN
  await page.getByRole('table').getByRole('button', { name: /Ajustar existencia/i }).first().click();
  const stockDlg = page.getByRole('dialog');
  await stockDlg.locator('#quick-stock-qty').fill('2');
  await stockDlg.getByRole('button', { name: 'Guardar ajuste' }).click();
  await stockDlg.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#owner-edit-pin-input').count(), 0, 'Con recordar 5 min activo no debe volver a pedir PIN');

  // 5. Bloquear manualmente con 1 clic -> siguiente ajuste vuelve a exigir PIN
  await lockBadge.click();
  await lockBadge.waitFor({ state: 'hidden' });
  await page.getByRole('table').getByRole('button', { name: /Ajustar existencia/i }).first().click();
  const stockDlg2 = page.getByRole('dialog');
  await stockDlg2.locator('#quick-stock-qty').fill('1');
  await stockDlg2.getByRole('button', { name: 'Guardar ajuste' }).click();
  await page.locator('#owner-edit-pin-input').waitFor();
  await page.locator('#owner-edit-pin-input').fill('4820');
  await page.locator('#owner-edit-pin-input').waitFor({ state: 'hidden' });

  // 5b. Atajo rápido con PIN pegado al final de Existencia:
  // Editar artículo -> escribir '174820' y pulsar Enter -> guarda directo en 17 sin abrir modal de PIN
  await page.getByRole('table').getByRole('button', { name: 'Editar', exact: true }).first().click();
  const editSheet2 = page.getByRole('dialog');
  const stockField = editSheet2.getByLabel(/^Existencia/i);
  await stockField.fill('174820');
  await stockField.press('Enter');
  await editSheet2.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('#owner-edit-pin-input').count(), 0, 'Con PIN válido al final de Existencia no debe abrir el modal de PIN');
  const stockCell = page.getByRole('table').locator('.inv-stock-meter .font-semibold').first();
  await stockCell.filter({ hasText: /^17$/ }).waitFor();

  // Ajustar existencia -> Agregar unidades visible por #1 -> Poner en 0 y confirmar con PIN auto-enviado -> queda en 0
  await page.getByRole('table').getByRole('button', { name: /Ajustar existencia/i }).first().click();
  const stockDlg3 = page.getByRole('dialog');
  await stockDlg3.getByRole('button', { name: 'Agregar unidades' }).waitFor();
  assert.equal(await stockDlg3.getByRole('button', { name: 'Fijar cantidad real' }).count(), 0);
  await stockDlg3.getByRole('button', { name: /Poner en 0/i }).click();
  await stockDlg3.getByRole('button', { name: 'Guardar ajuste' }).click();
  await page.locator('#owner-edit-pin-input').waitFor();
  await page.locator('#owner-edit-pin-input').fill('4820');
  await page.locator('#owner-edit-pin-input').waitFor({ state: 'hidden' });
  await stockDlg3.waitFor({ state: 'hidden' });
  await stockCell.filter({ hasText: /^0$/ }).waitFor();

  // Error de dedo al final ('304829') -> NO guarda 304,829; abre modal con aviso claro del número para cancelar
  await page.getByRole('table').getByRole('button', { name: 'Editar', exact: true }).first().click();
  const editSheet3 = page.getByRole('dialog');
  const stockField3 = editSheet3.getByLabel(/^Existencia/i);
  await stockField3.fill('304829');
  await stockField3.press('Enter');
  await page.locator('#owner-edit-pin-input').waitFor();
  await page.getByText(/304,829 uds\./).first().waitFor();
  await page.getByRole('button', { name: 'Cancelar' }).last().click();
  await page.locator('#owner-edit-pin-input').waitFor({ state: 'hidden' });
  await page.keyboard.press('Escape');
  await editSheet3.waitFor({ state: 'hidden' });
  await stockCell.filter({ hasText: /^0$/ }).waitFor();

  // 6. Volver al Panel -> confirmar diffs en Actividad y alerta de PIN fallido en Ver todo (1440px, 13" 1280px y móvil 390px)
  await page.goto(origin + '/panel');
  const cardAfter = page.locator('[data-activity-log-card="true"]');
  await cardAfter.getByRole('heading', { name: 'Actividad' }).waitFor();
  await cardAfter.getByText(/Existencia: 17 → 0/).first().waitFor();
  await cardAfter.getByRole('button', { name: 'Ver todo' }).click();
  const fullLogDlg = page.getByRole('dialog');
  await fullLogDlg.getByText(/Intento fallido de editar/i).first().waitFor();
  await fullLogDlg.getByText(/RD\$ 900\.00 → RD\$ 950\.00/).first().waitFor();
  await page.keyboard.press('Escape');
  await fullLogDlg.waitFor({ state: 'hidden' });

  // Verificar sin desbordamiento horizontal en escritorio 1440px, laptop 13" (1280x720) y móvil 390px
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'Overflow horizontal en escritorio 1440px');
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.waitForTimeout(150);
  const cardBox13 = await cardAfter.boundingBox();
  assert.ok(cardBox13 && cardBox13.width >= 300, `En 13" la tarjeta Actividad debe tener ancho cómodo (recibido: ${cardBox13?.width})`);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'Overflow horizontal en 13" 1280px');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'Overflow horizontal en móvil 390px');
  assert.deepEqual(errors, [], `Errores JS inesperados: ${errors.join('; ')}`);
});
