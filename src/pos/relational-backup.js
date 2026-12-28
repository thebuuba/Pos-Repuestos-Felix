import { cents, costUnits, fail, integer, productCode, quantityUnits, signedCents, text } from './operation-fields.js';
import { formulaValues, settingValue } from './contact-operations.js';
import { readSchemaCapabilities } from './schema-capabilities.js';

// Fixed column lists are shared by export/import; no names come from uploaded SQL.
const v3 = {
  configuracion: ['id', 'empresa', 'tasa_itbis', 'version', 'actualizado_en'],
  clientes: ['id', 'nombre', 'rnc', 'tel', 'saldo_apertura', 'activo', 'version', 'creado_en', 'actualizado_en'],
  suplidores: ['id', 'nombre', 'rnc', 'tel', 'activo', 'version', 'creado_en', 'actualizado_en'],
  productos: ['id', 'codigo', 'nombre', 'costo', 'precio1', 'precio2', 'precio3', 'stock', 'activo', 'version', 'creado_en', 'actualizado_en', 'marca', 'categoria', 'ubicacion', 'stock_minimo', 'gravado'],
  ventas: ['id', 'cliente_id', 'cliente_nombre', 'cliente_rnc', 'fecha', 'creado_en', 'tipo_comprobante', 'ncf', 'condicion', 'base', 'itbis', 'total'],
  venta_detalles: ['id', 'venta_id', 'producto_id', 'codigo', 'nombre', 'cantidad', 'nivel_precio', 'precio', 'base', 'itbis', 'total'],
  compras: ['id', 'suplidor_id', 'suplidor_nombre', 'numero', 'fecha', 'creado_en', 'total'],
  compra_detalles: ['id', 'compra_id', 'producto_id', 'codigo', 'nombre', 'cantidad', 'costo', 'precio1', 'precio2', 'precio3', 'total'],
  movimientos_inventario: ['id', 'producto_id', 'venta_detalle_id', 'compra_detalle_id', 'tipo', 'cantidad', 'existencia_posterior', 'motivo', 'creado_en'],
};

