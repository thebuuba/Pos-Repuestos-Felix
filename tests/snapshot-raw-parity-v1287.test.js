import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import pg from 'pg';
import { temporaryPostgres } from './postgres.js';
import { migrateDatabase } from '../src/db/migrations.js';
import { readSnapshot, writeOperation } from '../src/pos/store.js';
import { readSyncBootstrap } from '../src/pos/sync-operations.js';
import { redactSnapshotForRole } from '../src/pos/roles.js';
import { CURRENT_BACKUP_VERSION, backupLayout, exportBackupRaw, rows, tables } from '../src/pos/relational-backup.js';
import { bootstrapTag } from '../src/pos/state-tag.js';
import { DesktopLedger } from '../src/desktop/ledger.js';
import { DesktopEngine } from '../src/desktop/engine.js';
import { RemoteClient, passwordRecord, tokenHash } from '../src/desktop/credentials.js';
import { desktopServer } from '../src/desktop/server.js';

let database, pool;
const ownerActor = { id: randomUUID(), name: 'felix', role: 'dueno' };

async function write(path, payload, method = 'POST') {
  const current = await readSnapshot(pool, 'Paridad');
  return writeOperation(
    pool,
    method,
    path,
    { ...payload, databaseId: current.databaseId },
    randomUUID(),
    'Paridad',
    ownerActor,
  );
}

before(async () => {
  database = await temporaryPostgres();
  pool = new pg.Pool({ connectionString: database.connectionString });
  await migrateDatabase(pool);

  // Poblar >10 artículos para comprobar orden numérico de IDs (9 antes de 10 y 11) en exportBackupRaw.
  const productIds = [];
  for (let i = 1; i <= 12; i++) {
    const res = await write('/api/productos', {
      codigo: `COD-${String(i).padStart(3, '0')}`,
      referencia: `REF-${i}`,
      codigosAlternativos: i === 1 ? ['ALT-001', 'ALT-002'] : [],
      nombre: `Repuesto Prueba ${i}`,
      marca: 'MarcaTest',
      categoria: 'Motor',
      ubicacion: `A-${i}`,
      costo: '100.1250',
      precio1: '200.5000',
      precio2: '180.0000',
      precio3: '160.0000',
      stock: '25.50',
      stockMinimo: '5',
      gravado: i % 2 === 1,
      notificarMinimo: true,
    });
    productIds.push(res.result.id);
  }

  // Configuración con billetes opcionales y color de tema.
  const snapCfg = await readSnapshot(pool, 'Paridad');
  await write('/api/configuracion', {
    version: snapCfg.state.configuracionVersion,
    empresa: 'Repuestos Paridad SRL',
    billetesAperturaOpcionales: [200, 1000],
    colorTema: '#1d4ed8',
  }, 'PUT');

  // Cliente con crédito bloqueado y cliente con crédito habilitado.
  const blockedCustomer = await write('/api/clientes', {
    nombre: 'Cliente Sin Crédito',
    tel: '809-555-0001',
    limiteCredito: '5000',
    permiteCredito: false,
  });
  const creditCustomer = await write('/api/clientes', {
    nombre: 'Cliente Con Crédito',
    tel: '809-555-0002',
    limiteCredito: '50000',
    permiteCredito: true,
  });
  assert.ok(blockedCustomer.result.id);

  // Abrir turno de caja con desglose.
  const opened = await write('/api/caja/abrir', {
    monto: '1200',
    desgloseEfectivo: { 1000: 1, 200: 1 },
  });
  const cajaId = opened.result.id;

  // Venta al contado con cheque + referencia y venta a crédito + devolución parcial + abono.
  const snap1 = await readSnapshot(pool, 'Paridad');
  const p1 = snap1.state.productos[0];
  const p2 = snap1.state.productos[1];
  const saleCheque = await write('/api/ventas', {
    cajaId,
    clienteId: snap1.state.clientes.find(c => c.esContado).id,
    condicion: 'Contado',
    tipoComprobante: 'B02',
    metodoPago: 'cheque',
    referenciaPago: 'CHQ-9988',
    versionConfiguracion: snap1.state.configuracionVersion,
    items: [{ productoId: p1.id, versionProducto: p1.version, cantidad: '2', nivelPrecio: 'precio1' }],
  });

  const snap2 = await readSnapshot(pool, 'Paridad');
  const p1v2 = snap2.state.productos.find(p => p.id === p1.id);
  const saleCredit = await write('/api/ventas', {
    cajaId,
    clienteId: creditCustomer.result.id,
    condicion: 'Credito',
    tipoComprobante: 'B02',
    metodoPago: 'credito',
    versionConfiguracion: snap2.state.configuracionVersion,
    items: [
      { productoId: p1v2.id, versionProducto: p1v2.version, cantidad: '3', nivelPrecio: 'precio1' },
      { productoId: p2.id, versionProducto: p2.version, cantidad: '1', nivelPrecio: 'precio2' },
    ],
  });

  // Devolución parcial en la venta a crédito.
  const snap3 = await readSnapshot(pool, 'Paridad');
  const creditSaleRow = snap3.state.facturas.find(f => f.id === saleCredit.result.id);
  await write(`/api/ventas/${creditSaleRow.id}/devolver`, {
    version: creditSaleRow.version,
    metodoReembolso: 'credito',
    motivo: 'Pieza equivocada',
    items: [{ ventaDetalleId: creditSaleRow.items[0].id, cantidad: '1' }],
  });

  // Abono con ajuste de centavos.
  const snap4 = await readSnapshot(pool, 'Paridad');
  const creditSaleAfterReturn = snap4.state.facturas.find(f => f.id === saleCredit.result.id);
  await write('/api/cuentas/cobros', {
    ventaId: creditSaleAfterReturn.id,
    version: creditSaleAfterReturn.version,
    cajaId,
    metodoPago: 'efectivo',
    monto: '100.00',
    referencia: 'REC-1',
    nota: 'Abono prueba',
  });

  // Anular la venta de cheque.
  const snap5 = await readSnapshot(pool, 'Paridad');
  const chequeSaleRow = snap5.state.facturas.find(f => f.id === saleCheque.result.id);
  await write(`/api/ventas/${chequeSaleRow.id}/anular`, {
    version: chequeSaleRow.version,
    motivo: 'Anulación de paridad',
  });
});

