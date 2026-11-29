import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { temporaryPostgres } from './postgres.js';
import { migrateDatabase } from '../src/db/migrations.js';
import { readSnapshot, writeOperation } from '../src/pos/store.js';
import { writeSyncOperation, readSyncBootstrap } from '../src/pos/sync-operations.js';
import { DesktopLedger } from '../src/desktop/ledger.js';
import { reconcileReturnAmounts } from '../src/domain/sale-pricing.js';
import { reportData, salesCsv, salesTotal, paymentGroups } from '../frontend/src/lib/sales-analytics.js';
import { formatBusinessDateTime } from '../frontend/src/lib/dates.js';

const ownerActor = { id: randomUUID(), name: 'Tío Félix', role: 'dueno' };

test('audit v5 (unit): reconcileReturnAmounts reparte excesos entre líneas y redondea parciales a pesos enteros', () => {
  // Caso crítico de auditoría #1: última línea con 1 centavo y exceso de 4 centavos
  const items = [
    { refundCents: 867n },
    { refundCents: 867n },
    { refundCents: 867n },
    { refundCents: 1n },
  ];
  const total = reconcileReturnAmounts(items, 2598n, true);
  assert.equal(total, 2598n);
  assert.ok(items.every((i) => i.refundCents >= 0n));
  assert.equal(items.reduce((s, i) => s + i.refundCents, 0n), 2598n);

  // Caso medio #5: devolución parcial con descuento 13% -> pesos enteros (900n = RD$ 9.00)
  const partial = [{ refundCents: 867n }];
  const partialTotal = reconcileReturnAmounts(partial, 2600n, false);
  assert.equal(partialTotal, 900n);
  assert.equal(partial[0].refundCents, 900n);
});

test('audit v5 (unit): sales-analytics descuenta devoluciones parciales y formatBusinessDateTime no corre fechas ISO', () => {
  assert.equal(formatBusinessDateTime('2026-11-29'), '29/11/2026');
  const sale = {
    id: 1, number: 'F-000001', date: '2026-11-29', createdAt: '2026-11-29T15:00:00Z',
    customerName: 'Cliente', comprobante: 'B02', ncf: null, condition: 'contado', method: 'efectivo',
    status: 'pagada', discount: 0, subtotal: 1000, netBase: 847.46, itbis: 152.54, total: 1000,
    returned: 500,
    lines: [{ id: 1, productId: 10, code: 'P-10', name: 'Filtro', quantity: 2, returned: 1, subtotal: 1000, base: 847.46, costUnit: '200.0000' }],
  };
  assert.equal(salesTotal([sale]), '500.00');
  assert.equal(paymentGroups([sale], true).find((g) => g.key === 'efectivo').total, '500.00');
  const rep = reportData([sale], [{ id: 10, category: 'Filtros', cost: 200 }], 'hoy', '2026-11-29', true);
  assert.equal(rep.total, '500.00');
  assert.equal(rep.top[0].qty, '1');
  assert.equal(rep.top[0].revenue, '423.73');
  assert.equal(rep.profit, '223.73');
  assert.match(salesCsv([sale]), /"423\.73","76\.27","500\.00"/);
});