const v2 = { ...v3, productos: v3.productos.filter(col => !['marca', 'categoria', 'ubicacion', 'stock_minimo', 'gravado'].includes(col)) };
const v4 = {
  configuracion: [...v3.configuracion, 'rnc', 'tel', 'correo', 'direccion', 'redondeo', 'nivel_precio_predeterminado', 'formato_impresion', 'pie_ticket', 'permitir_stock_negativo'],
  clientes: [...v3.clientes, 'correo', 'direccion', 'limite_credito', 'es_contado'],
  formulas_precios: ['id', 'nombre', 'factor_costo', 'recargo1', 'recargo2', 'recargo3', 'activo', 'version', 'creado_en', 'actualizado_en'],
  suplidores: [...v3.suplidores, 'correo', 'contacto', 'dias_credito', 'formula_id'],
  productos: v3.productos, ventas: v3.ventas, venta_detalles: v3.venta_detalles,
  compras: v3.compras, compra_detalles: v3.compra_detalles, movimientos_inventario: v3.movimientos_inventario,
};
const v5 = { ...v4, productos: [...v4.productos, 'notificar_minimo'] };
const v6 = {
  turnos_caja: ['id','usuario','cajero','fondo','abierto_en','cerrado_en','cerrado_por','esperado','contado','ventas','version'],
  ...v5,
  ventas: [...v5.ventas, 'caja_id', 'metodo_pago'],
  movimientos_caja: ['id','caja_id','tipo','monto','concepto','usuario','creado_en'],
};
const v7 = {
  turnos_caja: v6.turnos_caja,
  configuracion: [...v6.configuracion, 'meta_diaria'],
  secuencias_ncf: ['id','tipo','prefijo','inicio','fin','actual','vencimiento','activa','version','actualizado_en'],
  clientes: v6.clientes,
  formulas_precios: v6.formulas_precios,
  suplidores: v6.suplidores,
  productos: v6.productos,
  productos_codigos: ['id','producto_id','codigo','creado_en'],
  ventas: [...v6.ventas, 'descuento_porcentaje','descuento','estado','anulada_en','anulada_por','motivo_anulacion','vencimiento','version'],
  venta_detalles: v6.venta_detalles,
  compras: [...v6.compras, 'condicion','vencimiento','version'],
  compra_detalles: v6.compra_detalles,
  movimientos_inventario: v6.movimientos_inventario,
  movimientos_caja: v6.movimientos_caja,
  abonos_cuentas: ['id','tipo','venta_id','compra_id','caja_id','metodo_pago','monto','referencia','nota','usuario','creado_en'],
};
const v8 = {
  ...v7,
  cuentas_taller: ['id','cliente_id','cliente_nombre','mecanico','vehiculo','nota','estado','venta_id','abierta_por','abierta_en','cerrada_en','version'],
  cuentas_taller_items: ['id','cuenta_id','producto_id','codigo','nombre','gravado','nivel_precio','precio','cantidad','cantidad_devuelta','despachado_por','retirado_por','creado_en'],
};
const v9 = {
  ...v8,
  compras: [...v8.compras, 'estado','anulada_en','anulada_por','motivo_anulacion'],
};
const v10 = {
  ...v9,
  productos: [...v9.productos, 'referencia'],
};
const v11 = {
  ...v10,
  recordatorios: [
    'id', 'titulo', 'nota', 'fecha_limite', 'hora_limite', 'prioridad', 'estado',
    'cliente_id', 'suplidor_id', 'producto_id', 'creado_por', 'completado_por',
    'completado_en', 'activo', 'version', 'creado_en', 'actualizado_en',
  ],
};
const v12 = {
  ...v11,
  venta_detalles: [...v11.venta_detalles, 'costo_unitario'],
  cuentas_taller_items: [...v11.cuentas_taller_items, 'costo_unitario'],
};
const v13 = {
  ...v12,
  ventas_espera: [
    'id', 'etiqueta', 'cliente_id', 'cliente_nombre', 'comprobante', 'condicion',
    'metodo_pago', 'descuento_modo', 'descuento_valor', 'creado_por',
    'activo', 'version', 'creado_en', 'actualizado_en',
  ],
  ventas_espera_items: [
    'id', 'espera_id', 'producto_id', 'nivel_precio', 'cantidad',
  ],
};
const v14 = {
  ...v13,
  devoluciones_venta: [
    'id', 'venta_id', 'caja_id', 'movimiento_caja_id', 'metodo_reembolso',
    'motivo', 'total', 'usuario', 'creado_en',
  ],
  devoluciones_venta_items: [
    'id', 'devolucion_id', 'venta_detalle_id', 'producto_id', 'codigo',
    'nombre', 'cantidad', 'precio', 'total',
  ],
};
const v15 = {
  ...v14,
  compras: [...v14.compras, 'subtotal', 'ajuste', 'nota_ajuste'],
};
const v16 = {
  ...v15,
  configuracion: [...v15.configuracion, 'pin_edicion_hash'],
  bitacora_actividad: [
    'id', 'usuario_id', 'usuario_nombre', 'usuario_rol', 'modulo', 'accion',
    'severidad', 'entidad', 'entidad_id', 'resumen', 'detalle', 'creado_en',
  ],
};
const v17 = {
  ...v16,
  compras_espera: [
    'id', 'etiqueta', 'suplidor_id', 'suplidor_nombre', 'numero_factura', 'fecha_factura',
    'condicion', 'vencimiento', 'total_papel', 'ajuste', 'nota_ajuste', 'creado_por',
    'activo', 'version', 'creado_en', 'actualizado_en',
  ],
  compras_espera_items: [
    'id', 'espera_id', 'producto_id', 'codigo', 'referencia', 'nombre', 'categoria',
    'cantidad', 'precio_lista', 'precio_lista_auto', 'costo', 'costo_manual',
    'precio1', 'precio2', 'precio3',
  ],
};
// Parent rows precede children; reverse order is safe for transactional restore.
export const tables = {
  ...v17,
  ventas: [...v17.ventas, 'referencia_pago'],
  abonos_cuentas: [...v17.abonos_cuentas, 'ajuste_centavos', 'lote_id'],
  devoluciones_compra: [
    'id', 'compra_id', 'caja_id', 'movimiento_caja_id', 'metodo_reembolso',
    'motivo', 'total', 'usuario', 'creado_en',
  ],
  devoluciones_compra_items: [
    'id', 'devolucion_id', 'compra_detalle_id', 'producto_id', 'codigo',
    'nombre', 'cantidad', 'costo', 'total',
  ],
};
export const CURRENT_BACKUP_VERSION = 18;
export const LEGACY_SYNC_BACKUP_VERSION = 9;
const versionLayouts = { 2: v2, 3: v3, 4: v4, 5: v5, 6: v6, 7: v7, 8: v8, 9: v9, 10: v10, 11: v11, 12: v12, 13: v13, 14: v14, 15: v15, 16: v16, 17: v17, 18: tables };
export function layoutForVersion(version) {
  return versionLayouts[version] ?? null;
}
function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function validIsoDate(value, label = 'Fecha documental inválida.') {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      !Number.isFinite(Date.parse(value + 'T00:00:00Z')) || new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) !== value) {
    fail(label);
  }
}
const preferenceFields = { redondeo: 'redondeo', nivel_precio_predeterminado: 'nivelPrecioPredeterminado',
  formato_impresion: 'formatoImpresion', permitir_stock_negativo: 'permitirStockNegativo' };