after(async () => {
  await pool?.end();
  await database?.stop();
});

test('snapshotRawJson tiene paridad exacta con snapshot + redactSnapshotForRole para dueño y cajero (compacto y completo)', async () => {
  for (const compact of [false, true]) {
    for (const role of ['dueno', 'cajero']) {
      const standard = redactSnapshotForRole(
        await readSnapshot(pool, 'Paridad', false, undefined, { compact }),
        role,
      );
      const raw = await readSnapshot(pool, 'Paridad', false, undefined, { compact, role, rawJson: true });
      assert.equal(typeof raw.rawJson, 'string');
      assert.equal(raw.databaseId, standard.databaseId);
      assert.equal(raw.revision, standard.revision);
      const parsed = JSON.parse(raw.rawJson);
      assert.deepEqual(parsed, standard, `Diferencia en snapshotRawJson para compact=${compact}, role=${role}`);
    }
  }
});

test('readSyncBootstrap rawJson (minimal, dueno) tiene paridad exacta con readSyncBootstrap estándar y respeta orden numérico de IDs', async () => {
  for (const backupVersion of [CURRENT_BACKUP_VERSION, 9]) {
    const standard = await readSyncBootstrap(pool, 'Paridad', undefined, {
      backupVersion,
      minimal: true,
      rawJson: false,
      role: 'dueno',
    });
    const raw = await readSyncBootstrap(pool, 'Paridad', undefined, {
      backupVersion,
      minimal: true,
      rawJson: true,
      role: 'dueno',
    });
    assert.equal(typeof raw.rawJson, 'string');
    const parsed = JSON.parse(raw.rawJson);
    // Validar el respaldo con backupLayout y comprobar orden estrictamente numérico (1..12).
    backupLayout(parsed.backup);
    const ids = parsed.backup.tables.productos.map(p => Number(p.id));
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
    assert.ok(ids.length >= 12 && ids.at(-1) >= 12);

    // Normalizar exportedAt (timestamp del instante de exportación) y comparar todo lo demás.
    parsed.backup.exportedAt = standard.backup.exportedAt;
    assert.deepEqual(parsed, standard, `Diferencia en bootstrapRawJson para backupVersion=${backupVersion}`);
  }
});

