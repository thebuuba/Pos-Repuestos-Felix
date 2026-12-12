import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { chromium } from 'playwright-core';
import { buildOperational } from '../scripts/build-operational.mjs';
import { migrateDatabase } from '../src/db/migrations.js';
import { createApp } from '../src/server.js';
import { readCashClosureDetail, readSnapshot, writeOperation } from '../src/pos/store.js';
import { distributeCashCentsAdjustments } from '../src/pos/account-operations.js';
import { CURRENT_BACKUP_VERSION } from '../src/pos/relational-backup.js';
import { readSyncBootstrap, writeSyncOperation } from '../src/pos/sync-operations.js';
import { allowedOperation, redactBackupTablesForRole, redactSnapshotForRole } from '../src/pos/roles.js';
import { DesktopLedger } from '../src/desktop/ledger.js';
import { DesktopEngine } from '../src/desktop/engine.js';
import { temporaryPostgres } from './postgres.js';

const ownerActor = { id: 'owner-1273', name: 'Dueño Prueba', role: 'dueno' };
const EVIDENCE_DIR = process.env.EVIDENCE_DIR || '';

test('unit: distributeCashCentsAdjustments distribuye ajustes de centavos con exactitud en 1 y múltiples facturas', () => {
  // 1 factura redondeando hacia abajo (1245.65 -> 1245.00, ajuste -0.65)
  assert.deepEqual(distributeCashCentsAdjustments([124565n], 124500n), [-65n]);
  // 1 factura redondeando hacia arriba (1245.65 -> 1246.00, ajuste +0.35)
  assert.deepEqual(distributeCashCentsAdjustments([124565n], 124600n), [35n]);
  // Balance menor a RD$ 1 (0.65 -> 0.00 y 1.00)
  assert.deepEqual(distributeCashCentsAdjustments([65n], 0n), [-65n]);
  assert.deepEqual(distributeCashCentsAdjustments([65n], 100n), [35n]);

  // 3 facturas con .40 + .40 + .40 = 601.20 -> efectivo 601.00 (ajuste total -0.20)
  const items = [10040n, 20040n, 30040n];
  const down = distributeCashCentsAdjustments(items, 60100n);
  assert.equal(down.reduce((a, b) => a + b, 0n), -20n);
  for (let i = 0; i < items.length; i++) {
    assert.ok(down[i] >= -99n && down[i] <= 99n, 'Cada ajuste debe estar en [-0.99, 0.99]');
    assert.ok((items[i] + down[i]) >= 0n && (items[i] + down[i]) % 100n === 0n, 'Cada fila debe quedar en pesos enteros');
  }

  // 3 facturas con .40 + .40 + .40 = 601.20 -> efectivo 602.00 (ajuste total +0.80)
  const up = distributeCashCentsAdjustments(items, 60200n);
  assert.equal(up.reduce((a, b) => a + b, 0n), 80n);
  for (let i = 0; i < items.length; i++) {
    assert.ok(up[i] >= -99n && up[i] <= 99n);
    assert.ok((items[i] + up[i]) >= 0n && (items[i] + up[i]) % 100n === 0n);
  }

  // 4 facturas con .90 cada una -> suma 403.60 -> efectivo 403.00 (ajuste -0.60) y 404.00 (+0.40)
  const four = [10090n, 10090n, 10090n, 10090n];
  for (const target of [40300n, 40400n]) {
    const adjs = distributeCashCentsAdjustments(four, target);
    assert.equal(adjs.reduce((a, b) => a + b, 0n), target - 40360n);
    for (let i = 0; i < four.length; i++) {
      assert.ok(adjs[i] >= -99n && adjs[i] <= 99n);
      assert.equal((four[i] + adjs[i]) % 100n, 0n);
    }
  }

  // Rechaza efectivo con centavos o ajuste fuera de +-0.99
  assert.throws(() => distributeCashCentsAdjustments([10050n], 10050n));
  assert.throws(() => distributeCashCentsAdjustments([10050n], 9900n));
  assert.throws(() => distributeCashCentsAdjustments([10050n], 10200n));
});