const moneyColumns = new Set(['costo', 'costo_unitario', 'precio', 'precio1', 'precio2', 'precio3', 'base', 'itbis', 'subtotal', 'total','fondo','esperado','contado','ventas','monto','descuento']);
const optionalTextColumns = new Set(['rnc', 'tel', 'cliente_rnc', 'motivo', 'nota_ajuste', 'correo', 'direccion', 'contacto', 'pie_ticket', 'marca', 'categoria', 'ubicacion', 'referencia', 'referencia_pago', 'lote_id', 'nota', 'mecanico', 'vehiculo', 'retirado_por', 'hora_limite', 'creado_por', 'completado_por', 'descuento_valor', 'pin_edicion_hash', 'usuario_id', 'entidad', 'detalle', 'suplidor_nombre', 'numero_factura', 'total_papel', 'precio_lista']);
function validateBackupRow(table, row, columns, version) {
  if (!exactKeys(row, columns)) fail(`Fila inválida en ${table}.`);
  if (table === 'formulas_precios') formulaValues(row.factor_costo, row.recargo1, row.recargo2, row.recargo3);
  for (const key of columns) {
    const value = row[key];
    if (value === null && ((table === 'turnos_caja' && ['cerrado_en','cerrado_por','esperado','contado','ventas'].includes(key)) ||
      (table === 'ventas' && ['caja_id','metodo_pago','anulada_en','anulada_por','motivo_anulacion','vencimiento'].includes(key)) ||
      (table === 'venta_detalles' && key === 'costo_unitario') ||
      (table === 'compras' && ['vencimiento','anulada_en','anulada_por','motivo_anulacion'].includes(key)) ||
      (table === 'configuracion' && key === 'meta_diaria') ||
      (table === 'abonos_cuentas' && ['venta_id','compra_id','caja_id'].includes(key)) ||
      (table === 'cuentas_taller' && ['venta_id','cerrada_en'].includes(key)) ||
      (table === 'cuentas_taller_items' && key === 'costo_unitario') ||
      (table === 'recordatorios' && ['fecha_limite','cliente_id','suplidor_id','producto_id','completado_por','completado_en'].includes(key)) ||
      (table === 'ventas_espera' && key === 'cliente_id') ||
      (table === 'compras_espera' && ['suplidor_id', 'fecha_factura', 'vencimiento'].includes(key)) ||
      (table === 'compras_espera_items' && key === 'producto_id') ||
      (table === 'devoluciones_venta' && ['caja_id', 'movimiento_caja_id'].includes(key)) ||
      (table === 'devoluciones_compra' && ['caja_id', 'movimiento_caja_id'].includes(key)) ||
      (table === 'bitacora_actividad' && key === 'entidad_id'))) continue;
    if (key === 'id' || key === 'version' || (key.endsWith('_id') && key !== 'usuario_id' && key !== 'lote_id')) {
      if (value === null && ['venta_detalle_id', 'compra_detalle_id', 'formula_id'].includes(key)) continue;
      if (!['number', 'string'].includes(typeof value) || !/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value))) fail(`Identificador inválido en ${table}.`);
    } else if (key === 'lote_id') {
      if (typeof value !== 'string' || value.length > 80) fail('Identificador de lote inválido.');
    } else if (table === 'formulas_precios' && ['factor_costo', 'recargo1', 'recargo2', 'recargo3'].includes(key)) continue;
    else if (table === 'compras_espera' && key === 'ajuste') text(value, key, false);
    else if (table === 'compras_espera_items' && ['codigo', 'nombre', 'costo', 'precio1', 'precio2', 'precio3'].includes(key)) text(value, key, false);
    else if (table === 'secuencias_ncf' && ['inicio', 'fin', 'actual'].includes(key)) {
      const n = Number(value);
      if (!['number', 'string'].includes(typeof value) || !/^\d+$/.test(String(value)) || !Number.isSafeInteger(n) || n < 0 || n > 99999999) fail('Secuencia NCF inválida.');
    } else if (Object.hasOwn(preferenceFields, key)) settingValue(preferenceFields[key], value);
    else if (key === 'dias_credito') { if (value !== null) integer(value, key, 0); }
    else if (key === 'limite_credito' || key === 'meta_diaria') { if (value !== null) cents(value, key); }
    else if (key === 'descuento_porcentaje') {
      const pct = cents(value, key);
      if (pct > 10000n) fail('Porcentaje de descuento inválido.');
    } else if (key === 'codigo' && version >= 5) productCode(value);
    else if (version >= 5 && ['costo','costo_unitario','precio','precio1','precio2','precio3'].includes(key)) costUnits(value, key);
    else if (key === 'ajuste') signedCents(value, key);
    else if (key === 'ajuste_centavos') {
      const adj = signedCents(value, key);
      if (adj < -99n || adj > 99n) fail('Ajuste de centavos inválido.');
    }
    else if (moneyColumns.has(key)) cents(value, key);
    else if (key === 'saldo_apertura') {
      if (!['string', 'number'].includes(typeof value)) fail('Saldo de apertura inválido.');
      cents(String(value).replace(/^-/, ''), key);
    } else if (key === 'tasa_itbis') {
      if (!['string', 'number'].includes(typeof value) || !/^(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?)$/.test(String(value))) fail('Tasa ITBIS inválida.');
    } else if (['stock', 'cantidad', 'cantidad_devuelta', 'existencia_posterior', 'stock_minimo'].includes(key)) {
      if (version >= 5) {
        const signed = table === 'movimientos_inventario' && key === 'cantidad';
        const raw = signed && ['string', 'number'].includes(typeof value) ? String(value).replace(/^-/, '') : value;
        quantityUnits(raw, key, key === 'cantidad' ? 0.01 : 0);
      } else {
        if (!Number.isInteger(value) || value < -2147483648 || value > 2147483647) fail(`Cantidad inválida en ${table}.`);
        if (key === 'stock_minimo' && value < 0) fail('Existencia mínima inválida.');
      }
    } else if (['activo', 'gravado', 'es_contado', 'notificar_minimo', 'activa', 'precio_lista_auto', 'costo_manual'].includes(key)) { if (typeof value !== 'boolean') fail(`Estado inválido en ${table}.`); }
    else if (key === 'fecha' || key === 'vencimiento' || key === 'fecha_limite' || key === 'fecha_factura') {
      validIsoDate(value);
    } else if (table === 'recordatorios' && key === 'hora_limite') {
      if (typeof value !== 'string' || (value !== '' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(value))) fail('Hora límite inválida en recordatorios.');
    } else if (table === 'recordatorios' && key === 'prioridad') {
      if (!['baja', 'media', 'alta'].includes(value)) fail('Prioridad inválida en recordatorios.');
    } else if (table === 'recordatorios' && key === 'estado') {
      if (!['pendiente', 'completado'].includes(value)) fail('Estado inválido en recordatorios.');
    } else if (table === 'ventas_espera' && key === 'comprobante') {
      if (!['B01', 'B02', 'B14'].includes(value)) fail('Comprobante inválido en ventas_espera.');
    } else if ((table === 'ventas_espera' || table === 'compras_espera') && key === 'condicion') {
      if (!['contado', 'credito'].includes(value)) fail(`Condición inválida en ${table}.`);
    } else if (table === 'ventas_espera' && key === 'metodo_pago') {
      if (!['efectivo', 'tarjeta', 'transferencia', 'cheque'].includes(value)) fail('Método de pago inválido en ventas_espera.');
    } else if (table === 'ventas_espera' && key === 'descuento_modo') {
      if (!['percent', 'amount'].includes(value)) fail('Modo de descuento inválido en ventas_espera.');
    } else if (table === 'ventas_espera_items' && key === 'nivel_precio') {
      if (!['p1', 'p2', 'p3'].includes(value)) fail('Nivel de precio inválido en ventas_espera_items.');
    } else if ((table === 'devoluciones_venta' || table === 'devoluciones_compra') && key === 'metodo_reembolso') {
      if (!['efectivo', 'tarjeta', 'transferencia', 'cheque', 'credito'].includes(value)) fail(`Método de reembolso inválido en ${table}.`);
    } else if (table === 'bitacora_actividad' && key === 'usuario_rol') {
      if (!['dueno', 'cajero', 'sistema'].includes(value)) fail('Rol inválido en bitacora_actividad.');
    } else if (table === 'bitacora_actividad' && key === 'severidad') {
      if (!['info', 'aviso', 'alerta'].includes(value)) fail('Severidad inválida en bitacora_actividad.');
    } else if (key.endsWith('_en')) {
      const timestamp = version >= 6 ? /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,6}Z$/ : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
      if (typeof value !== 'string' || !timestamp.test(value) || !Number.isFinite(Date.parse(value))) fail('Fecha de registro inválida.');
    } else if (!(key === 'ncf' && value === null)) text(value, key, !optionalTextColumns.has(key));
  }
}

