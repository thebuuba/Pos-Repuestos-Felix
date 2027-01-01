import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import pg from 'pg';
import { temporaryPostgres } from './postgres.js';
import { migrateDatabase } from '../src/db/migrations.js';
import { readSnapshot, writeOperation } from '../src/pos/store.js';
import { readSyncBootstrap, writeSyncOperation } from '../src/pos/sync-operations.js';
import { DesktopLedger } from '../src/desktop/ledger.js';
import { DesktopEngine } from '../src/desktop/engine.js';

test('SQLite conserva ventas offline, reinicios, respuestas perdidas, IDs y conflictos sin duplicar', { timeout: 120000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'felix-desktop-'));
  const database = await temporaryPostgres();
  const cloud = new pg.Pool({ connectionString: database.connectionString });
  let engine;
  t.after(async () => { await engine?.close(); await cloud.end(); await database.stop(); await rm(directory, { recursive: true, force: true }); });
  await migrateDatabase(cloud);
  await cloud.query("SELECT setval(pg_get_serial_sequence('productos','id'),100,false), setval(pg_get_serial_sequence('turnos_caja','id'),500,false), setval(pg_get_serial_sequence('ventas','id'),700,false)");
  const actor = { id: randomUUID(), name: 'Prueba Windows' };
  const remote = (path, options) => path === '/api/sync/bootstrap' ? readSyncBootstrap(cloud, 'Prueba') : writeSyncOperation(cloud, options.body, 'Prueba', actor);
  engine = new DesktopEngine(new DesktopLedger(directory));
  await engine.adopt(await remote('/api/sync/bootstrap'));
  const databaseId = engine.ledger.get('databaseId');
  const write = (path, body, key = randomUUID()) => engine.write('POST', path, { databaseId, ...body }, key, actor);
  const opened = await write('/api/caja/abrir', { monto: '100' });
  const product = await write('/api/productos', { codigo: '000DESKTOP', nombre: 'Prueba', costo: '0.1001', precio1: '0.3001', precio2: 0, precio3: 0, stock: '20' });
  const before = await engine.snapshot();
  const sale = { cajaId: opened.result.id, clienteId: before.state.clientes[0].id, versionCliente: before.state.clientes[0].version,
    versionConfiguracion: before.state.configuracionVersion, condicion: 'Contado', tipoComprobante: 'B02', metodoPago: 'efectivo',
    items: [{ productoId: product.result.id, cantidad: '3', nivelPrecio: 'precio1', versionProducto: before.state.productos[0].version }] };
  const key = randomUUID();
  const sold = await write('/api/ventas', sale, key);
  assert.equal(sold.state.caja.summary.expected, 101);
  assert.equal(engine.status().pending, 3);
  await engine.close();
  engine = new DesktopEngine(new DesktopLedger(directory)); await engine.rebuild();
  const restored = await engine.snapshot();
  assert.equal(restored.state.facturas[0].total, 1);
  assert.equal(restored.state.productos[0].stock, 17);
  assert.equal((await write('/api/ventas', sale, key)).confirmation.replayed, true);
  assert.equal(engine.status().pending, 3);

  let loseResponse = true;
  await engine.synchronize(async (path, options) => {
    const result = await remote(path, options);
    if (path.endsWith('operations') && loseResponse) { loseResponse = false; throw new Error('Respuesta perdida'); }
    return result;
  }, actor);
  assert.equal(engine.status().pending, 3);
  await engine.close(); engine = new DesktopEngine(new DesktopLedger(directory)); await engine.rebuild();
  await writeOperation(cloud, 'POST', '/api/clientes', { databaseId, nombre: 'Cambio independiente en web', rnc: '', tel: '' }, randomUUID(), 'Prueba', actor);
  await engine.synchronize(async (path, options) => {
    if (path.endsWith('bootstrap')) throw new Error('Descarga perdida después de confirmar');
    return remote(path, options);
  }, actor);
  assert.equal(engine.status().pending, 0, JSON.stringify(engine.status()));
  assert.equal((await engine.snapshot()).state.clientes.some(row => row.nombre === 'Cambio independiente en web'), false);
  await engine.synchronize(remote, actor);
  assert.equal((await engine.snapshot()).state.clientes.some(row => row.nombre === 'Cambio independiente en web'), true);
  const saved = await readSnapshot(cloud, 'Prueba');
  assert.equal(saved.state.facturas.length, 1);
  assert.equal(saved.state.facturas[0].total, 1);
  assert.equal(saved.state.productos[0].stock, 17);
  assert.notEqual(saved.state.facturas[0].id, sold.result.id);
  assert.notEqual(saved.state.productos[0].id, product.result.id);
  assert.notEqual(saved.state.caja.session.id, opened.result.id);
  assert.equal((await engine.snapshot()).state.facturas[0].id, sold.result.id);

  const prior = await engine.snapshot();
  const originalTransaction = engine.ledger.transaction.bind(engine.ledger);
  engine.ledger.transaction = action => originalTransaction(() => { action(); throw new Error('Fallo de disco simulado'); });
  await assert.rejects(write('/api/caja/movimiento', { cajaId: prior.state.caja.session.id, version: prior.state.caja.session.version, tipo: 'entrada', monto: '5', concepto: 'No guardar' }));
  engine.ledger.transaction = originalTransaction;
  assert.equal((await engine.snapshot()).state.caja.summary.expected, 101);
  assert.equal(engine.status().pending, 0);

  const localHead = (await engine.snapshot()).state.caja.session;
  await write('/api/caja/movimiento', { cajaId: localHead.id, version: localHead.version, tipo: 'entrada', monto: '10', concepto: 'Entrada local' });
  const cloudState = await readSnapshot(cloud, 'Prueba');
  await writeOperation(cloud, 'POST', '/api/caja/movimiento', { databaseId, cajaId: cloudState.state.caja.session.id, version: cloudState.state.caja.session.version,
    tipo: 'entrada', monto: '2', concepto: 'Entrada web' }, randomUUID(), 'Prueba', actor);
  await engine.synchronize(remote, actor);
  assert.equal(engine.status().pending, 1);
  assert.match(engine.status().conflict, /caja/i);
  assert.equal((await engine.snapshot()).state.caja.summary.expected, 111);
  assert.equal((await readSnapshot(cloud, 'Prueba')).state.caja.summary.expected, 103);

  await engine.close(); engine = null;
  const child = fork(new URL('./fixtures/desktop-crash.js', import.meta.url), [], { stdio: ['pipe', 'ignore', 'ignore', 'ipc'], windowsHide: true });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  child.send({ directory, actor });
  const [confirmed] = await once(child, 'message', { signal: AbortSignal.timeout(30000) });
  assert.equal(confirmed.expected, 112);
  const closed = once(child, 'exit'); child.kill('SIGKILL'); await closed;
  engine = new DesktopEngine(new DesktopLedger(directory)); await engine.rebuild();
  assert.equal((await engine.snapshot()).state.caja.summary.expected, 112);
  assert.equal(engine.status().pending, 2);
});