test('backend + SQLite offline + respaldo v18: pago múltiple, Cheque, ajuste de centavos y devoluciones de compra', { timeout: 120000 }, async (t) => {
  const db = await temporaryPostgres();
  const pool = new pg.Pool({ connectionString: db.connectionString });
  const deskDir = await mkdtemp(path.join(tmpdir(), 'felix-desk-v1273-'));
  let deskEngine = null;
  let deskLedger = null;
  t.after(async () => {
    await deskEngine?.close().catch(() => {});
    try { deskLedger?.close(); } catch { /* closed */ }
    await rm(deskDir, { recursive: true, force: true }).catch(() => {});
    await pool.end().catch(() => {});
    await db.stop().catch(() => {});
  });

  await migrateDatabase(pool);
  const write = async (method, urlPath, payload) => {
    const snap = await readSnapshot(pool, 'Nube');
    return writeOperation(pool, method, urlPath, { databaseId: snap.databaseId, ...payload }, randomUUID(), 'Nube', ownerActor, {
      deltaBaseRevision: snap.revision,
    });
  };

  // Abrir caja con RD$ 1,000
  const turn = await write('POST', '/api/caja/abrir', { monto: '1000' });
  const cajaId = turn.result.id;
  const init = await readSnapshot(pool, 'Nube');

  const cust = await write('POST', '/api/clientes', { nombre: 'Taller Los Primos', rnc: '101223344', tel: '809-555-2020' });
  const clienteId = cust.result.id;
  const sup = await write('POST', '/api/suplidores', { nombre: '01 Importadora Central', rnc: '130998877', tel: '809-555-3030', diasCredito: 30 });
  const suplidorId = sup.result.id;

  const prod = await write('POST', '/api/productos', {
    codigo: 'FLT-100',
    nombre: 'Filtro Aceite Premium',
    costo: '100.35',
    precio1: '200',
    precio2: '180',
    precio3: '150',
    stock: '20',
    gravado: false,
  });
  const productoId = prod.result.id;

  // 1. Venta al contado con Cheque y referencia
  const chequeSale = await write('POST', '/api/ventas', {
    clienteId: init.state.clientes.find((c) => c.esContado).id,
    condicion: 'Contado',
    tipoComprobante: 'B02',
    cajaId,
    metodoPago: 'cheque',
    referenciaPago: 'CH-88991',
    items: [{ productoId, cantidad: '2', nivelPrecio: 'precio1' }],
  });
  assert.equal(chequeSale.changes.caja.summary.chequeSales, 400);
  assert.equal(chequeSale.changes.caja.summary.expected, 1000, 'Cheque no altera el efectivo físico en caja');
  const savedChequeSale = (await readSnapshot(pool, 'Nube')).state.facturas.find((f) => f.id === chequeSale.result.id);
  assert.equal(savedChequeSale.metodoPago, 'cheque');
  assert.equal(savedChequeSale.referenciaPago, 'CH-88991');

  // 2. Tres facturas a crédito (200, 180, 150) + abonos parciales con centavos vía transferencia
  //    dejando saldos con centavos reales: 199.65 + 179.70 + 150.00 = 529.35
  const s1 = await write('POST', '/api/ventas', {
    clienteId, condicion: 'Credito', tipoComprobante: 'B02', cajaId, metodoPago: 'credito',
    items: [{ productoId, cantidad: '1', nivelPrecio: 'precio1' }],
  });
  const s2 = await write('POST', '/api/ventas', {
    clienteId, condicion: 'Credito', tipoComprobante: 'B02', cajaId, metodoPago: 'credito',
    items: [{ productoId, cantidad: '1', nivelPrecio: 'precio2' }],
  });
  const s3 = await write('POST', '/api/ventas', {
    clienteId, condicion: 'Credito', tipoComprobante: 'B02', cajaId, metodoPago: 'credito',
    items: [{ productoId, cantidad: '1', nivelPrecio: 'precio3' }],
  });
  let snap = await readSnapshot(pool, 'Nube');
  await write('POST', '/api/cuentas/cobros', {
    ventaId: s1.result.id,
    version: snap.state.facturas.find((f) => f.id === s1.result.id).version,
    monto: '0.35',
    metodoPago: 'transferencia',
    nota: 'Abono',
  });
  snap = await readSnapshot(pool, 'Nube');
  await write('POST', '/api/cuentas/cobros', {
    ventaId: s2.result.id,
    version: snap.state.facturas.find((f) => f.id === s2.result.id).version,
    monto: '0.30',
    metodoPago: 'transferencia',
    nota: 'Abono',
  });

  snap = await readSnapshot(pool, 'Nube');
  const f1 = snap.state.facturas.find((f) => f.id === s1.result.id);
  const f2 = snap.state.facturas.find((f) => f.id === s2.result.id);
  const f3 = snap.state.facturas.find((f) => f.id === s3.result.id);

  // 3. Cobro múltiple de las 3 facturas en EFECTIVO con ajuste de centavos (-0.35 -> entra RD$ 529 exactos a caja)
  const batchCobro = await write('POST', '/api/cuentas/cobros', {
    documentos: [
      { ventaId: f1.id, version: f1.version, monto: '199.65' },
      { ventaId: f2.id, version: f2.version, monto: '179.70' },
      { ventaId: f3.id, version: f3.version, monto: '150.00' },
    ],
    metodoPago: 'efectivo',
    cajaId,
    ajusteCentavos: '-0.35',
    loteId: 'LOTE-CXC-01',
    nota: 'Saldo',
  });
  assert.equal(batchCobro.result.ids.length, 3);
  assert.equal(batchCobro.result.loteId, 'LOTE-CXC-01');
  assert.equal(batchCobro.changes.caja.summary.cobros, 529);
  assert.equal(batchCobro.changes.caja.summary.expected, 1529, 'Caja debe mantenerse en pesos enteros exactos');

  snap = await readSnapshot(pool, 'Nube');
  assert.equal(snap.state.clientes.find((c) => c.id === clienteId).deuda, 0);
  const loteAbonos = snap.state.abonos.filter((a) => a.loteId === 'LOTE-CXC-01');
  assert.equal(loteAbonos.length, 3);
  assert.equal(Math.round(loteAbonos.reduce((s, a) => s + a.ajusteCentavos, 0) * 100), -35);

  // 4. Compras a crédito con centavos: 2 facturas (150.45 + 250.25 = 400.70) + 1 factura para devolver
  const p1 = await write('POST', '/api/compras', {
    suplidorId, numero: 'SUP-A1', condicion: 'Credito',
    items: [{ productoId, versionProducto: snap.state.productos.find((p) => p.id === productoId).version, codigo: 'FLT-100', nombre: 'Filtro Aceite Premium', cantidad: '1', costo: '150.45', precio1: '200.35', precio2: '180.30', precio3: '150.00' }],
  });
  snap = await readSnapshot(pool, 'Nube');
  const p2 = await write('POST', '/api/compras', {
    suplidorId, numero: 'SUP-A2', condicion: 'Credito',
    items: [{ productoId, versionProducto: snap.state.productos.find((p) => p.id === productoId).version, codigo: 'FLT-100', nombre: 'Filtro Aceite Premium', cantidad: '1', costo: '250.25', precio1: '200.35', precio2: '180.30', precio3: '150.00' }],
  });
  snap = await readSnapshot(pool, 'Nube');
  const p3 = await write('POST', '/api/compras', {
    suplidorId, numero: 'SUP-RET', condicion: 'Credito',
    items: [{ productoId, versionProducto: snap.state.productos.find((p) => p.id === productoId).version, codigo: 'FLT-100', nombre: 'Filtro Aceite Premium', cantidad: '4', costo: '100.00', precio1: '200.35', precio2: '180.30', precio3: '150.00' }],
  });
  snap = await readSnapshot(pool, 'Nube');
  const c1 = snap.state.compras.find((c) => c.id === p1.result.id);
  const c2 = snap.state.compras.find((c) => c.id === p2.result.id);
  const c3 = snap.state.compras.find((c) => c.id === p3.result.id);

  // 5. Pago múltiple de CxP en EFECTIVO redondeando ARRIBA (+0.30 -> salen RD$ 401 exactos de caja)
  const batchPago = await write('POST', '/api/cuentas/pagos', {
    documentos: [
      { compraId: c1.id, version: c1.version, monto: '150.45' },
      { compraId: c2.id, version: c2.version, monto: '250.25' },
    ],
    metodoPago: 'efectivo',
    cajaId,
    ajusteCentavos: '0.30',
    loteId: 'LOTE-CXP-01',
    nota: 'Saldo',
  });
  assert.equal(batchPago.result.ids.length, 2);
  assert.equal(batchPago.changes.caja.summary.pagos, 401);
  assert.equal(batchPago.changes.caja.summary.expected, 1128); // 1529 - 401 = 1128 exactos

  // 6. Devolución parcial al suplidor (1 ud a crédito rebaja CxP + 1 ud en efectivo entra a caja)
  const stockBeforeReturn = snap.state.productos.find((p) => p.id === productoId).stock;
  const retCred = await write('POST', `/api/compras/${c3.id}/devolver`, {
    version: c3.version,
    motivo: 'Pieza golpeada en transporte',
    metodoReembolso: 'credito',
    items: [{ compraDetalleId: c3.items[0].id, cantidad: '1' }],
  });
  assert.equal(retCred.result.total, 100);
  snap = await readSnapshot(pool, 'Nube');
  assert.equal(snap.state.productos.find((p) => p.id === productoId).stock, stockBeforeReturn - 1);
  assert.equal(snap.state.suplidores.find((s) => s.id === suplidorId).deuda, 300);
  const c3After = snap.state.compras.find((c) => c.id === c3.id);
  assert.equal(c3After.devuelto, 100);
  assert.equal(c3After.devueltoCredito, 100);
  assert.equal(c3After.items[0].devuelto, 1);

  // Anular una compra que ya tiene devoluciones debe rechazarse con 409
  await assert.rejects(
    write('POST', `/api/compras/${c3.id}/anular`, { version: c3After.version, motivo: 'Intento anular' }),
    (err) => err.status === 409,
  );

  // Pago con Cheque en CxP (RD$ 100 de los RD$ 300 restantes)
  const checkPay = await write('POST', '/api/cuentas/pagos', {
    compraId: c3.id,
    version: c3After.version,
    monto: '100',
    metodoPago: 'cheque',
    referencia: 'CH-PROV-77',
    nota: 'Abono',
  });
  assert.equal(checkPay.changes.caja, undefined, 'Pago con cheque en CxP no altera caja ni envía delta de caja');
  assert.equal((await readSnapshot(pool, 'Nube')).state.caja.summary.expected, 1128, 'Pago con cheque no toca efectivo de caja');

  // Segunda devolución al suplidor con reembolso en efectivo (1 ud = RD$ 100 entra a caja)
  snap = await readSnapshot(pool, 'Nube');
  const c3AfterPay = snap.state.compras.find((c) => c.id === c3.id);
  const retCash = await write('POST', `/api/compras/${c3.id}/devolver`, {
    version: c3AfterPay.version,
    motivo: 'Reembolso efectivo suplidor',
    metodoReembolso: 'efectivo',
    cajaId,
    items: [{ compraDetalleId: c3.items[0].id, cantidad: '1' }],
  });
  assert.ok(retCash.result.movimientoCajaId > 0);
  assert.equal(retCash.changes.caja.summary.entradas, 100);
  assert.equal(retCash.changes.caja.summary.expected, 1228);

  // 7. Permisos y redacción para rol Cajero
  assert.equal(allowedOperation('cajero', 'POST', `/api/compras/${c3.id}/devolver`), false);
  assert.equal(allowedOperation('cajero', 'POST', '/api/cuentas/cobros'), true);
  const fullSnap = await readSnapshot(pool, 'Nube');
  const cashierSnap = redactSnapshotForRole(fullSnap, 'cajero');
  assert.equal(cashierSnap.state.compras.length, 0);
  assert.equal(cashierSnap.state.movimientos.some((m) => m.tipo === 'devolucion_compra'), false);
  const fullBackup = await readSnapshot(pool, 'Nube', true);
  assert.equal(fullBackup.version, CURRENT_BACKUP_VERSION);
  assert.equal(fullBackup.tables.devoluciones_compra.length, 2);
  const cashierBackup = redactBackupTablesForRole(fullBackup, 'cajero');
  assert.equal(cashierBackup.tables.devoluciones_compra.length, 0);
  assert.equal(cashierBackup.tables.devoluciones_compra_items.length, 0);

  // 8. Sincronización OFFLINE en Windows SQLite (DesktopLedger + DesktopEngine)
  // Crear 2 ventas crédito adicionales + abonos parciales con centavos para cobrarlas en lote OFFLINE
  const s4 = await write('POST', '/api/ventas', {
    clienteId, condicion: 'Credito', tipoComprobante: 'B02', cajaId, metodoPago: 'credito',
    items: [{ productoId, cantidad: '1', nivelPrecio: 'precio1' }],
  });
  const s5 = await write('POST', '/api/ventas', {
    clienteId, condicion: 'Credito', tipoComprobante: 'B02', cajaId, metodoPago: 'credito',
    items: [{ productoId, cantidad: '1', nivelPrecio: 'precio2' }],
  });
  snap = await readSnapshot(pool, 'Nube');
  await write('POST', '/api/cuentas/cobros', {
    ventaId: s4.result.id,
    version: snap.state.facturas.find((f) => f.id === s4.result.id).version,
    monto: '0.35',
    metodoPago: 'transferencia',
    nota: 'Abono',
  });
  snap = await readSnapshot(pool, 'Nube');
  await write('POST', '/api/cuentas/cobros', {
    ventaId: s5.result.id,
    version: snap.state.facturas.find((f) => f.id === s5.result.id).version,
    monto: '0.30',
    metodoPago: 'transferencia',
    nota: 'Abono',
  });

  deskLedger = new DesktopLedger(deskDir);
  deskEngine = new DesktopEngine(deskLedger);
  await deskEngine.adopt(await readSyncBootstrap(pool, 'Nube', undefined, { backupVersion: CURRENT_BACKUP_VERSION }));
  const localSnap1 = await deskEngine.snapshot();

  // Offline A: venta con Cheque
  await deskEngine.write('POST', '/api/ventas', {
    databaseId: localSnap1.databaseId,
    clienteId: localSnap1.state.clientes.find((c) => c.esContado).id,
    condicion: 'Contado',
    tipoComprobante: 'B02',
    cajaId,
    metodoPago: 'cheque',
    referenciaPago: 'CH-OFFLINE-1',
    versionConfiguracion: localSnap1.state.configuracion.version,
    items: [{ productoId, versionProducto: localSnap1.state.productos.find((p) => p.id === productoId).version, cantidad: '1', nivelPrecio: 'precio3' }],
  }, randomUUID(), ownerActor);

  // Offline B: cobro múltiple de 2 facturas con ajuste de centavos (-0.35 -> RD$ 379 exactos)
  const localSnap2 = await deskEngine.snapshot();
  const lf4 = localSnap2.state.facturas.find((f) => f.id === s4.result.id);
  const lf5 = localSnap2.state.facturas.find((f) => f.id === s5.result.id);
  await deskEngine.write('POST', '/api/cuentas/cobros', {
    databaseId: localSnap2.databaseId,
    documentos: [
      { ventaId: lf4.id, version: lf4.version, monto: '199.65' },
      { ventaId: lf5.id, version: lf5.version, monto: '179.70' },
    ],
    metodoPago: 'efectivo',
    cajaId,
    ajusteCentavos: '-0.35',
    loteId: 'LOTE-OFFLINE-1',
    nota: 'Saldo',
  }, randomUUID(), ownerActor);

  // Offline C: devolución parcial al suplidor sobre c3 (1 ud a crédito = RD$ 100)
  const localSnap3 = await deskEngine.snapshot();
  const lc3 = localSnap3.state.compras.find((c) => c.id === c3.id);
  await deskEngine.write('POST', `/api/compras/${lc3.id}/devolver`, {
    databaseId: localSnap3.databaseId,
    version: lc3.version,
    motivo: 'Devolución offline al suplidor',
    metodoReembolso: 'credito',
    items: [{ compraDetalleId: lc3.items[0].id, cantidad: '1' }],
  }, randomUUID(), ownerActor);

  assert.equal(deskEngine.status().pending, 3);
  const remote = async (urlPath, opts = {}) => {
    if (urlPath === '/api/sync/bootstrap') {
      return readSyncBootstrap(pool, 'Nube', undefined, { backupVersion: CURRENT_BACKUP_VERSION });
    }
    return writeSyncOperation(pool, opts.body, 'Nube', ownerActor, {
      receiptOnly: Boolean(opts.receiptOnly),
      backupVersion: opts.backupVersion ?? CURRENT_BACKUP_VERSION,
    });
  };
  const syncedStatus = await deskEngine.synchronize(remote, ownerActor);
  assert.equal(syncedStatus.connection, 'online', syncedStatus.error || syncedStatus.conflict || 'Sync debe ser online');
  assert.equal(syncedStatus.pending, 0);
  assert.equal(syncedStatus.conflict, null);

  // Verificar detalle de cierre de caja con chequeSales y cobros con ajuste de centavos
  const cloudAfterSync = await readSnapshot(pool, 'Nube');
  assert.equal(cloudAfterSync.state.caja.summary.chequeSales, 550); // 400 + 150
  assert.equal(cloudAfterSync.state.caja.summary.expected, 1607); // 1228 + 379 exactos
  assert.equal(cloudAfterSync.state.compras.find((c) => c.id === c3.id).devoluciones.length, 3);
  const closureDetail = await readCashClosureDetail(pool, cajaId, { role: 'dueno' });
  assert.equal(closureDetail.summary.chequeSales, 550);
  assert.equal(closureDetail.summary.expected, 1607);

  // 9. Exportar respaldo v18 y restaurar en una base PostgreSQL limpia
  const exportedV18 = await readSnapshot(pool, 'Nube', true);
  assert.equal(exportedV18.version, CURRENT_BACKUP_VERSION);
  assert.equal(exportedV18.tables.devoluciones_compra.length, 3);
  assert.ok(exportedV18.tables.abonos_cuentas.some((a) => a.lote_id === 'LOTE-OFFLINE-1'));
  assert.ok(exportedV18.tables.ventas.some((v) => v.metodo_pago === 'cheque' && v.referencia_pago === 'CH-OFFLINE-1'));

  const db2 = await temporaryPostgres();
  const pool2 = new pg.Pool({ connectionString: db2.connectionString });
  t.after(async () => {
    await pool2.end().catch(() => {});
    await db2.stop().catch(() => {});
  });
  await migrateDatabase(pool2);
  const init2 = await readSnapshot(pool2, 'Restaurada');
  const restored = await writeOperation(pool2, 'POST', '/api/restore', {
    databaseId: init2.databaseId,
    revision: init2.revision,
    backup: exportedV18,
  }, randomUUID(), 'Restaurada', ownerActor);
  assert.equal(restored.state.caja.summary.chequeSales, 550);
  assert.equal(restored.state.caja.summary.expected, 1607);
  assert.equal(restored.state.compras.find((c) => c.numero === 'SUP-RET').devoluciones.length, 3);
});