const backupTextCastColumns = new Set([
  'tasa_itbis', 'meta_diaria', 'saldo_apertura', 'limite_credito',
  'factor_costo', 'recargo1', 'recargo2', 'recargo3',
  'costo', 'costo_unitario', 'precio', 'precio1', 'precio2', 'precio3',
  'stock', 'stock_minimo', 'cantidad', 'cantidad_devuelta', 'existencia_posterior',
  'base', 'itbis', 'subtotal', 'ajuste', 'total', 'descuento_porcentaje', 'descuento',
  'fondo', 'esperado', 'contado', 'ventas', 'monto', 'ajuste_centavos',
]);

const backupLegacyIntColumns = new Set(['stock', 'stock_minimo', 'cantidad', 'existencia_posterior']);

function backupJsonColumnExpr(table, key, version = CURRENT_BACKUP_VERSION) {
  if (key === 'fecha' || key === 'vencimiento' || key === 'fecha_limite' || key === 'fecha_factura') return `${key}::text AS ${key}`;
  if (key.endsWith('_en')) return `to_char(${key} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${key}`;
  if (backupTextCastColumns.has(key)) {
    if (version < 5 && backupLegacyIntColumns.has(key)) return key;
    return `${key}::text AS ${key}`;
  }
  // Preservar tipo string de pg para columnas bigint (configuracion.id es smallint y permanece numérico).
  if ((key === 'id' && table !== 'configuracion') || key === 'version' ||
      (key.endsWith('_id') && key !== 'usuario_id' && key !== 'lote_id') ||
      (table === 'secuencias_ncf' && ['inicio', 'fin', 'actual'].includes(key))) {
    return `${key}::text AS ${key}`;
  }
  return key;
}