test('exportBackupRaw tiene paridad exacta tabla por tabla contra rows() legado en las 27 tablas (incluyendo vacías y NULLs)', async () => {
  const client = await pool.connect();
  try {
    const raw = await exportBackupRaw(client, CURRENT_BACKUP_VERSION);
    assert.equal(raw.version, CURRENT_BACKUP_VERSION);
    for (const [table, columns] of Object.entries(tables)) {
      const legacyRows = await rows(client, table, true, undefined, columns);
      const rawRows = JSON.parse(raw.tableJson[table]);
      assert.deepEqual(rawRows, legacyRows, `Diferencia en tabla ${table}`);
    }
  } finally {
    client.release();
  }
});

test('readSyncBootstrap incluye rol en el ETag del cuerpo JSON para cajero (evitando re-descarga continua)', async () => {
  const ownerBoot = await readSyncBootstrap(pool, 'Paridad', undefined, { backupVersion: CURRENT_BACKUP_VERSION, minimal: true, role: 'dueno' });
  const cashierBoot = await readSyncBootstrap(pool, 'Paridad', undefined, { backupVersion: CURRENT_BACKUP_VERSION, minimal: true, role: 'cajero' });
  assert.equal(ownerBoot.etag, bootstrapTag({ ...ownerBoot.snapshot, role: 'dueno', backupVersion: CURRENT_BACKUP_VERSION }));
  assert.equal(cashierBoot.etag, bootstrapTag({ ...cashierBoot.snapshot, role: 'cajero', backupVersion: CURRENT_BACKUP_VERSION }));
  assert.notEqual(ownerBoot.etag, cashierBoot.etag);
});