test('Compra en espera eliminada en otro equipo se auto-omite en DELETE y puede descartarse individualmente en PUT sin perder la cola', { timeout: 120_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'felix-desktop-hold-'));
  const database = await temporaryPostgres();
  const cloud = new pg.Pool({ connectionString: database.connectionString });
  let engine;
  t.after(async () => { await engine?.close(); await cloud.end(); await database.stop(); await rm(directory, { recursive: true, force: true }); });
  await migrateDatabase(cloud);

  const actor = { id: randomUUID(), name: 'Caja 2', role: 'dueno' };
  const remote = (path, options) => path === '/api/sync/bootstrap' ? readSyncBootstrap(cloud, 'Prueba') : writeSyncOperation(cloud, options.body, 'Prueba', actor);

  // Crear 2 compras en espera y abrir caja en el servidor
  const init = await readSnapshot(cloud, 'Prueba');
  const databaseId = init.databaseId;
  const holdItem = { codigo: 'HLD-1', nombre: 'Pieza espera', cantidad: '1', costo: '10', precio1: '20', precio2: '15', precio3: '12' };
  const holdDel = await writeOperation(cloud, 'POST', '/api/compras-espera', {
    databaseId, etiqueta: 'Hold para borrar', condicion: 'credito', items: [holdItem],
  }, randomUUID(), 'Prueba', actor);
  const holdPut = await writeOperation(cloud, 'POST', '/api/compras-espera', {
    databaseId, etiqueta: 'Hold para editar', condicion: 'credito', items: [holdItem],
  }, randomUUID(), 'Prueba', actor);
  const cash = await writeOperation(cloud, 'POST', '/api/caja/abrir', {
    databaseId, monto: '50',
  }, randomUUID(), 'Prueba', actor);

  engine = new DesktopEngine(new DesktopLedger(directory));
  await engine.adopt(await remote('/api/sync/bootstrap'));

  // Caso 1: Otro equipo retira holdDel, mientras este equipo offline también la retira y luego registra un movimiento de caja
  await writeOperation(cloud, 'DELETE', `/api/compras-espera/${holdDel.result.id}`, {
    databaseId, version: 1,
  }, randomUUID(), 'Prueba', actor);

  await engine.write('DELETE', `/api/compras-espera/${holdDel.result.id}`, { databaseId, version: 1 }, randomUUID(), actor);
  await engine.write('POST', '/api/caja/movimiento', {
    databaseId, cajaId: cash.result.id, version: 1, tipo: 'entrada', monto: '5', concepto: 'Venta prueba',
  }, randomUUID(), actor);

  const st1 = await engine.synchronize(remote, actor);
  assert.equal(st1.pending, 0, `DELETE 404 de compra en espera debe auto-resolverse y dejar sincronizar el movimiento siguiente (${JSON.stringify(st1)} | ${JSON.stringify(engine.ledger.pending())})`);
  assert.equal(st1.connection, 'online');

  // Caso 2: Otro equipo retira holdPut, mientras este equipo offline la edita (PUT -> 404) y luego registra otro movimiento válido.
  // El PUT 404 sobre borrador en espera ya cerrado se auto-archiva y deja sincronizar el movimiento siguiente sin bloquear la cola.
  await writeOperation(cloud, 'DELETE', `/api/compras-espera/${holdPut.result.id}`, {
    databaseId, version: 1,
  }, randomUUID(), 'Prueba', actor);

  await engine.write('PUT', `/api/compras-espera/${holdPut.result.id}`, {
    databaseId, version: 1, etiqueta: 'Hold editado offline', condicion: 'credito', items: [holdItem],
  }, randomUUID(), actor);
  await engine.write('POST', '/api/caja/movimiento', {
    databaseId, cajaId: cash.result.id, version: 2, tipo: 'entrada', monto: '8', concepto: 'Abono válido',
  }, randomUUID(), actor);

  const st2 = await engine.synchronize(remote, actor);
  assert.equal(st2.pending, 0, 'PUT 404 de compra en espera cerrada debe auto-archivarse y dejar sincronizar la cola');
  assert.equal(st2.connection, 'online');
  assert.equal(engine.ledger.archives().length, 1);
  assert.equal(engine.ledger.archives()[0].autoResolvedReason, 'hold_already_closed');
  assert.equal((await readSnapshot(cloud, 'Prueba')).state.caja.summary.expected, 63);

  // Caso 3: Un conflicto real (409 versión desactualizada en artículo) sí se detiene como conflicto, y discardConflict() permite omitir solo ese conflicto sin perder la cola.
  const prod = await writeOperation(cloud, 'POST', '/api/productos', {
    databaseId, codigo: 'CONF-409', nombre: 'Pieza conflicto', costo: '10', precio1: '20', precio2: '15', precio3: '12', stock: '5',
  }, randomUUID(), 'Prueba', actor);
  await engine.synchronize(remote, actor);
  // Otro equipo edita el artículo (sube versión de 1 a 2)
  await writeOperation(cloud, 'PUT', `/api/productos/${prod.result.id}`, {
    databaseId, version: 1, codigo: 'CONF-409', nombre: 'Pieza editada en PC 1', costo: '10', precio1: '25', precio2: '15', precio3: '12', stock: '5',
  }, randomUUID(), 'Prueba', actor);

  await engine.write('PUT', `/api/productos/${prod.result.id}`, {
    databaseId, version: 1, codigo: 'CONF-409', nombre: 'Pieza editada offline PC 2', costo: '10', precio1: '22', precio2: '15', precio3: '12', stock: '5',
  }, randomUUID(), actor);
  await engine.write('POST', '/api/caja/movimiento', {
    databaseId, cajaId: cash.result.id, version: 3, tipo: 'entrada', monto: '7', concepto: 'Movimiento posterior a 409',
  }, randomUUID(), actor);

  const st3 = await engine.synchronize(remote, actor);
  assert.equal(st3.connection, 'conflict');
  assert.equal(st3.pending, 2);
  const pendingList = engine.ledger.pending();
  assert.equal(pendingList[0].status, 'conflict');
  assert.equal(pendingList[1].status, 'pending');

  await engine.discardConflict(pendingList[0].operation_id, actor);
  const st4 = await engine.synchronize(remote, actor);
  assert.equal(st4.pending, 0, 'Al descartar solo el conflicto 409, la operación siguiente debe sincronizarse');
  assert.equal(st4.connection, 'online');
  assert.equal(engine.ledger.archives().length, 2);
  assert.equal(engine.ledger.archives()[1].singleConflict, true);
  assert.equal((await readSnapshot(cloud, 'Prueba')).state.caja.summary.expected, 70);
});