export async function rows(client, table, preciseDates = false, filter, columnList = tables[table]) {
  const columns = columnList.map(key => {
    if (key === 'fecha' || key === 'vencimiento' || key === 'fecha_limite' || key === 'fecha_factura') return `${key}::text AS ${key}`;
    if (preciseDates && key.endsWith('_en')) return `to_char(${key} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS ${key}`;
    return key;
  }).join(',');
  return (await client.query(`SELECT ${columns} FROM public.${table}${filter ? ' WHERE ' + filter.sql : ''} ORDER BY id`, filter?.values)).rows;
}

async function resolveExportVersion(client, version = CURRENT_BACKUP_VERSION, capabilities = null) {
  let targetVersion = Number.isInteger(version) && versionLayouts[version] ? version : CURRENT_BACKUP_VERSION;
  if (targetVersion < 15) return targetVersion;
  const caps = capabilities ?? await readSchemaCapabilities(client);
  if (targetVersion >= 18 && (!caps.withAccountV18 || !caps.withPurchaseReturns || !caps.withSalePayRef)) {
    targetVersion = 17;
  }
  if (targetVersion >= 17 && !caps.withHeldPurchases) {
    targetVersion = 16;
  }
  if (targetVersion >= 16 && (!caps.withAudit || !caps.withPin)) {
    targetVersion = 15;
  }
  if (targetVersion >= 15 && !caps.withAdj) {
    targetVersion = 14;
  }
  return targetVersion;
}