test('desktopServer omite /api/account redundante en ticks de fondo, fuerza needsRefresh en cambio de rol y revoca ante rotación concurrente con usuario ajeno', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'felix-bg-sync-'));
  const ledger = new DesktopLedger(directory);
  const profile = {
    id: 'user-owner-1',
    username: 'felix',
    name: 'felix',
    role: 'dueno',
    generation: 'gen-1',
    allowOffline: true,
    onlineAt: Date.now(),
    ...passwordRecord('clave-prueba-123'),
  };
  ledger.set('profile', profile);
  ledger.set('remoteCookie', '__Host-felix-session=ok');
  ledger.set('databaseId', randomUUID());
  ledger.set('revision', 1);
  ledger.set('remoteRevision', 1);
  ledger.set('bootstrapEtag', '"sync-etag-dueno"');
  ledger.database.prepare('INSERT INTO sessions VALUES(?,?,?)').run(tokenHash('tok-bg'), profile.id, Date.now() + 600_000);

  let headerUserId = profile.id;
  let headerRole = 'dueno';
  let sendExtraCookie = '';
  const paths = [];
  let bootstrapCalls = 0;
  let adoptedCount = 0;
  const remote = new RemoteClient(ledger, {
    origin: 'https://synthetic.invalid',
    secrets: { unprotect: async v => v, protect: async v => v },
    fetcher: async (url, init) => {
      const p = new URL(url).pathname;
      paths.push(p);
      if (p === '/api/account') {
        return Response.json({ id: headerUserId, username: 'felix', role: headerRole }, {
          headers: { 'X-Felix-User-Id': headerUserId, 'X-Felix-Role': headerRole },
        });
      }
      if (p === '/api/sync/bootstrap') {
        bootstrapCalls++;
        const sentEtag = init?.headers?.['If-None-Match'] || null;
        const headers = {
          ETag: headerRole === 'cajero' ? '"sync-etag-cajero"' : '"sync-etag-dueno"',
          'X-Felix-User-Id': headerUserId,
          'X-Felix-Role': headerRole,
          ...(sendExtraCookie ? { 'Set-Cookie': sendExtraCookie } : {}),
        };
        if (sentEtag === headers.ETag) {
          return new Response(null, { status: 304, headers });
        }
        return Response.json({ ok: true, role: headerRole }, { status: 200, headers });
      }
      return Response.json({ error: 'unexpected' }, { status: 404 });
    },
  });
  const engine = {
    ledger,
    pool: {},
    connection: 'offline',
    lastError: null,
    tail: Promise.resolve(),
    serial: DesktopEngine.prototype.serial,
    status: () => ({ connection: engine.connection }),
    async synchronize(req) {
      const etag = !ledger.get('needsRefresh') && ledger.get('bootstrapEtag');
      const res = await req('/api/sync/bootstrap', { ...(etag ? { etag } : {}) });
      if (!res.notModified) {
        adoptedCount++;
        ledger.set('needsRefresh', false);
        ledger.set('bootstrapEtag', res.role === 'cajero' ? '"sync-etag-cajero"' : '"sync-etag-dueno"');
      }
      engine.connection = 'online';
      return engine.status();
    },
  };

  t.mock.timers.enable({ apis: ['setInterval'] });
  const server = desktopServer(engine, remote, directory);
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(async () => {
    t.mock.timers.reset();
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await engine.tail;
    ledger.close();
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    await rm(directory, { recursive: true, force: true });
  });

  // Sincronización inicial al arrancar (sí consulta /api/account una vez).
  await new Promise(r => setTimeout(r, 80));
  assert.deepEqual(paths, ['/api/account', '/api/sync/bootstrap']);
  assert.equal(engine.connection, 'online');

  // Tick de fondo (6s) con mismo rol -> omite /api/account, solo /api/sync/bootstrap (304).
  paths.length = 0;
  t.mock.timers.tick(6000);
  await new Promise(r => setTimeout(r, 80));
  assert.deepEqual(paths, ['/api/sync/bootstrap']);
  assert.equal(adoptedCount, 0);

  // Degradación dueno -> cajero en tick de fondo: marca needsRefresh, borra bootstrapEtag y adopta respaldo redactado.
  paths.length = 0;
  headerRole = 'cajero';
  t.mock.timers.tick(6000);
  await new Promise(r => setTimeout(r, 80));
  assert.equal(paths.includes('/api/account'), false);
  assert.equal(ledger.get('profile').role, 'cajero');
  assert.equal(adoptedCount >= 1, true);
  assert.equal(ledger.get('bootstrapEtag'), '"sync-etag-cajero"');

  // Si cambia X-Felix-User-Id junto con un Set-Cookie nuevo (o expirado), NO persiste la cookie ajena y revoca al instante.
  paths.length = 0;
  const adoptedBefore = adoptedCount;
  headerUserId = 'other-user-999';
  sendExtraCookie = '__Host-felix-session=foreign-stolen; Path=/';
  t.mock.timers.tick(6000);
  await new Promise(r => setTimeout(r, 80));
  assert.deepEqual(paths, ['/api/sync/bootstrap']);
  assert.equal(adoptedCount, adoptedBefore);
  assert.equal(ledger.get('profile').allowOffline, false);
  assert.equal(ledger.get('remoteCookie'), null);
  assert.ok(bootstrapCalls >= 4);
});