test('audit v5 (backend + SQLite): precioUnitario 0.00 rechazado, sync guardar P1 detecta conflicto, restore valida devoluciones y SQLite proyecta v13', async (t) => {
  const db = await temporaryPostgres();
  const pool = new pg.Pool({ connectionString: db.connectionString });
  const dir = await mkdtemp(join(tmpdir(), 'felix-audit-v5-'));
  t.after(async () => {
    await pool.end();
    await db.stop();
    await rm(dir, { recursive: true, force: true });
  });
  await migrateDatabase(pool);

  const init = await readSnapshot(pool, 'Prueba');
  const dbId = init.databaseId;
  const cashCust = init.state.clientes.find((c) => c.esContado);
  const cajaId = (await writeOperation(pool, 'POST', '/api/caja/abrir', {
    databaseId: dbId, monto: '5000',
  }, randomUUID(), 'Prueba', ownerActor)).result.id;

  const pRes = await writeOperation(pool, 'POST', '/api/productos', {
    databaseId: dbId, codigo: 'AUD-V5', nombre: 'Banda V5',
    costo: '100.0000', precio1: '250.0000', precio2: '220.0000', precio3: '200.0000', stock: '20',
  }, randomUUID(), 'Prueba', ownerActor);
  const prod = pRes.state.productos.find((p) => p.id === pRes.result.id);

  // 1. precioUnitario 0.0001 que redondearía a RD$ 0.00 debe rechazarse con 400
  await assert.rejects(
    () => writeOperation(pool, 'POST', '/api/ventas', {
      databaseId: dbId, clienteId: cashCust.id, cajaId, condicion: 'Contado', tipoComprobante: 'B02',
      metodoPago: 'efectivo', versionConfiguracion: pRes.state.configuracionVersion,
      items: [{ productoId: prod.id, versionProducto: prod.version, cantidad: '1', nivelPrecio: 'precio1', precioUnitario: '0.0001' }],
    }, randomUUID(), 'Prueba', ownerActor),
    (err) => err.status === 400 && /0\.01/.test(err.message),
  );

  // 2. Sync offline: si el dueño actualizó el precio en el servidor, una venta offline con actualizarPrecioCatalogo=true DEBE dar 409
  const oldVersion = prod.version;
  const bootBefore = await readSyncBootstrap(pool, 'Prueba');
  await writeOperation(pool, 'PUT', `/api/productos/${prod.id}`, {
    databaseId: dbId, version: prod.version, codigo: prod.codigo, nombre: prod.nombre,
    costo: '100.0000', precio1: '350.0000', precio2: '300.0000', precio3: '280.0000', stock: '20',
  }, randomUUID(), 'Prueba', ownerActor);

  await assert.rejects(
    () => writeSyncOperation(pool, {
      deviceId: randomUUID(), sequence: 1, operationId: randomUUID(),
      occurredAt: new Date().toISOString(),
      method: 'POST', path: '/api/ventas',
      body: {
        databaseId: dbId, clienteId: cashCust.id, cajaId, condicion: 'Contado', tipoComprobante: 'B02',
        metodoPago: 'efectivo', versionConfiguracion: pRes.state.configuracionVersion,
        items: [{ productoId: prod.id, versionProducto: oldVersion, cantidad: '1', nivelPrecio: 'precio1', precioUnitario: '220.0000', actualizarPrecioCatalogo: true }],
      },
      expected: { effect: {}, cashHead: bootBefore.cashHead },
    }, 'Prueba', ownerActor),
    (err) => err.status === 409 && /artículo cambió/i.test(err.message),
  );

  // 3. DesktopLedger.projection() acepta un respaldo v13 (sin tablas devoluciones_venta*) sin lanzar TypeError
  const bootV13 = await readSyncBootstrap(pool, 'Prueba', undefined, { backupVersion: 13 });
  assert.equal(bootV13.backup.version, 13);
  assert.equal(bootV13.backup.tables.devoluciones_venta, undefined);
  const ledger = new DesktopLedger(join(dir, 'pos.sqlite'));
  try {
    ledger.projection(bootV13.backup);
    assert.equal(ledger.backup().tables.devoluciones_venta.length, 0);
  } finally {
    ledger.close();
  }

  // 4. restore() rechaza una devolución con metodo_reembolso='credito' en una venta de Contado
  const snapNow = await readSnapshot(pool, 'Prueba');
  const latestProd = snapNow.state.productos.find((p) => p.id === prod.id);
  const sale = await writeOperation(pool, 'POST', '/api/ventas', {
    databaseId: dbId, clienteId: cashCust.id, cajaId, condicion: 'Contado', tipoComprobante: 'B02',
    metodoPago: 'efectivo', versionConfiguracion: snapNow.state.configuracionVersion,
    items: [{ productoId: latestProd.id, versionProducto: latestProd.version, cantidad: '1', nivelPrecio: 'precio1' }],
  }, randomUUID(), 'Prueba', ownerActor);
  const backupV14 = await readSnapshot(pool, 'Prueba', true);
  const saleDetail = backupV14.tables.venta_detalles.find((d) => Number(d.venta_id) === sale.result.id);
  const tampered = structuredClone({
    version: backupV14.version,
    format: backupV14.format,
    exportedAt: backupV14.exportedAt,
    tables: backupV14.tables,
  });
  tampered.tables.devoluciones_venta = [{
    id: 1, venta_id: sale.result.id, caja_id: null, movimiento_caja_id: null,
    metodo_reembolso: 'credito', motivo: 'Inválida en contado', total: '100.00',
    usuario: 'Tío Félix', creado_en: new Date().toISOString(),
  }];
  tampered.tables.devoluciones_venta_items = [{
    id: 1, devolucion_id: 1, venta_detalle_id: saleDetail.id, producto_id: latestProd.id,
    codigo: latestProd.codigo, nombre: latestProd.nombre, cantidad: '1.00', precio: '350.0000', total: '100.00',
  }];
  await assert.rejects(
    () => writeOperation(pool, 'POST', '/api/restore', {
      databaseId: sale.databaseId, revision: sale.revision, backup: tampered,
    }, randomUUID(), 'Prueba', ownerActor),
    (err) => err.status === 400 && /inconsistentes/i.test(err.message),
  );
});
