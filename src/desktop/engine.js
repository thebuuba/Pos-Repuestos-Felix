import { createHash, randomUUID } from 'node:crypto';
import { memoryPool } from './memory-pool.js';
import { migrateDatabase } from '../db/migrations.js';
import { canonical, readAuditLog, readCashClosureDetail, readProductMovements, readSnapshot, readTrash, snapshotVersion, writeOperation } from '../pos/store.js';
import { CURRENT_BACKUP_VERSION, tables, rows as exportRows } from '../pos/relational-backup.js';
import {
  cashHeadFromBackup,
  extractCashBreakdownsFromBackup,
  extractCustomerCreditPolicyFromBackup,
  extractOpeningOptionalBillsFromBackup,
  extractThemeColorFromBackup,
  isCashSyncOperation,
  operationEffect,
} from '../pos/sync-operations.js';
import { stateTag } from '../pos/state-tag.js';
import { isOwner as isOwnerRole } from '../pos/roles.js';

const label = 'Este equipo · almacenamiento local';
const failure = (message, status = 409) => Object.assign(new Error(message), { status });
const bareTag = tag => typeof tag === 'string' ? tag.replace(/^W\//, '') : tag;
function inferWireBackupVersion(envelope) {
  const effect = envelope?.expected?.effect;
  if (effect && typeof effect === 'object') {
    if (/^\/api\/productos(?:\/\d+)?$/.test(envelope.path) && !Object.hasOwn(effect, 'referencia')) return 9;
    if (envelope.method === 'POST' && envelope.path === '/api/ventas' && !Object.hasOwn(effect, 'referencia_pago')) return 17;
    if (envelope.method === 'POST' && (envelope.path === '/api/cuentas/cobros' || envelope.path === '/api/cuentas/pagos') && !Object.hasOwn(effect, 'ajuste_centavos')) return 17;
  }
  return CURRENT_BACKUP_VERSION;
}
const createdRows = (beforeIds, after) => Object.fromEntries(
  Object.keys(tables)
    .filter(table => table !== 'bitacora_actividad')
    .map(table => {
      const ids = beforeIds[table];
      return [table, (after.tables[table] || []).filter(row => !ids.has(String(row.id))).map(row => Number(row.id))];
    }),
);

async function exportSaleSlice(pool, saleId, body) {
  const client = await pool.connect();
  try {
    const data = Object.fromEntries(Object.keys(tables).map(name => [name, []]));
    data.ventas = await exportRows(client, 'ventas', true, { sql: 'id=$1', values: [saleId] });
    data.venta_detalles = await exportRows(client, 'venta_detalles', true, { sql: 'venta_id=$1', values: [saleId] });
    const detailIds = data.venta_detalles.map(r => r.id);
    if (detailIds.length) {
      data.movimientos_inventario = await exportRows(client, 'movimientos_inventario', true, {
        sql: 'venta_detalle_id=ANY($1::bigint[])', values: [detailIds],
      });
    }
    data.abonos_cuentas = await exportRows(client, 'abonos_cuentas', true, { sql: 'venta_id=$1', values: [saleId] });
    data.bitacora_actividad = await exportRows(client, 'bitacora_actividad', true, {
      sql: "entidad='venta' AND entidad_id=$1", values: [saleId],
    });
    const productIds = [...new Set((body.items || []).map(item => Number(item.productoId)))];
    if (productIds.length) {
      data.productos = await exportRows(client, 'productos', true, { sql: 'id=ANY($1::bigint[])', values: [productIds] });
    }
    if (body.cajaId != null) {
      data.turnos_caja = await exportRows(client, 'turnos_caja', true, { sql: 'id=$1', values: [body.cajaId] });
    }
    if (body.esperaId != null) {
      data.ventas_espera = await exportRows(client, 'ventas_espera', true, { sql: 'id=$1', values: [body.esperaId] });
    }
    return { tables: data };
  } finally { client.release(); }
}

export class DesktopEngine {
  constructor(ledger) { this.ledger = ledger; this.tail = Promise.resolve(); this.syncFlight = null; this.pool = null; this.connection = 'offline'; this.lastError = null; }
  serial(action) { const result = this.tail.then(action); this.tail = result.catch(() => {}); return result; }
  async rebuild({ reuse = false, backupOverride = null, metadataOverride = null } = {}) {
    const previous = this.pool;
    const databaseId = metadataOverride ? metadataOverride.databaseId : this.ledger.get('databaseId');
    const revision = metadataOverride ? metadataOverride.revision : this.ledger.get('revision');
    const catalogo = metadataOverride ? metadataOverride.catalogo : this.ledger.get('catalogo');
    this.pool = null;
    const reusing = Boolean(reuse && previous && databaseId);
    if (!reusing) await previous?.end();
    if (!databaseId) return;
    const pool = reusing ? previous : await memoryPool();
    const backup = backupOverride ?? this.ledger.backup();
    try {
      if (!reusing) await migrateDatabase(pool);
      const client = await pool.connect();
      let initial;
      try { initial = await snapshotVersion(client, label); }
      finally { client.release(); }
      await writeOperation(pool, 'POST', '/api/restore', { databaseId: initial.databaseId, revision: initial.revision, backup }, randomUUID(), label, undefined, {
        versionOnly: true,
        skipArchive: true,
        // Restore the authoritative rows and desktop metadata in the same transaction.
        // The executor becomes available only after every step commits successfully.
        represent: async (client, response) => {
          await client.query('UPDATE pos_privado.sistema SET database_id=$1,revision=$2 WHERE id=1', [databaseId, revision]);
          await client.query('DELETE FROM pos_privado.solicitudes; DELETE FROM pos_privado.respaldos;');
          await client.query("SELECT set_config('pos.desktop_catalog',$1,false)", [JSON.stringify(catalogo)]);
          await client.query("CREATE OR REPLACE FUNCTION pos_privado.netpos_opciones() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT current_setting('pos.desktop_catalog')::jsonb $$");
          for (const table of Object.keys(tables).filter(table => table !== 'configuracion')) {
            const maximum = backupOverride
              ? (backup.tables[table] || []).reduce((max, row) => Math.max(max, Number(row.id) || 0), 0)
              : this.ledger.maxId(table);
            await client.query(`SELECT setval(pg_get_serial_sequence('public.${table}','id'),$1,$2)`, [maximum || 1, maximum > 0]);
          }
          return response;
        },
      });
      this.pool = pool;
    } catch (error) {
      await pool.end();
      throw error;
    }
  }
  status() {
    const pending = this.ledger.pending();
    return { initialized: Boolean(this.pool), connection: this.connection, lastSync: this.ledger.get('lastSync'),
      pending: pending.length, conflict: pending.find(row => row.status === 'conflict')?.error || null,
      error: this.lastError, deviceId: this.ledger.get('deviceId'), reconciling: Boolean(this.ledger.get('reconciliation')),
      archived: this.ledger.database.prepare("SELECT count(*) AS count FROM operations WHERE status='archived'").get().count };
  }
  async snapshot(options = {}) {
    if (!this.pool) throw failure('Conecta este equipo e inicia sesión una vez para descargar los datos del negocio.', 503);
    const snap = await readSnapshot(this.pool, label, false, undefined, options);
    const cachedOptionalBills = this.ledger.get('openingOptionalBills');
    if (
      snap?.state?.configuracion &&
      Array.isArray(cachedOptionalBills) &&
      (!snap.state.configuracion.billetesAperturaOpcionales?.length) &&
      cachedOptionalBills.length > 0 &&
      !this.ledger.database.prepare("SELECT 1 FROM local_bitacora_actividad WHERE accion='config_billetes_apertura' LIMIT 1").get()
    ) {
      snap.state.configuracion.billetesAperturaOpcionales = cachedOptionalBills;
    }
    const cachedThemeColor = this.ledger.get('themeColor');
    if (
      snap?.state?.configuracion &&
      typeof cachedThemeColor === 'string' &&
      cachedThemeColor &&
      !snap.state.configuracion.colorTema &&
      !this.ledger.database.prepare("SELECT 1 FROM local_bitacora_actividad WHERE accion='config_color_tema' LIMIT 1").get()
    ) {
      snap.state.configuracion.colorTema = cachedThemeColor;
    }
    const cachedCreditPolicy = this.ledger.get('customerCreditPolicy');
    if (Array.isArray(snap?.state?.clientes) && cachedCreditPolicy && typeof cachedCreditPolicy === 'object') {
      const checkLocalAudit = this.ledger.database.prepare(
        "SELECT 1 FROM local_bitacora_actividad WHERE entidad='cliente' AND entidad_id=? AND accion='cliente_credito' LIMIT 1",
      );
      for (const customer of snap.state.clientes) {
        if (customer.esContado) continue;
        const cached = cachedCreditPolicy[String(customer.id)];
        if (typeof cached === 'boolean' && !checkLocalAudit.get(String(customer.id))) {
          customer.permiteCredito = cached;
        }
      }
    }
    return { ...snap, desktop: this.status() };
  }
  async productMovements(productId, role = 'dueno') {
    if (!this.pool) throw failure('Conecta este equipo e inicia sesión una vez para descargar los datos del negocio.', 503);
    return readProductMovements(this.pool, productId, { role });
  }
  async cashClosureDetail(closureId, role = 'dueno') {
    if (!this.pool) throw failure('Conecta este equipo e inicia sesión una vez para descargar los datos del negocio.', 503);
    const detail = await readCashClosureDetail(this.pool, closureId, { role });
    const turnId = String(detail.closure?.id ?? closureId);
    const cached = this.ledger.get('cashBreakdowns')?.[turnId];
    if (cached && typeof cached === 'object') {
      if (detail.openingBreakdown === null && Array.isArray(cached.openingBreakdown)) {
        detail.openingBreakdown = cached.openingBreakdown;
      }
      if (detail.closingBreakdown === null && Array.isArray(cached.closingBreakdown)) {
        detail.closingBreakdown = cached.closingBreakdown;
      }
      if (cached.closedBy && detail.closure?.closedAt) {
        const hasLocalClose = this.ledger.database
          .prepare("SELECT 1 FROM local_bitacora_actividad WHERE entidad='caja' AND entidad_id=? AND accion='cerrar_caja' LIMIT 1")
          .get(Number(turnId));
        if (!hasLocalClose) detail.closure.closedBy = cached.closedBy;
      }
    }
    return detail;
  }
  async trash() {
    if (!this.pool) throw failure('Conecta este equipo e inicia sesión una vez para descargar los datos del negocio.', 503);
    return readTrash(this.pool, label);
  }
  async auditLog(filters = {}) {
    if (!this.pool) throw failure('Conecta este equipo e inicia sesión una vez para descargar los datos del negocio.', 503);
    return readAuditLog(this.pool, filters);
  }
  snapshotTag() { return stateTag({ databaseId: this.ledger.get('databaseId'), revision: this.ledger.get('revision'), databaseLabel: label }); }
  async adopt(download) {
    if (this.ledger.pending().length) throw failure('Hay operaciones locales pendientes; la descarga no puede reemplazarlas.');
    const generationChanged = Boolean(this.ledger.get('databaseId') && this.ledger.get('databaseId') !== download.snapshot.databaseId);
    const plan = this.ledger.planRemoteImport(download.backup, { resetAll: generationChanged });
    const revision = this.ledger.get('databaseId') === download.snapshot.databaseId
      ? Math.max(this.ledger.get('revision') + 1, download.snapshot.revision) : download.snapshot.revision;
    // Validar y restaurar en PGlite ANTES de sobrescribir pos.sqlite para no perder una copia local sana.
    try {
      await this.rebuild({
        reuse: true,
        backupOverride: plan.translated,
        metadataOverride: { databaseId: download.snapshot.databaseId, revision, catalogo: download.catalogo },
      });
    } catch (error) {
      // Si el respaldo fue rechazado por integridad (4xx), no sobrescribir SQLite con datos inválidos.
      // Ante un fallo transitorio del motor en memoria, conservar la descarga ya validada estructuralmente.
      if (!error?.status || error.status >= 500) {
        this.ledger.transaction(() => this.saveDownload(download, plan));
      }
      throw error;
    }
    try {
      this.ledger.transaction(() => this.saveDownload(download, plan));
    } catch (error) {
      await this.rebuild().catch(() => {});
      throw error;
    }
  }
  saveDownload(download, precomputedPlan = null) {
    const revision = this.ledger.get('databaseId') === download.snapshot.databaseId
      ? Math.max(this.ledger.get('revision') + 1, download.snapshot.revision) : download.snapshot.revision;
    const generationChanged = Boolean(this.ledger.get('databaseId') && this.ledger.get('databaseId') !== download.snapshot.databaseId);
    if (generationChanged) this.ledger.database.exec('DELETE FROM identities');
    if (precomputedPlan) this.ledger.applyRemoteImport(precomputedPlan);
    else this.ledger.importRemote(download.backup, { resetAll: generationChanged });
    this.ledger.set('databaseId', download.snapshot.databaseId);
    this.ledger.set('revision', revision);
    this.ledger.set('remoteRevision', download.snapshot.revision);
    this.ledger.set('bootstrapEtag', download.etag || null);
    this.ledger.set('needsRefresh', false);
    this.ledger.set('catalogo', download.catalogo);
    const openingOptionalBills = Array.isArray(download.openingOptionalBills)
      ? download.openingOptionalBills
      : Array.isArray(download.snapshot?.state?.configuracion?.billetesAperturaOpcionales)
        ? download.snapshot.state.configuracion.billetesAperturaOpcionales
        : extractOpeningOptionalBillsFromBackup(download.backup);
    this.ledger.set('openingOptionalBills', openingOptionalBills);
    const themeColor = typeof download.themeColor === 'string'
      ? download.themeColor
      : typeof download.snapshot?.state?.configuracion?.colorTema === 'string'
        ? download.snapshot.state.configuracion.colorTema
        : extractThemeColorFromBackup(download.backup);
    this.ledger.set('themeColor', themeColor);
    const cashBreakdowns = download.cashBreakdowns && typeof download.cashBreakdowns === 'object'
      ? download.cashBreakdowns
      : extractCashBreakdownsFromBackup(download.backup);
    this.ledger.set('cashBreakdowns', cashBreakdowns);
    const rawCreditPolicy = download.customerCreditPolicy && typeof download.customerCreditPolicy === 'object'
      ? download.customerCreditPolicy
      : extractCustomerCreditPolicyFromBackup(download.backup);
    const translatedCreditPolicy = {};
    for (const [remoteId, allows] of Object.entries(rawCreditPolicy)) {
      if (typeof allows !== 'boolean') continue;
      const localRow = this.ledger.database.prepare('SELECT local_id FROM identities WHERE table_name=? AND remote_id=?').get('clientes', Number(remoteId));
      const key = localRow ? String(localRow.local_id) : String(remoteId);
      translatedCreditPolicy[key] = allows;
    }
    this.ledger.set('customerCreditPolicy', translatedCreditPolicy);
    this.ledger.set('lastSync', new Date().toISOString());
  }
  async write(method, path, body, operationId, actor, options = {}) {
    const source = actor;
    return this.serial(async () => {
      if (typeof actor === 'function') actor = actor();
      if (!this.pool) throw failure('Primero conecta este equipo para descargar el negocio.', 503);
      if (path === '/api/restore') throw failure('La restauración administrativa se realiza en el servidor con las operaciones sincronizadas.');
      if (body.databaseId !== this.ledger.get('databaseId')) throw failure('La base cambió. Actualiza antes de continuar.');
      const fingerprint = createHash('sha256').update(canonical({ method, path, body, actor: actor.id })).digest('hex');
      const localRejection = { operationId, databaseId: body.databaseId, method, path };
      const previous = this.ledger.operation(operationId);
      if (previous) {
        if (previous.status === 'archived') throw Object.assign(failure('Esta operación fue archivada para revisión; consulta el historial conservado.'), { rejection: localRejection });
        if (previous.fingerprint !== fingerprint) throw Object.assign(failure('Esta clave ya corresponde a otra operación.'), { rejection: localRejection });
        return { ...await this.snapshot({ compact: Boolean(options.compact) }), result: previous.record.result,
          confirmation: { operationId, databaseId: body.databaseId, method, path, replayed: true }, localReceipt: operationId };
      }
      if (this.ledger.get('reconciliation')) throw Object.assign(failure('Hay una revisión de pendientes en curso. Reanúdala antes de registrar nuevas operaciones.'), { rejection: localRejection });
      const beforeIds = this.ledger.tableIds();
      const beforeCashHead = isCashSyncOperation(path, body) ? cashHeadFromBackup(this.ledger.cashTables()) : null;
      // Reloj monótono: evita que un desfase de segundos en Windows genere un occurredAt anterior al turno o a la última operación.
      const latestCashMs = beforeCashHead?.latestAt ? Date.parse(beforeCashHead.latestAt) : 0;
      const lastOpRow = this.ledger.database.prepare("SELECT json_extract(record, '$.occurredAt') AS at FROM operations WHERE status IN ('pending','conflict','synced') ORDER BY sequence DESC LIMIT 1").get();
      const lastOpMs = lastOpRow?.at ? Date.parse(lastOpRow.at) : 0;
      const minFloorMs = Math.max(Number.isFinite(latestCashMs) ? latestCashMs : 0, Number.isFinite(lastOpMs) ? lastOpMs : 0);
      const nowMs = Date.now();
      const occurredAt = new Date(minFloorMs > 0 && nowMs <= minFloorMs ? minFloorMs + 1 : nowMs).toISOString();
      const writeContext = {
        occurredAt,
        allowNcf: false,
        customerCreditPolicy: this.ledger.get('customerCreditPolicy') || null,
        ...(Number.isSafeInteger(options.deltaBaseRevision) ? { deltaBaseRevision: options.deltaBaseRevision } : {}),
        ...(options.compact ? { compact: true } : {}),
      };
      let response;
      try {
        response = await writeOperation(this.pool, method, path, body, operationId, label, actor, writeContext);
        const fastSale = method === 'POST' && path === '/api/ventas';
        const after = fastSale
          ? await exportSaleSlice(this.pool, response.result.id, body)
          : await readSnapshot(this.pool, label, true);
        if (typeof source === 'function') {
          const current = source();
          if (current.id !== actor.id || current.generation !== actor.generation) throw failure('La sesión cambió antes de confirmar la operación.', 401);
        }
        const record = { operationId, method, path, body, occurredAt, actor, result: response.result, created: createdRows(beforeIds, after),
          expected: { effect: operationEffect(method, path, body, response.result, after),
            cashHead: beforeCashHead } };
        // This is the sole durable commit: all relational changes, the receipt and outbox.
        this.ledger.transaction(() => {
          if (fastSale) {
            for (const [table, list] of Object.entries(after.tables)) this.ledger.upsertTableRows(table, list);
          } else {
            this.ledger.projection(after);
          }
          this.ledger.add(record, fingerprint);
          this.ledger.set('revision', response.revision);
          if (method === 'PUT' && path === '/api/configuracion' && Array.isArray(response.result?.billetesAperturaOpcionales)) {
            this.ledger.set('openingOptionalBills', response.result.billetesAperturaOpcionales);
          }
          if (method === 'PUT' && path === '/api/configuracion' && typeof response.result?.colorTema === 'string') {
            this.ledger.set('themeColor', response.result.colorTema);
          }
          if ((method === 'POST' || method === 'PUT') && /^\/api\/clientes(?:\/\d+)?$/.test(path) && typeof response.result?.permiteCredito === 'boolean') {
            const currentPolicy = this.ledger.get('customerCreditPolicy');
            const nextPolicy = currentPolicy && typeof currentPolicy === 'object' ? { ...currentPolicy } : {};
            nextPolicy[String(response.result.id)] = response.result.permiteCredito;
            this.ledger.set('customerCreditPolicy', nextPolicy);
          }
        });
      } catch (error) {
        // Discard any in-memory commit that was not committed by SQLite.
        if (response || !error.rejection) await this.rebuild();
        throw error;
      }
      return { ...response, desktop: this.status(), localReceipt: operationId };
    });
  }
  mappedEnvelope(operation) {
    if (operation.wire) return operation.wire;
    const record = operation.record;
    const body = structuredClone(record.body);
    const map = (table, value) => this.ledger.remoteId(table, value);
    let path = record.path;
    const voidMatch = path.match(/^\/api\/ventas\/(\d+)\/anular$/);
    if (voidMatch) path = `/api/ventas/${map('ventas', voidMatch[1])}/anular`;
    const returnMatch = path.match(/^\/api\/ventas\/(\d+)\/devolver$/);
    if (returnMatch) path = `/api/ventas/${map('ventas', returnMatch[1])}/devolver`;
    const voidPurchaseMatch = path.match(/^\/api\/compras\/(\d+)\/anular$/);
    if (voidPurchaseMatch) path = `/api/compras/${map('compras', voidPurchaseMatch[1])}/anular`;
    const returnPurchaseMatch = path.match(/^\/api\/compras\/(\d+)\/devolver$/);
    if (returnPurchaseMatch) path = `/api/compras/${map('compras', returnPurchaseMatch[1])}/devolver`;
    const workshopMatch = path.match(/^\/api\/taller\/(\d+)\/(despachar|devolver|cancelar|facturar)$/);
    if (workshopMatch) path = `/api/taller/${map('cuentas_taller', workshopMatch[1])}/${workshopMatch[2]}`;
    const resource = path.match(/^\/api\/(productos|clientes|suplidores|formulas|recordatorios|espera|compras-espera)\/(\d+)$/);
    if (resource) path = `/api/${resource[1]}/${map(resource[1] === 'formulas' ? 'formulas_precios' : resource[1] === 'espera' ? 'ventas_espera' : resource[1] === 'compras-espera' ? 'compras_espera' : resource[1], resource[2])}`;
    const restoreMatch = path.match(/^\/api\/(productos|clientes|suplidores|formulas)\/(\d+)\/restaurar$/);
    if (restoreMatch) path = `/api/${restoreMatch[1]}/${map(restoreMatch[1] === 'formulas' ? 'formulas_precios' : restoreMatch[1], restoreMatch[2])}/restaurar`;
    for (const [key, table] of Object.entries({ clienteId: 'clientes', suplidorId: 'suplidores', formulaId: 'formulas_precios', productoId: 'productos', cajaId: 'turnos_caja', ventaId: 'ventas', compraId: 'compras', itemId: 'cuentas_taller_items', esperaId: 'ventas_espera', esperaCompraId: 'compras_espera' })) {
      if (body[key] !== undefined && body[key] !== null && body[key] !== '') body[key] = map(table, body[key]);
    }
    for (const item of body.items || []) {
      if (item.productoId !== null && item.productoId !== undefined && item.productoId !== '') item.productoId = map('productos', item.productoId);
      if (item.ventaDetalleId !== null && item.ventaDetalleId !== undefined) item.ventaDetalleId = map('venta_detalles', item.ventaDetalleId);
      if (item.compraDetalleId !== null && item.compraDetalleId !== undefined) item.compraDetalleId = map('compra_detalles', item.compraDetalleId);
    }
    for (const doc of body.documentos || []) {
      if (doc.ventaId !== null && doc.ventaId !== undefined && doc.ventaId !== '') doc.ventaId = map('ventas', doc.ventaId);
      if (doc.compraId !== null && doc.compraId !== undefined && doc.compraId !== '') doc.compraId = map('compras', doc.compraId);
    }
    const expected = structuredClone(record.expected);
    if (expected.cashHead?.id !== null && expected.cashHead?.id !== undefined) expected.cashHead.id = map('turnos_caja', expected.cashHead.id);
    const sequence = this.ledger.database.prepare("SELECT count(*) AS count FROM operations WHERE sequence>? AND sequence<=? AND status<>'archived' AND json_extract(record,'$.actor.id')=? AND json_extract(record,'$.body.databaseId')=?")
      .get(this.ledger.get('streamStart') || 0, operation.sequence, record.actor.id, body.databaseId).count;
    return { deviceId: this.ledger.get('deviceId'), sequence, operationId: record.operationId,
      method: record.method, path, body, occurredAt: record.occurredAt, expected };
  }
  synchronize(remote, actor, { retryConflicts = false } = {}) {
    if (this.reconciliationFlight || this.ledger.get('reconciliation')) return Promise.resolve(this.status());
    if (!this.syncFlight) this.syncFlight = this.runSynchronization(remote, actor, retryConflicts).finally(() => { this.syncFlight = null; });
    return this.syncFlight;
  }
  async runSynchronization(remote, source, retryConflicts) {
    let actor;
    const assertActor = () => {
      const current = typeof source === 'function' ? source() : source;
      if (actor && (current.id !== actor.id || current.generation !== actor.generation))
        throw failure('La sesión cambió durante la sincronización. Vuelve a intentarlo.', 401);
      return current;
    };
    try {
      const queue = await this.serial(() => { actor = { ...assertActor() }; return this.ledger.pending(); });
      const isHoldDraftOp = (method, path) =>
        (method === 'PUT' || method === 'DELETE') &&
        (/^\/api\/compras-espera\/[1-9]\d*$/.test(path) || /^\/api\/espera\/[1-9]\d*$/.test(path));
      const isHoldDraftConflictError = (status, message) => {
        if (status === 404) return true;
        if (status !== 409) return false;
        const textMsg = String(message || '');
        return /^Esta (?:venta|compra) en espera (?:cambió|ya fue)/i.test(textMsg) ||
          /^Uno o más artículos (?:de la venta|vinculados a la compra) en espera/i.test(textMsg);
      };
      for (const queuedOp of queue) {
        const current = await this.serial(() => {
          assertActor();
          // Releer siempre desde SQLite para reflejar wire=NULL/deviceId tras auto-resoluciones previas.
          const operation = this.ledger.operation(queuedOp.operation_id);
          if (!operation || (operation.status !== 'pending' && operation.status !== 'conflict')) return null;
          if (operation.record.actor.id !== actor.id) throw failure('Inicia sesión con la cuenta que registró las operaciones pendientes.', 401);
          const canAutoRetryHoldConflict = operation.status === 'conflict' &&
            isHoldDraftOp(operation.record.method, operation.record.path) &&
            isHoldDraftConflictError(409, operation.error);
          if (operation.status === 'conflict' && !retryConflicts && !canAutoRetryHoldConflict) {
            throw failure(operation.error || 'Revisa la operación pendiente antes de continuar.');
          }
          const envelope = this.mappedEnvelope(operation);
          // Freeze bytes before sending: an unknown outcome always retries the same envelope.
          this.ledger.wire(operation.operation_id, envelope);
          return { operation, envelope };
        });
        if (!current) continue;
        const { operation, envelope } = current;
        let reply;
        try { reply = await remote('/api/sync/operations', { method: 'POST', body: envelope, key: envelope.operationId, receiptOnly: true, backupVersion: inferWireBackupVersion(envelope) }); }
        catch (error) {
          const isHoldDraft = isHoldDraftOp(envelope.method, envelope.path);
          if (isHoldDraft && isHoldDraftConflictError(error.status, error.message)) {
            await this.serial(() => {
              assertActor();
              this.ledger.transaction(() => {
                const reason = error.status === 404 ? 'hold_already_closed' : 'hold_version_conflict';
                const laterSameHold = this.ledger.pending().filter((row) =>
                  row.sequence > operation.sequence &&
                  row.record?.path === operation.record.path &&
                  isHoldDraftOp(row.record?.method, row.record?.path),
                );
                if (error.status === 404 && envelope.method === 'DELETE') {
                  this.ledger.database.prepare("UPDATE operations SET status='synced',receipt=?,error=NULL WHERE operation_id=?")
                    .run(JSON.stringify({ operationId: envelope.operationId, deviceId: envelope.deviceId, sequence: envelope.sequence, skippedStaleDelete: true }), operation.operation_id);
                } else {
                  const archiveRecord = {
                    id: randomUUID(),
                    date: new Date().toISOString(),
                    actorId: actor.id,
                    deviceId: this.ledger.get('deviceId'),
                    databaseId: this.ledger.get('databaseId'),
                    operationIds: [operation.operation_id],
                    operations: [operation],
                    singleConflict: true,
                    autoResolvedReason: reason,
                  };
                  this.ledger.database.prepare('INSERT INTO reconciliation_archives VALUES(?,?)').run(archiveRecord.id, JSON.stringify(archiveRecord));
                  this.ledger.database.prepare("UPDATE operations SET status='archived',error=NULL WHERE operation_id=?").run(operation.operation_id);
                }
                for (const stale of laterSameHold) {
                  const staleArchive = {
                    id: randomUUID(),
                    date: new Date().toISOString(),
                    actorId: actor.id,
                    deviceId: this.ledger.get('deviceId'),
                    databaseId: this.ledger.get('databaseId'),
                    operationIds: [stale.operation_id],
                    operations: [stale],
                    singleConflict: true,
                    autoResolvedReason: reason,
                  };
                  this.ledger.database.prepare('INSERT INTO reconciliation_archives VALUES(?,?)').run(staleArchive.id, JSON.stringify(staleArchive));
                  this.ledger.database.prepare("UPDATE operations SET status='archived',wire=NULL,error=NULL WHERE operation_id=?").run(stale.operation_id);
                }
                this.ledger.database.prepare("UPDATE operations SET wire=NULL WHERE sequence>? AND status IN ('pending','conflict')")
                  .run(operation.sequence);
                this.ledger.set('streamStart', operation.sequence);
                this.ledger.set('deviceId', randomUUID());
                this.ledger.set('needsRefresh', true);
              });
            });
            continue;
          }
          await this.serial(() => {
            assertActor();
            if ([400, 403, 404, 409].includes(error.status)) this.ledger.conflict(operation.operation_id, error.message);
          });
          throw error;
        }
        await this.serial(() => {
          assertActor();
          if (reply.receipt?.operationId !== envelope.operationId || reply.receipt.deviceId !== envelope.deviceId || reply.receipt.sequence !== envelope.sequence)
            throw failure('El servidor no confirmó la identidad de la operación.', 503);
          this.ledger.transaction(() => {
            let idsAligned = true;
            for (const [table, localIds] of Object.entries(operation.record.created)) {
              if (table === 'bitacora_actividad') continue;
              const remoteIds = reply.receipt.created[table] || [];
              if (localIds.length !== remoteIds.length) throw failure('El servidor confirmó un conjunto distinto de registros.', 503);
              localIds.forEach((local, index) => {
                if (Number(local) !== Number(remoteIds[index])) idsAligned = false;
                this.ledger.bind(table, local, remoteIds[index]);
              });
            }
            const prevRemoteRev = this.ledger.get('remoteRevision');
            const sequential = prevRemoteRev !== null && reply.snapshot?.revision === prevRemoteRev + 1;
            this.ledger.database.prepare("UPDATE operations SET status='synced',receipt=?,error=NULL WHERE operation_id=?")
              .run(JSON.stringify(reply.receipt), operation.operation_id);
            this.ledger.set('remoteRevision', reply.snapshot.revision);
            if (idsAligned && sequential && reply.bootstrapEtag && !this.ledger.get('needsRefresh')) {
              this.ledger.set('bootstrapEtag', reply.bootstrapEtag);
            } else {
              this.ledger.set('needsRefresh', true);
            }
            this.ledger.set('lastSync', new Date().toISOString());
          });
        });
      }
      const checkpoint = await this.serial(() => {
        assertActor();
        return { pending: this.ledger.pending().length, etag: this.pool && !this.ledger.get('needsRefresh') && this.ledger.get('bootstrapEtag') };
      });
      if (!checkpoint.pending) {
        const download = await remote('/api/sync/bootstrap', { ...(checkpoint.etag && { etag: checkpoint.etag }) });
        await this.serial(async () => {
          assertActor();
          // Local writes remain available during the download. Never replace their durable projection.
          if (this.ledger.pending().length) return;
          if (download.notModified) {
            if (!checkpoint.etag || bareTag(download.etag) !== bareTag(checkpoint.etag) || this.ledger.get('needsRefresh'))
              throw failure('El servidor no confirmó la versión descargada.', 503);
          } else if (!this.pool || this.ledger.get('needsRefresh') || download.snapshot.databaseId !== this.ledger.get('databaseId') || download.snapshot.revision !== this.ledger.get('remoteRevision') || (download.etag && bareTag(download.etag) !== bareTag(this.ledger.get('bootstrapEtag')))) {
            await this.adopt(download);
          } else if (download.etag) this.ledger.set('bootstrapEtag', download.etag);
          this.ledger.set('lastSync', new Date().toISOString());
        });
      }
      await this.serial(() => { assertActor(); this.connection = 'online'; this.lastError = null; });
    } catch (error) {
      await this.serial(() => {
        try { assertActor(); } catch { return; }
        this.connection = error.status === 401 ? 'authentication'
          : error.status === 426 ? 'upgrade'
          : [400, 403, 404, 409].includes(error.status) ? 'conflict' : 'offline';
        this.lastError = error.status && error.status < 500 ? error.message : 'Sin conexión al servidor. Las operaciones confirmadas quedan guardadas en este equipo.';
      });
    }
    return this.status();
  }
  reconcile(remote, actor, target) {
    if (!this.reconciliationFlight) this.reconciliationFlight = this.runReconciliation(remote, actor, target).finally(() => { this.reconciliationFlight = null; });
    return this.reconciliationFlight;
  }
  async runReconciliation(remote, source, target) {
    await this.syncFlight;
    let actor;
    const assertActor = () => {
      const current = typeof source === 'function' ? source() : source;
      if (actor && (actor.id !== current.id || actor.generation !== current.generation)) throw failure('La sesión cambió durante la revisión. Reanúdala con la cuenta original.', 401);
      return current;
    };
    const intent = await this.serial(() => {
      actor = { ...assertActor() };
      const prior = this.ledger.get('reconciliation');
      const operations = this.ledger.pending();
      const expected = prior || { deviceId: this.ledger.get('deviceId'), databaseId: this.ledger.get('databaseId'), operationIds: operations.map(row => row.operation_id) };
      if (target?.acknowledged !== true || target.deviceId !== expected.deviceId || target.databaseId !== expected.databaseId || canonical(target.operationIds) !== canonical(expected.operationIds))
        throw failure('La lista de operaciones cambió. Revisa los pendientes antes de confirmar.');
      if (!operations.length || operations.some(row => row.record.actor.id !== actor.id) || prior && prior.actorId !== actor.id)
        throw failure('Inicia sesión con la cuenta que registró las operaciones pendientes.', 401);
      if (prior) return prior;
      const record = { ...expected, id: randomUUID(), date: new Date().toISOString(), actorId: actor.id, operations, checkpoint: this.ledger.backup() };
      this.ledger.set('reconciliation', record);
      return record;
    });
    const body = { deviceId: intent.deviceId, databaseId: intent.databaseId, operationIds: intent.operationIds };
    let download;
    try { download = await remote('/api/sync/retire', { method: 'POST', body }); }
    catch (error) {
      await this.serial(() => {
        assertActor();
        const proof = error.retirementRejection;
        if (proof?.actorId === actor.id && proof.deviceId === body.deviceId && proof.databaseId === body.databaseId && canonical(proof.operationIds) === canonical(body.operationIds))
          this.ledger.set('reconciliation', null);
        this.lastError = error.status && error.status < 500 ? error.message : 'La revisión espera confirmación del servidor. Los originales permanecen guardados; reanuda la revisión al reconectar.';
      });
      throw error;
    }
    return this.serial(async () => {
      assertActor();
      const receipt = download.retirement;
      if (receipt?.actorId !== actor.id || receipt.deviceId !== body.deviceId || receipt.databaseId !== body.databaseId || canonical(receipt.operationIds) !== canonical(body.operationIds))
        throw failure('El servidor no confirmó las operaciones seleccionadas para revisión.', 503);
      this.ledger.transaction(() => {
        this.ledger.database.prepare('INSERT INTO reconciliation_archives VALUES(?,?)').run(intent.id, JSON.stringify({ ...intent, retirement: receipt }));
        const archive = this.ledger.database.prepare("UPDATE operations SET status='archived' WHERE operation_id=?");
        for (const id of intent.operationIds) archive.run(id);
        this.ledger.set('streamStart', this.ledger.database.prepare('SELECT COALESCE(max(sequence),0) AS n FROM operations').get().n);
        this.ledger.set('deviceId', randomUUID());
        this.saveDownload(download);
        this.ledger.set('reconciliation', null);
      });
      await this.rebuild({ reuse: true });
      this.connection = 'online'; this.lastError = null;
      return this.status();
    });
  }
  async discardConflict(operationId, actor) {
    if (!operationId || typeof operationId !== 'string') throw failure('Falta el identificador de la operación.', 400);
    await this.syncFlight;
    if (this.reconciliationFlight || this.ledger.get('reconciliation')) {
      throw failure('Hay una revisión general en curso. Complétala o reanúdala antes de omitir una operación.');
    }
    return this.serial(() => {
      const op = this.ledger.operation(operationId);
      if (!op || op.status !== 'conflict') {
        throw failure('La operación ya no está en conflicto o no existe.', 404);
      }
      if (op.record?.actor?.id !== actor.id && !isOwnerRole(actor.role)) {
        throw failure('Inicia sesión con la cuenta que registró esta operación o como dueño para omitirla.', 403);
      }
      const referencedTables = new Set([
        'clientes', 'suplidores', 'formulas_precios', 'productos', 'turnos_caja',
        'ventas', 'compras', 'cuentas_taller', 'cuentas_taller_items',
        'ventas_espera', 'compras_espera', 'venta_detalles', 'compra_detalles',
      ]);
      const createdEntries = Object.entries(op.record?.created || {}).filter(
        ([table, ids]) => referencedTables.has(table) && Array.isArray(ids) && ids.length > 0,
      );
      if (createdEntries.length > 0 && this.ledger.pending().length > 1) {
        throw failure('Esta operación creó registros usados por otras operaciones pendientes. Usa «Revisar pendientes» para conciliar la cola.');
      }
      this.ledger.transaction(() => {
        const archiveRecord = {
          id: randomUUID(),
          date: new Date().toISOString(),
          actorId: actor.id,
          deviceId: this.ledger.get('deviceId'),
          databaseId: this.ledger.get('databaseId'),
          operationIds: [operationId],
          operations: [op],
          singleConflict: true,
        };
        this.ledger.database.prepare('INSERT INTO reconciliation_archives VALUES(?,?)').run(archiveRecord.id, JSON.stringify(archiveRecord));
        this.ledger.database.prepare("UPDATE operations SET status='archived',error=NULL WHERE operation_id=?").run(operationId);
        this.ledger.database.prepare("UPDATE operations SET wire=NULL WHERE sequence>? AND status IN ('pending','conflict')").run(op.sequence);
        this.ledger.set('streamStart', op.sequence);
        this.ledger.set('deviceId', randomUUID());
        this.ledger.set('needsRefresh', true);
        if (this.ledger.pending().every((row) => row.status !== 'conflict')) {
          this.lastError = null;
          if (this.connection === 'conflict') this.connection = 'online';
        }
      });
      return this.status();
    });
  }
  async close() { await this.reconciliationFlight?.catch(() => {}); await this.syncFlight; await this.tail; await this.pool?.end(); this.ledger.close(); }
}