test('Conflicto 409 en venta/compra en espera se auto-resuelve sin trancar ventas reales, destraba conflictos preexistentes y sigue bloqueando doble facturación', { timeout: 120_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'felix-desktop-hold409-'));
  const database = await temporaryPostgres();
  const cloud = new pg.Pool({ connectionString: database.connectionString });
  let engine;
  t.after(async () => { await engine?.close(); await cloud.end(); await database.stop(); await rm(directory, { recursive: true, force: true }); });
  await migrateDatabase(cloud);

  const actor = { id: randomUUID(), name: 'Caja Dell', role: 'dueno' };
  const remote = (path, options) => path === '/api/sync/bootstrap' ? readSyncBootstrap(cloud, 'Prueba') : writeSyncOperation(cloud, options.body, 'Prueba', actor);

  const init = await readSnapshot(cloud, 'Prueba');
  const databaseId = init.databaseId;
  const prod = await writeOperation(cloud, 'POST', '/api/productos', {
    databaseId, codigo: 'ESP-100', nombre: 'Bujía prueba espera', costo: '50', precio1: '100', precio2: '90', precio3: '80', stock: '20', gravado: false,
  }, randomUUID(), 'Prueba', actor);
  const cash = await writeOperation(cloud, 'POST', '/api/caja/abrir', { databaseId, monto: '1000' }, randomUUID(), 'Prueba', actor);
  const hold1 = await writeOperation(cloud, 'POST', '/api/espera', {
    databaseId, etiqueta: 'Cliente Pedro', comprobante: 'B02', condicion: 'contado', metodoPago: 'efectivo',
    items: [{ productoId: prod.result.id, nivelPrecio: 'p1', cantidad: 1 }],
  }, randomUUID(), 'Prueba', actor);
  const hold2 = await writeOperation(cloud, 'POST', '/api/espera', {
    databaseId, etiqueta: 'Cliente Luis', comprobante: 'B02', condicion: 'contado', metodoPago: 'efectivo',
    items: [{ productoId: prod.result.id, nivelPrecio: 'p1', cantidad: 1 }],
  }, randomUUID(), 'Prueba', actor);
  const hold3 = await writeOperation(cloud, 'POST', '/api/espera', {
    databaseId, etiqueta: 'Cliente Doble', comprobante: 'B02', condicion: 'contado', metodoPago: 'efectivo',
    items: [{ productoId: prod.result.id, nivelPrecio: 'p1', cantidad: 1 }],
  }, randomUUID(), 'Prueba', actor);

  engine = new DesktopEngine(new DesktopLedger(directory));
  await engine.adopt(await remote('/api/sync/bootstrap'));
  const localSnap = await engine.snapshot();
  const cashCustomerId = localSnap.state.clientes.find(c => c.esContado).id;
  const cfgVer = localSnap.state.configuracion.version;
  const prodVer = localSnap.state.productos.find(p => p.id === prod.result.id).version;

  // Escenario 1: Otro equipo edita hold1 (v1 -> v2) mientras Desktop intercala:
  // PUT hold1 (v1->v2), Venta independiente ($200), PUT hold1 (v2->v3, misma v2 numérica que la web!), y Venta facturando hold1 ($100, versionEspera=3).
  await writeOperation(cloud, 'PUT', `/api/espera/${hold1.result.id}`, {
    databaseId, version: 1, etiqueta: 'Cliente Pedro (web)', comprobante: 'B02', condicion: 'contado', metodoPago: 'efectivo',
    items: [{ productoId: prod.result.id, nivelPrecio: 'p1', cantidad: 2 }],
  }, randomUUID(), 'Prueba', actor);

  await engine.write('PUT', `/api/espera/${hold1.result.id}`, {
    databaseId, version: 1, etiqueta: 'Cliente Pedro', comprobante: 'B02', condicion: 'contado', metodoPago: 'efectivo',
    items: [{ productoId: prod.result.id, nivelPrecio: 'p1', cantidad: 1 }],
  }, randomUUID(), actor);
  await engine.write('POST', '/api/ventas', {
    databaseId, cajaId: cash.result.id, clienteId: cashCustomerId, versionConfiguracion: cfgVer,
    condicion: 'Contado', tipoComprobante: 'B02', metodoPago: 'efectivo',
    items: [{ productoId: prod.result.id, versionProducto: prodVer, nivelPrecio: 'precio1', cantidad: '2' }],
  }, randomUUID(), actor);
  await engine.write('PUT', `/api/espera/${hold1.result.id}`, {
    databaseId, version: 2, etiqueta: 'Cliente Pedro edit 2 (no debe pisar web)', comprobante: 'B02', condicion: 'contado', metodoPago: 'efectivo',
    items: [{ productoId: prod.result.id, nivelPrecio: 'p1', cantidad: 1 }],
  }, randomUUID(), actor);
  const afterSale1 = await engine.snapshot();
  const prodVer2 = afterSale1.state.productos.find(p => p.id === prod.result.id).version;
  await engine.write('POST', '/api/ventas', {
    databaseId, cajaId: cash.result.id, clienteId: cashCustomerId, versionConfiguracion: cfgVer,
    condicion: 'Contado', tipoComprobante: 'B02', metodoPago: 'efectivo',
    esperaId: hold1.result.id, versionEspera: 3,
    items: [{ productoId: prod.result.id, versionProducto: prodVer2, nivelPrecio: 'precio1', cantidad: '1' }],
  }, randomUUID(), actor);

  const st1 = await engine.synchronize(remote, actor);
  assert.equal(st1.pending, 0, `PUT 409 de venta en espera debe auto-resolverse y dejar sincronizar ambas ventas reales: ${JSON.stringify(st1)}`);
  assert.equal(st1.connection, 'online');
  const archives1 = engine.ledger.archives();
  assert.equal(archives1.length, 2, 'Los 2 PUT obsoletos de hold1 deben quedar archivados en auditoría');
  assert.ok(archives1.every(a => a.autoResolvedReason === 'hold_version_conflict'));
  const cloudAfter1 = await readSnapshot(cloud, 'Prueba');
  assert.equal(cloudAfter1.state.facturas.length, 2, 'Ambas ventas reales deben quedar confirmadas en el servidor');
  assert.equal(cloudAfter1.state.caja.summary.expected, 1300);
  assert.equal(cloudAfter1.state.productos.find(p => p.id === prod.result.id).stock, 17);
  assert.equal(cloudAfter1.state.ventasEspera.some(h => h.id === hold1.result.id), false, 'hold1 debe quedar cerrada tras facturarse');

  // Escenario 2: Conflicto 409 preexistente en pos.sqlite (como una PC que ya estaba trancada antes de actualizar)
  // con wire congelado en el borrador y en la venta posterior -> debe destrabarse solo en sincronización normal (sin retryConflicts).
  await writeOperation(cloud, 'PUT', `/api/espera/${hold2.result.id}`, {
    databaseId, version: 1, etiqueta: 'Cliente Luis (editado en web)', comprobante: 'B02', condicion: 'contado', metodoPago: 'efectivo',
    items: [{ productoId: prod.result.id, nivelPrecio: 'p1', cantidad: 1 }],
  }, randomUUID(), 'Prueba', actor);

  const preSnap = await engine.snapshot();
  const prodVer3 = preSnap.state.productos.find(p => p.id === prod.result.id).version;
  await engine.write('PUT', `/api/espera/${hold2.result.id}`, {
    databaseId, version: 1, etiqueta: 'Cliente Luis offline', comprobante: 'B02', condicion: 'contado', metodoPago: 'efectivo',
    items: [{ productoId: prod.result.id, nivelPrecio: 'p1', cantidad: 1 }],
  }, randomUUID(), actor);
  await engine.write('POST', '/api/ventas', {
    databaseId, cajaId: cash.result.id, clienteId: cashCustomerId, versionConfiguracion: cfgVer,
    condicion: 'Contado', tipoComprobante: 'B02', metodoPago: 'efectivo',
    items: [{ productoId: prod.result.id, versionProducto: prodVer3, nivelPrecio: 'precio1', cantidad: '1' }],
  }, randomUUID(), actor);

  // Simular estado legacy preexistente: primera operación ya marcada en status='conflict' con el mensaje 409 y wire congelado en ambas.
  const stuckOps = engine.ledger.pending();
  assert.equal(stuckOps.length, 2);
  const frozenWire0 = engine.mappedEnvelope(stuckOps[0]);
  const frozenWire1 = engine.mappedEnvelope(stuckOps[1]);
  engine.ledger.wire(stuckOps[0].operation_id, frozenWire0);
  engine.ledger.wire(stuckOps[1].operation_id, frozenWire1);
  engine.ledger.conflict(stuckOps[0].operation_id, 'Esta venta en espera cambió en otro equipo. Actualiza antes de modificarla.');

  const st2 = await engine.synchronize(remote, actor);
  assert.equal(st2.pending, 0, `Un conflicto 409 preexistente de venta en espera debe destrabarse solo y sincronizar la venta pendiente: ${JSON.stringify(st2)}`);
  assert.equal(st2.connection, 'online');
  const cloudAfter2 = await readSnapshot(cloud, 'Prueba');
  assert.equal(cloudAfter2.state.facturas.length, 3);
  assert.equal(cloudAfter2.state.caja.summary.expected, 1400);
  // Además la versión editada en la web de hold2 NO fue pisada
  assert.equal(cloudAfter2.state.ventasEspera.find(h => h.id === hold2.result.id)?.etiqueta, 'Cliente Luis (editado en web)');

  // Escenario 3: Integridad contra doble facturación — si otro equipo YA FACTURÓ hold3 (activo=false),
  // una venta offline que intenta facturar el mismo hold3 SÍ debe marcar conflicto 409 y NO duplicar la factura.
  const beforeDup = await readSnapshot(cloud, 'Prueba');
  const cloudProdVer = beforeDup.state.productos.find(p => p.id === prod.result.id).version;
  await writeOperation(cloud, 'POST', '/api/ventas', {
    databaseId, cajaId: cash.result.id, clienteId: cashCustomerId, versionConfiguracion: beforeDup.state.configuracion.version,
    condicion: 'Contado', tipoComprobante: 'B02', metodoPago: 'efectivo',
    esperaId: hold3.result.id, versionEspera: 1,
    items: [{ productoId: prod.result.id, versionProducto: cloudProdVer, nivelPrecio: 'precio1', cantidad: '1' }],
  }, randomUUID(), 'Prueba', actor);

  const localBeforeDup = await engine.snapshot();
  const localProdVerDup = localBeforeDup.state.productos.find(p => p.id === prod.result.id).version;
  await engine.write('POST', '/api/ventas', {
    databaseId, cajaId: cash.result.id, clienteId: cashCustomerId, versionConfiguracion: cfgVer,
    condicion: 'Contado', tipoComprobante: 'B02', metodoPago: 'efectivo',
    esperaId: hold3.result.id, versionEspera: 1,
    items: [{ productoId: prod.result.id, versionProducto: localProdVerDup, nivelPrecio: 'precio1', cantidad: '1' }],
  }, randomUUID(), actor);

  const st3 = await engine.synchronize(remote, actor);
  assert.equal(st3.connection, 'conflict', 'Facturar offline una venta en espera ya facturada en otro equipo SÍ debe marcar conflicto para evitar doble factura');
  assert.equal(st3.pending, 1);
  assert.match(st3.conflict || '', /ya fue facturada o retirada/i);
  const cloudAfter3 = await readSnapshot(cloud, 'Prueba');
  assert.equal(cloudAfter3.state.facturas.length, 4, 'No debe duplicarse la factura de hold3');
});