// Exporta todas las tablas del respaldo en una sola consulta SQL como cadenas JSON crudas por tabla.
export async function exportBackupRaw(client, version = CURRENT_BACKUP_VERSION, capabilities = null) {
  const targetVersion = await resolveExportVersion(client, version, capabilities);
  const targetLayout = versionLayouts[targetVersion];
  const tableEntries = Object.entries(targetLayout);
  const selectList = tableEntries.map(([table, columnList]) => {
    const cols = columnList.map(key => backupJsonColumnExpr(table, key, targetVersion)).join(',');
    return `COALESCE((SELECT json_agg(t ORDER BY (t.id)::bigint) FROM (SELECT ${cols} FROM public.${table}) t), '[]'::json)::text AS "${table}"`;
  }).join(',\n      ');
  const row = (await client.query(`SELECT\n      ${selectList}`)).rows[0];
  const tableJson = {};
  for (const [table] of tableEntries) {
    tableJson[table] = typeof row[table] === 'string' ? row[table] : '[]';
  }
  return {
    version: targetVersion,
    format: 'repuestos-felix-relacional',
    exportedAt: new Date().toISOString(),
    tableNames: tableEntries.map(([table]) => table),
    tableJson,
  };
}

export async function exportBackup(client, version = CURRENT_BACKUP_VERSION, capabilities = null) {
  const raw = await exportBackupRaw(client, version, capabilities);
  const data = {};
  for (const table of raw.tableNames) {
    data[table] = JSON.parse(raw.tableJson[table]);
  }
  return { version: raw.version, format: raw.format, exportedAt: raw.exportedAt, tables: data };
}

// INSERT usa los valores predeterminados de SQL para las columnas ausentes.
export function backupLayout(backup) {
  if (backup && typeof backup === 'object' && !Array.isArray(backup) &&
      backup.format === 'repuestos-felix-relacional' &&
      Number.isInteger(backup.version) && backup.version > CURRENT_BACKUP_VERSION) {
    fail('El servidor utiliza un formato de datos más reciente. Actualiza la aplicación de escritorio para continuar sincronizando.', 426);
  }
  const layout = layoutForVersion(backup?.version);
  if (!layout || backup.format !== 'repuestos-felix-relacional' || !exactKeys(backup.tables, Object.keys(layout)))
    fail('Formato de respaldo inválido.');
  for (const [table, columns] of Object.entries(layout)) {
    const entries = backup.tables[table];
    if (!Array.isArray(entries) || entries.length > 100000) fail(`Revisa la tabla ${table}.`);
    for (const row of entries) validateBackupRow(table, row, columns, backup.version);
  }
  if (backup.tables.configuracion.length !== 1 || Number(backup.tables.configuracion[0].id) !== 1) fail('Configuración de respaldo inválida.');
  if (backup.version >= 4) {
    const marked = backup.tables.clientes.filter(c => c.es_contado);
    if (marked.length > 1 || marked.some(c => !c.activo)) fail('Identidad de contado inválida.');
    const active = new Set(backup.tables.formulas_precios.filter(f => f.activo).map(f => Number(f.id)));
    if (backup.tables.suplidores.some(s => s.formula_id !== null && !active.has(Number(s.formula_id))))
      fail('El respaldo contiene una referencia a una fórmula inexistente o inactiva.');
  }
  return layout;
}