test('E2E navegador: pago múltiple, Cheque, ajuste de centavos, concepto Saldo/Abono/Devolución, detalle de factura y devoluciones CxC/CxP', { timeout: 120000 }, async (t) => {
  const assets = await mkdtemp(path.join(tmpdir(), 'felix-v1273-assets-'));
  await buildOperational(assets);
  const db = await temporaryPostgres();
  const pool = new pg.Pool({ connectionString: db.connectionString });
  let server;
  let browser;
  t.after(async () => {
    await browser?.close().catch(() => {});
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool.end().catch(() => {});
    await db.stop().catch(() => {});
    await rm(assets, { recursive: true, force: true }).catch(() => {});
  });

  await migrateDatabase(pool);
  const write = async (method, urlPath, payload) => {
    const snap = await readSnapshot(pool, 'Prueba');
    return writeOperation(pool, method, urlPath, { databaseId: snap.databaseId, ...payload }, randomUUID(), 'Prueba', ownerActor);
  };

  const turn = await write('POST', '/api/caja/abrir', { monto: '1000' });
  const cajaId = turn.result.id;

  const cust = await write('POST', '/api/clientes', { nombre: 'Moto Servicio El Rayo', rnc: '101445566', tel: '809-555-7788' });
  const clienteId = cust.result.id;
  const sup = await write('POST', '/api/suplidores', { nombre: '01 Repuestos Nacionales', rnc: '131556677', tel: '809-555-9900', diasCredito: 30 });
  const suplidorId = sup.result.id;

  const prod = await write('POST', '/api/productos', {
    codigo: 'CAD-428',
    nombre: 'Cadena Reforzada 428H',
    costo: '250.35',
    precio1: '400',
    precio2: '350',
    precio3: '300',
    stock: '25',
    gravado: false,
  });
  const productoId = prod.result.id;

  // 2 facturas CxC: F-000001 (2 uds = 800, abono transferencia 49.35 -> saldo 750.65; tras devolver 1 ud (-400) queda 350.65)
  // y F-000002 (1 ud = 350.00). Suma de saldos luego de devolución = 350.65 + 350.00 = 700.65!
  const sale1 = await write('POST', '/api/ventas', {
    clienteId, condicion: 'Credito', tipoComprobante: 'B02', cajaId, metodoPago: 'credito',
    items: [{ productoId, cantidad: '2', nivelPrecio: 'precio1' }],
  });
  await write('POST', '/api/ventas', {
    clienteId, condicion: 'Credito', tipoComprobante: 'B02', cajaId, metodoPago: 'credito',
    items: [{ productoId, cantidad: '1', nivelPrecio: 'precio2' }],
  });
  let snap = await readSnapshot(pool, 'Prueba');
  await write('POST', '/api/cuentas/cobros', {
    ventaId: sale1.result.id,
    version: snap.state.facturas.find((f) => f.id === sale1.result.id).version,
    monto: '49.35',
    metodoPago: 'transferencia',
    nota: 'Abono',
  });

  // 2 compras a crédito (CxP): SUP-101 (2 uds = 500.70) y SUP-102 (1 ud = 250.35)
  snap = await readSnapshot(pool, 'Prueba');
  await write('POST', '/api/compras', {
    suplidorId, numero: 'SUP-101', condicion: 'Credito',
    items: [{ productoId, versionProducto: snap.state.productos[0].version, codigo: 'CAD-428', nombre: 'Cadena Reforzada 428H', cantidad: '2', costo: '250.35', precio1: '400', precio2: '350', precio3: '300' }],
  });
  snap = await readSnapshot(pool, 'Prueba');
  await write('POST', '/api/compras', {
    suplidorId, numero: 'SUP-102', condicion: 'Credito',
    items: [{ productoId, versionProducto: snap.state.productos[0].version, codigo: 'CAD-428', nombre: 'Cadena Reforzada 428H', cantidad: '1', costo: '250.35', precio1: '400', precio2: '350', precio3: '300' }],
  });

  server = await createApp(pool, {
    assetsDirectory: pathToFileURL(path.resolve(assets) + path.sep),
    databaseLabel: 'Prueba',
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  if (EVIDENCE_DIR) await mkdir(EVIDENCE_DIR, { recursive: true });

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  // ===== 1. VENTAS: CHEQUE + NO. DE CHEQUE (1440x1000 y 1366x768) =====
  await page.goto(`${origin}/ventas`, { waitUntil: 'networkidle' });
  const searchInput = page.locator('[data-sale-search]');
  // Preguntar si abre Datos de factura con Enter tras agregar el artículo (Punto 5)
  await searchInput.fill('CAD-428');
  await page.getByRole('button', { name: /Cadena Reforzada 428H/ }).first().click();
  await page.keyboard.press('Enter');

  await page.getByRole('button', { name: /Cheque/ }).click();
  const chequeInput = page.locator('[data-sale-cheque-ref]');
  await chequeInput.waitFor({ state: 'visible' });
  await chequeInput.fill('CH-90210');

  // Verificar sin desbordamiento en 1366x768 con 4 métodos de pago
  await page.setViewportSize({ width: 1366, height: 768 });
  const overflow1366 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow1366 <= 1, `Sin desbordamiento horizontal en Ventas 1366x768 (fue ${overflow1366}px)`);
  if (EVIDENCE_DIR) {
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'ventas-cheque-1366-light.png'), animations: 'disabled' });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });

  await page.getByRole('button', { name: /Registrar venta/ }).click();
  const saleReceipt = page.getByRole('dialog');
  await saleReceipt.waitFor({ state: 'visible' });
  const receiptText = await saleReceipt.innerText();
  assert.match(receiptText, /Cheque/);
  assert.match(receiptText, /CH-90210/);
  await saleReceipt.getByRole('button', { name: /Nueva venta/ }).click();

  // ===== 2. CUENTAS X COBRAR: DETALLE DE FACTURA + DEVOLUCIÓN + PAGO MÚLTIPLE CON AJUSTE DE CENTAVOS =====
  await page.goto(`${origin}/cuentas-por-cobrar`, { waitUntil: 'networkidle' });

  // Hacer clic en el número de la primera factura (F-000001) para ver su desglose completo
  await page.getByRole('button', { name: /Ver detalle de factura F-000001/ }).click();
  const saleDetailDialog = page.getByRole('dialog');
  await saleDetailDialog.waitFor({ state: 'visible' });
  const detailText = await saleDetailDialog.innerText();
  assert.match(detailText, /Cadena Reforzada 428H/);
  assert.match(detailText, /TOTAL FACTURA/);
  assert.match(detailText, /Devolver artículos/);
  assert.match(detailText, /Cobrar/);
  if (EVIDENCE_DIR) {
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'cxc-detalle-factura-1440-light.png'), animations: 'disabled' });
  }

  // Devolver 1 unidad desde el detalle de la factura (baja F-000001 de 800.70 a 400.35)
  await saleDetailDialog.getByRole('button', { name: 'Devolver artículos' }).click();
  const returnDialog = page.getByRole('dialog');
  await returnDialog.waitFor({ state: 'visible' });
  await returnDialog.getByLabel('Devolver Cadena Reforzada 428H').fill('1');
  await returnDialog.getByRole('button', { name: 'Pieza no le sirvió' }).click();
  await returnDialog.getByRole('button', { name: 'Confirmar devolución' }).click();
  await returnDialog.waitFor({ state: 'hidden' });

  // Ahora quedan F-000001 (350.65) + F-000002 (350.00) = 700.65 -> seleccionar ambas con checkboxes
  await page.getByRole('checkbox', { name: 'Seleccionar factura F-000001' }).click();
  await page.getByRole('checkbox', { name: 'Seleccionar factura F-000002' }).click();
  const bulkRegion = page.getByRole('region', { name: 'Acciones de pago múltiple' });
  await bulkRegion.waitFor({ state: 'visible' });
  assert.match(await bulkRegion.innerText(), /2 facturas seleccionadas/);
  assert.match(await bulkRegion.innerText(), /700\.65/);

  await bulkRegion.getByRole('button', { name: /Cobrar 2 facturas/ }).click();
  const payDialog = page.getByRole('dialog');
  await payDialog.waitFor({ state: 'visible' });
  assert.equal(await payDialog.getByRole('spinbutton').inputValue(), '', 'En CxC el monto a abonar debe iniciar vacío (#12)');

  // Verificar ausencia de campo de texto "Nota (opcional)" y presencia de Saldo / Abono / Devolución + Cheque + Ajuste de centavos
  const payDialogText = await payDialog.innerText();
  assert.doesNotMatch(payDialogText, /Nota \(opcional\)/);
  assert.match(payDialogText, /Saldo/);
  assert.match(payDialogText, /Abono/);
  assert.match(payDialogText, /Devolución/);
  assert.match(payDialogText, /Cheque/);
  assert.match(payDialogText, /Ajuste de centavos en efectivo/);

  // Verificar dimensiones constantes (0 px de salto) al alternar Efectivo / Tarjeta / Transferencia / Cheque y Saldo / Abono / Devolución
  const readDialogBox = () => payDialog.evaluate((el) => ({ width: el.offsetWidth, height: el.offsetHeight }));
  const boxEfectivo = await readDialogBox();
  await payDialog.getByRole('button', { name: 'Tarjeta', exact: true }).click();
  const boxTarjeta = await readDialogBox();
  await payDialog.getByRole('button', { name: 'Transferencia', exact: true }).click();
  const boxTransfer = await readDialogBox();
  await payDialog.getByRole('button', { name: 'Cheque', exact: true }).click();
  const boxCheque = await readDialogBox();
  await payDialog.getByRole('button', { name: 'Devolución', exact: true }).click();
  const boxDevolucion = await readDialogBox();
  await payDialog.getByRole('button', { name: 'Efectivo', exact: true }).click();
  assert.deepEqual(boxTarjeta, boxEfectivo, 'Tamaño no debe cambiar en Tarjeta');
  assert.deepEqual(boxTransfer, boxEfectivo, 'Tamaño no debe cambiar en Transferencia');
  assert.deepEqual(boxCheque, boxEfectivo, 'Tamaño no debe cambiar en Cheque');
  assert.deepEqual(boxDevolucion, boxEfectivo, 'Tamaño no debe cambiar al cambiar Concepto');

  // Elegir "Saldar con RD$ 700" (ajuste -0.65 -> 700 enteros en caja, balance final RD$ 0.00)
  await payDialog.getByRole('button', { name: /Saldar con RD\$ 700/ }).click();
  assert.deepEqual(await readDialogBox(), boxEfectivo, 'Activar ajuste de centavos tampoco cambia el tamaño');
  await payDialog.getByRole('button', { name: 'Saldo', exact: true }).click();
  assert.match(await payDialog.innerText(), /Balance final: RD\$ 0\.00/);
  if (EVIDENCE_DIR) {
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'cxc-pago-multiple-centavos-1440-light.png'), animations: 'disabled' });
  }

  // Confirmar cobro múltiple y abrir recibo consolidado
  await payDialog.getByRole('button', { name: /Cobrar RD\$ 700/ }).click();
  await payDialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Ver recibo' }).click();
  const batchReceipt = page.getByRole('dialog');
  await batchReceipt.waitFor({ state: 'visible' });
  const batchReceiptText = await batchReceipt.innerText();
  assert.match(batchReceiptText, /F-000001/);
  assert.match(batchReceiptText, /F-000002/);
  assert.match(batchReceiptText, /Ajuste de centavos/);
  assert.match(batchReceiptText, /Efectivo recibido/);
  assert.match(batchReceiptText, /Saldo/);
  if (EVIDENCE_DIR) {
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'cxc-recibo-multiple-1440-light.png'), animations: 'disabled' });
  }
  await batchReceipt.getByRole('button', { name: 'Cerrar' }).click();

  // ===== 3. CUENTAS X PAGAR: DETALLE + DEVOLUCIÓN AL SUPLIDOR + PAGO MÚLTIPLE CON CHEQUE =====
  await page.goto(`${origin}/cuentas-por-pagar`, { waitUntil: 'networkidle' });

  // Abrir detalle de SUP-101 y devolver 1 unidad al suplidor (rebaja SUP-101 de 500.70 a 250.35)
  await page.getByRole('button', { name: /Ver detalle de factura SUP-101/ }).click();
  const purchaseDialog = page.getByRole('dialog');
  await purchaseDialog.waitFor({ state: 'visible' });
  await purchaseDialog.getByRole('button', { name: 'Devolver artículos' }).click();

  const purchaseReturnDialog = page.getByRole('dialog');
  await purchaseReturnDialog.waitFor({ state: 'visible' });
  await purchaseReturnDialog.getByLabel('Devolver Cadena Reforzada 428H').fill('1');
  await purchaseReturnDialog.getByRole('button', { name: 'Mercancía defectuosa' }).click();
  assert.match(await purchaseReturnDialog.innerText(), /RD\$ 250\.35/, 'Vista previa en crédito debe mostrar centavos exactos');
  if (EVIDENCE_DIR) {
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'cxp-devolucion-suplidor-1440-light.png'), animations: 'disabled' });
  }
  await purchaseReturnDialog.getByRole('button', { name: 'Confirmar devolución' }).click();
  await purchaseReturnDialog.waitFor({ state: 'hidden' });

  // Seleccionar SUP-101 (250.35) y SUP-102 (250.35) y pagarlas juntas con CHEQUE
  await page.getByRole('checkbox', { name: 'Seleccionar factura SUP-101' }).click();
  await page.getByRole('checkbox', { name: 'Seleccionar factura SUP-102' }).click();
  const cxpBulk = page.getByRole('region', { name: 'Acciones de pago múltiple' });
  await cxpBulk.waitFor({ state: 'visible' });
  assert.match(await cxpBulk.innerText(), /500\.70/);
  await cxpBulk.getByRole('button', { name: /Pagar 2 facturas/ }).click();

  const cxpPayDialog = page.getByRole('dialog');
  await cxpPayDialog.waitFor({ state: 'visible' });
  await cxpPayDialog.getByRole('button', { name: 'Cheque', exact: true }).click();
  await cxpPayDialog.getByPlaceholder('Ej. CH-004521 · Banco').fill('CH-SUP-555');
  await cxpPayDialog.getByRole('button', { name: 'Saldo', exact: true }).click();
  await cxpPayDialog.getByRole('button', { name: /Pagar RD\$ 500\.70/ }).click();
  await cxpPayDialog.waitFor({ state: 'hidden' });

  // ===== 4. VERIFICAR CAJA Y TEMA OSCURO + MÓVIL 390x844 =====
  await page.goto(`${origin}/caja`, { waitUntil: 'networkidle' });
  const cashText = await page.locator('main').innerText();
  assert.match(cashText, /1,700/, 'Caja esperada debe ser 1000 fondo + 700 cobro = 1,700 enteros');
  assert.match(cashText, /Incluye cheques/);

  // Tema oscuro real mediante el botón de tema en cabecera + móvil 390x844
  await page.goto(`${origin}/cuentas-por-cobrar`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Cambiar tema' }).click();
  assert.equal(await page.evaluate(() => document.documentElement.classList.contains('dark')), true);
  await page.getByLabel('Ver saldadas').click();
  if (EVIDENCE_DIR) {
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'cxc-1440-dark.png'), animations: 'disabled' });
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/ventas`, { waitUntil: 'networkidle' });
  const mobileOverflowVentas = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(mobileOverflowVentas <= 1, `Sin desbordamiento móvil en Ventas 390px (fue ${mobileOverflowVentas}px)`);
  if (EVIDENCE_DIR) {
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'ventas-390-dark.png'), animations: 'disabled' });
  }

  await page.goto(`${origin}/cuentas-por-cobrar`, { waitUntil: 'networkidle' });
  const mobileOverflowCxc = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(mobileOverflowCxc <= 1, `Sin desbordamiento móvil en CxC 390px (fue ${mobileOverflowCxc}px)`);
  if (EVIDENCE_DIR) {
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'cxc-390-dark.png'), animations: 'disabled' });
  }

  assert.deepEqual(pageErrors, [], `Sin errores de consola/página: ${pageErrors.join('; ')}`);
});