test('Adelanto de stock en Compras offline sincroniza sobre venta remota concurrente sin duplicar stock y respeta compras en espera', { timeout: 120000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'felix-adv-sync-'));
  const database = await temporaryPostgres();
  const cloud = new pg.Pool({ connectionString: database.connectionString });
  let engine;
  t.after(async () => { await engine?.close(); await cloud.end(); await database.stop(); await rm(directory, { recursive: true, force: true }); });
  await migrateDatabase(cloud);
  const actor = { id: randomUUID(), name: 'Dueño Adelanto', role: 'dueno' };
  const remote = (path, options) => path === '/api/sync/bootstrap' ? readSyncBootstrap(cloud, 'Prueba') : writeSyncOperation(cloud, options.body, 'Prueba', actor);

  const initial = await readSnapshot(cloud, 'Prueba');
  const databaseId = initial.databaseId;
  const sup = await writeOperation(cloud, 'POST', '/api/suplidores', {
    databaseId, nombre: '01 SUPLIDOR ADELANTO',
  }, randomUUID(), 'Prueba', actor);
  const prod = await writeOperation(cloud, 'POST', '/api/productos', {
    databaseId, codigo: 'PAS-ADV-1', nombre: 'Pastilla Adelanto', marca: '', categoria: 'Frenos', ubicacion: '',
    stockMinimo: 2, gravado: false, costo: '100.0000', stock: '7.00', precio1: '180.00', precio2: '150.00', precio3: '150.00',
  }, randomUUID(), 'Prueba', actor);
  const cash = await writeOperation(cloud, 'POST', '/api/caja/abrir', { databaseId, monto: 1000 }, randomUUID(), 'Prueba', actor);

  engine = new DesktopEngine(new DesktopLedger(directory));
  await engine.adopt(await remote('/api/sync/bootstrap'));
  const localInit = await engine.snapshot();
  const cashCustomerId = localInit.state.clientes.find(c => c.esContado).id;
  const localProd = localInit.state.productos.find(p => p.id === prod.result.id);

  // En paralelo en la nube (otro equipo), un cajero vende 2 unidades (stock nube: 7 -> 5)
  const cloudBeforeSale = await readSnapshot(cloud, 'Prueba');
  await writeOperation(cloud, 'POST', '/api/ventas', {
    databaseId, cajaId: cash.result.id, clienteId: cashCustomerId, versionConfiguracion: cloudBeforeSale.state.configuracion.version,
    condicion: 'Contado', tipoComprobante: 'B02', metodoPago: 'efectivo',
    items: [{ productoId: prod.result.id, versionProducto: localProd.version, nivelPrecio: 'precio1', cantidad: '2' }],
  }, randomUUID(), 'Prueba', actor);

  // Offline en escritorio: adelanta +6 unidades en Compras (stock local: 7 -> 13) y sube la factura conciliando los 6 adelantados
  const advRes = await engine.write('PUT', `/api/productos/${prod.result.id}`, {
    databaseId, version: localProd.version,
    codigo: localProd.codigo, nombre: localProd.nombre, marca: '', categoria: 'Frenos', ubicacion: '',
    stockMinimo: 4, gravado: false, costo: '110.0000', deltaStock: '6.00', adelantoCompra: true,
    motivoAjuste: 'Adelanto compra en curso',
    precio1: '200.00', precio2: '170.00', precio3: '170.00',
  }, randomUUID(), actor);
  assert.equal(advRes.state.productos.find(p => p.id === prod.result.id).stock, 13);

  const afterAdv = await engine.snapshot();
  const prodAfterAdv = afterAdv.state.productos.find(p => p.id === prod.result.id);
  await engine.write('POST', '/api/compras', {
    databaseId, suplidorId: sup.result.id, numero: 'FAC-ADV-SYNC-1', condicion: 'Credito',
    items: [{
      productoId: prod.result.id, versionProducto: prodAfterAdv.version,
      codigo: prodAfterAdv.codigo, nombre: prodAfterAdv.nombre,
      cantidad: '6.00', stockAdelantado: '6.00', stockMinimo: '4.00',
      costo: '110.0000', precio1: '200.00', precio2: '170.00', precio3: '170.00',
    }],
  }, randomUUID(), actor);

  const synced = await engine.synchronize(remote, actor);
  assert.equal(synced.pending, 0, `Adelanto + compra offline debe sincronizar sobre venta remota sin conflictos: ${JSON.stringify(synced)}`);
  assert.equal(synced.connection, 'online');

  const cloudFinal = await readSnapshot(cloud, 'Prueba');
  const finalProd = cloudFinal.state.productos.find(p => p.id === prod.result.id);
  assert.equal(finalProd.stock, 11, 'Stock final en nube debe ser 7 - 2 (venta remota) + 6 (compra) = 11 exactos');
  assert.equal(finalProd.precio1, 200);
  assert.equal(finalProd.stockMinimo, 4);

  // Probar compra en espera con stockAdelantado: al retirarla (DELETE) revierte el stock adelantado atómicamente
  await writeOperation(cloud, 'PUT', `/api/productos/${prod.result.id}`, {
    databaseId, version: finalProd.version,
    codigo: finalProd.codigo, nombre: finalProd.nombre, marca: '', categoria: 'Frenos', ubicacion: '',
    stockMinimo: 4, gravado: false, costo: '110.0000', deltaStock: '5.00', adelantoCompra: true,
    precio1: '200.00', precio2: '170.00', precio3: '170.00',
  }, randomUUID(), 'Prueba', actor);
  const held = await writeOperation(cloud, 'POST', '/api/compras-espera', {
    databaseId, etiqueta: 'Compra en espera con adelanto', suplidorId: sup.result.id,
    items: [{ productoId: prod.result.id, codigo: finalProd.codigo, nombre: finalProd.nombre, cantidad: 5, stockAdelantado: 5, costo: '110.0000' }],
  }, randomUUID(), 'Prueba', actor);
  const snapWithHold = await readSnapshot(cloud, 'Prueba');
  assert.equal(snapWithHold.state.productos.find(p => p.id === prod.result.id).stock, 16);
  assert.equal(snapWithHold.state.comprasEspera.find(h => h.id === held.result.id)?.items?.[0]?.stockAdelantado, 5);

  await writeOperation(cloud, 'DELETE', `/api/compras-espera/${held.result.id}`, {
    databaseId, version: 1,
  }, randomUUID(), 'Prueba', actor);
  const snapAfterDel = await readSnapshot(cloud, 'Prueba');
  assert.equal(snapAfterDel.state.productos.find(p => p.id === prod.result.id).stock, 11, 'Retirar una compra en espera debe revertir las 5 unidades adelantadas (16 -> 11)');

  // Verificar que el respaldo completo pasa todas las invariantes de movimientos_inventario
  const backup = await readSnapshot(cloud, 'Prueba', true);
  const restored = await writeOperation(cloud, 'POST', '/api/restore', {
    databaseId: snapAfterDel.databaseId, revision: snapAfterDel.revision, backup,
  }, randomUUID(), 'Prueba', actor);
  assert.equal(restored.state.productos.find(p => p.id === prod.result.id).stock, 11);
});
