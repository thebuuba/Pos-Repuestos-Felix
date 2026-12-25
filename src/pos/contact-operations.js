import { normalizeFormula } from '../domain/pricing.js';
import { OperationError, cents, fail, id, integer, money, text } from './operation-fields.js';
import { isOwner } from './roles.js';
import { hasAuditTable, hasPinColumn, hashEditPin, verifyEditPin } from './audit-pin.js';
import { normalizeOptionalOpeningBills } from './cash-operations.js';
import { hasPurchaseReturnsTables } from './account-operations.js';

const optionalText = value => text(value, 'el texto', false);
const nullable = validate => value => value === null ? null : validate(value);
const oneOf = (value, options, field) => {
  if (!options.includes(value)) fail(`Revisa ${field}.`);
  return value;
};

export function formulaValues(factor, p1, p2, p3) {
  try {
    const { costFactor, margins } = normalizeFormula({ costFactor: factor, margins: { p1, p2, p3 } });
    return [costFactor, margins.p1, margins.p2, margins.p3];
  } catch (error) {
    if (error instanceof RangeError) fail(error.message);
    throw error;
  }
}

function taxRate(percent) {
  if (!['number', 'string'].includes(typeof percent) || !/^\d{1,3}(?:\.\d{1,4})?$/.test(String(percent)) || Number(percent) > 100)
    fail('ITBIS debe estar entre 0 y 100% con hasta cuatro decimales.');
  return (Number(percent) / 100).toFixed(6);
}
const settings = {
  empresa: ['empresa', value => text(value, 'la empresa')],
  rnc: ['rnc', optionalText], tel: ['tel', optionalText], correo: ['correo', optionalText], direccion: ['direccion', optionalText],
  itbisPorcentaje: ['tasa_itbis', taxRate],
  redondeo: ['redondeo', value => oneOf(value, [0, 1, 5, 10, 25], 'el redondeo')],
  nivelPrecioPredeterminado: ['nivel_precio_predeterminado', value => oneOf(value, [null, 'p1', 'p2', 'p3'], 'el nivel de precio')],
  formatoImpresion: ['formato_impresion', value => oneOf(value, [null, 'Térmica 80 mm', 'Térmica 58 mm', 'Carta (8.5 x 11)'], 'el formato de impresión')],
  pieTicket: ['pie_ticket', optionalText],
  permitirStockNegativo: ['permitir_stock_negativo', value => oneOf(value, [false], 'el control de existencias')],
  metaDiaria: ['meta_diaria', nullable(value => money(cents(value, 'la meta diaria')))],
};
export const settingValue = (field, value) => settings[field][1](value);

function allowedKeys(body, mutable, existing) {
  const allowed = new Set(['databaseId', ...mutable]);
  if (existing) allowed.add('version');
  if (Object.keys(body).some(key => !allowed.has(key))) fail('El formulario contiene campos no admitidos.');
}
export function normalizeThemeColor(value) {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value !== 'string') fail('Elige un color hexadecimal válido (ejemplo: #1d4ed8).');
  const clean = value.trim().toLowerCase();
  if (!clean) return '';
  if (!/^#[0-9a-f]{6}$/.test(clean)) fail('Elige un color hexadecimal válido (ejemplo: #1d4ed8).');
  return clean === '#c3131f' ? '' : clean;
}

export function formatThemeColorDetalle(color) {
  const normalized = typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color.trim())
    ? color.trim().toLowerCase()
    : '';
  return normalized ? `Color: ${normalized}` : 'Color: predeterminado';
}

export function parseThemeColorFromDetalle(detalle) {
  if (typeof detalle !== 'string' || !detalle.trim()) return null;
  const trimmed = detalle.trim().toLowerCase();
  if (trimmed === 'color: predeterminado') return '';
  const match = /^color:\s*(#[0-9a-f]{6})$/i.exec(trimmed);
  if (!match) return null;
  return match[1] === '#c3131f' ? '' : match[1];
}

export function normalizeAllowCredit(value) {
  if (typeof value !== 'boolean') fail('El permiso de crédito debe ser booleano.');
  return value;
}

export function formatCustomerCreditDetalle(allowsCredit) {
  return allowsCredit ? 'Crédito: habilitado' : 'Crédito: bloqueado';
}

export function parseCustomerCreditFromDetalle(detalle) {
  if (typeof detalle !== 'string' || !detalle.trim()) return null;
  const normalized = detalle
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  if (normalized === 'credito: habilitado') return true;
  if (normalized === 'credito: bloqueado') return false;
  return null;
}

export async function readCustomerAllowsCredit(client, customerId, fallbackPolicy = null) {
  if (await hasAuditTable(client)) {
    const row = (await client.query(
      `SELECT detalle FROM public.bitacora_actividad
       WHERE entidad='cliente' AND entidad_id=$1 AND accion='cliente_credito'
       ORDER BY id DESC LIMIT 1`,
      [customerId],
    )).rows[0];
    const parsed = parseCustomerCreditFromDetalle(row?.detalle);
    if (typeof parsed === 'boolean') return parsed;
  }
  if (fallbackPolicy && typeof fallbackPolicy === 'object') {
    const fallback = fallbackPolicy[String(customerId)];
    if (typeof fallback === 'boolean') return fallback;
  }
  return true;
}

export async function settingsOperation(client, body, actor = null) {
  allowedKeys(body, [...Object.keys(settings), 'pinEdicion', 'pinEdicionActual', 'billetesAperturaOpcionales', 'colorTema'], true);
  const changes = Object.entries(settings).filter(([field]) => Object.hasOwn(body, field));
  const hasPinChange = Object.hasOwn(body, 'pinEdicion');
  const hasOptionalBills = Object.hasOwn(body, 'billetesAperturaOpcionales');
  const hasThemeColor = Object.hasOwn(body, 'colorTema');
  if (!changes.length && !hasPinChange && !hasOptionalBills && !hasThemeColor) fail('Indica los datos de configuración que deseas guardar.');
  const values = changes.map(([field]) => settingValue(field, body[field]));
  const columns = changes.map(([, [column]]) => column);
  let optionalBills = null;
  if (hasOptionalBills) {
    if (!isOwner(actor?.role)) fail('Solo el dueño puede configurar los billetes opcionales al abrir caja.', 403);
    optionalBills = normalizeOptionalOpeningBills(body.billetesAperturaOpcionales);
  }
  let themeColor = null;
  if (hasThemeColor) {
    if (!isOwner(actor?.role)) fail('Solo el dueño puede cambiar el color del sistema.', 403);
    themeColor = normalizeThemeColor(body.colorTema);
  }
  let pinAction = null;
  if (hasPinChange) {
    if (!isOwner(actor?.role)) fail('Solo el dueño puede configurar o cambiar el PIN de autorización.', 403);
    if (!(await hasPinColumn(client))) {
      fail('Actualiza el esquema de la base de datos (bitacora_y_pin) antes de configurar el PIN.', 409);
    }
    const currentRow = (await client.query('SELECT version, pin_edicion_hash FROM configuracion WHERE id=1 FOR UPDATE')).rows[0];
    if (!currentRow || Number(currentRow.version) !== id(body.version, 'la versión')) {
      fail('La configuración cambió. Actualiza antes de guardar.', 409);
    }
    const existingHash = currentRow.pin_edicion_hash || '';
    if (existingHash) {
      const providedCurrent = typeof body.pinEdicionActual === 'string' ? body.pinEdicionActual.trim() : '';
      if (!verifyEditPin(providedCurrent, existingHash)) {
        const err = new OperationError('El PIN actual no coincide.', 403);
        err.code = 'PIN_INVALID';
        err.auditFailure = {
          actor,
          modulo: 'configuracion',
          accion: 'pin_fallido',
          severidad: 'alerta',
          entidad: 'configuracion',
          entidadId: 1,
          resumen: 'Intento fallido al cambiar o desactivar el PIN de autorización',
          detalle: 'El PIN actual ingresado no coincide.',
        };
        throw err;
      }
    }
    if (body.pinEdicion === null || body.pinEdicion === '') {
      columns.push('pin_edicion_hash');
      values.push('');
      pinAction = 'disabled';
    } else {
      columns.push('pin_edicion_hash');
      values.push(hashEditPin(body.pinEdicion));
      pinAction = existingHash ? 'changed' : 'enabled';
    }
  }
  const assignments = columns.map((column, index) => column + '=$' + (index + 2));
  const setClause = assignments.length ? `${assignments.join(',')},version=version+1,actualizado_en=now()` : 'version=version+1,actualizado_en=now()';
  const result = await client.query(`UPDATE configuracion SET ${setClause}
    WHERE id=1 AND version=$1 RETURNING id`, [id(body.version, 'la versión'), ...values]);
  if (!result.rowCount) fail('La configuración cambió. Actualiza antes de guardar.', 409);
  return {
    id: 1,
    ...(pinAction ? { pinAction } : {}),
    ...(hasOptionalBills ? { billetesAperturaOpcionales: optionalBills } : {}),
    ...(hasThemeColor ? { colorTema: themeColor } : {}),
  };
}

const common = { nombre: ['nombre', value => text(value, 'el nombre')], rnc: ['rnc', optionalText],
  tel: ['tel', optionalText], correo: ['correo', optionalText] };
const customer = { ...common, direccion: ['direccion', optionalText],
  limiteCredito: ['limite_credito', nullable(value => money(cents(value, 'el límite de crédito')))] };
const supplier = { ...common, contacto: ['contacto', optionalText],
  diasCredito: ['dias_credito', nullable(value => integer(value, 'los días de crédito', 0))],
  formulaId: ['formula_id', nullable(value => id(value, 'la fórmula'))] };
const formulaFields = ['nombre', 'factorCosto', 'recargo1', 'recargo2', 'recargo3'];

async function refuseUsedRecord(client, table, recordId) {
  if (table === 'clientes') {
    const result = await client.query(`SELECT 1 FROM clientes c WHERE c.id=$1 AND
      c.saldo_apertura
      + COALESCE((SELECT sum(v.total) FROM ventas v WHERE v.cliente_id=c.id AND v.condicion='Credito' AND v.estado='activa'),0)
      - COALESCE((SELECT sum(a.monto) FROM abonos_cuentas a JOIN ventas v ON v.id=a.venta_id WHERE v.cliente_id=c.id AND v.condicion='Credito' AND v.estado='activa'),0)
      - COALESCE((SELECT sum(d.total) FROM devoluciones_venta d JOIN ventas v ON v.id=d.venta_id WHERE v.cliente_id=c.id AND v.condicion='Credito' AND v.estado='activa' AND d.metodo_reembolso='credito'),0)<>0`, [recordId]);
    if (result.rowCount) fail('El cliente tiene saldo pendiente.', 409);
    const workshop = await client.query("SELECT 1 FROM cuentas_taller WHERE cliente_id=$1 AND estado='abierta' LIMIT 1", [recordId]);
    if (workshop.rowCount) fail('El cliente tiene una cuenta de taller abierta.', 409);
  }
  if (table === 'suplidores') {
    const withPurchaseReturns = await hasPurchaseReturnsTables(client);
    const returnCreditSubquery = withPurchaseReturns
      ? "- COALESCE((SELECT sum(d.total) FROM devoluciones_compra d JOIN compras c ON c.id=d.compra_id WHERE c.suplidor_id=s.id AND c.condicion='Credito' AND c.estado='activa' AND d.metodo_reembolso='credito'),0)"
      : '';
    const result = await client.query(`SELECT 1 FROM suplidores s WHERE s.id=$1 AND
      COALESCE((SELECT sum(c.total) FROM compras c WHERE c.suplidor_id=s.id AND c.condicion='Credito' AND c.estado='activa'),0)
      - COALESCE((SELECT sum(a.monto) FROM abonos_cuentas a JOIN compras c ON c.id=a.compra_id WHERE c.suplidor_id=s.id AND c.condicion='Credito' AND c.estado='activa'),0)
      ${returnCreditSubquery}<>0`, [recordId]);
    if (result.rowCount) fail('El suplidor tiene saldo pendiente.', 409);
  }
  if (table === 'formulas_precios') {
    const used = await client.query('SELECT 1 FROM suplidores WHERE formula_id=$1 AND activo LIMIT 1', [recordId]);
    if (used.rowCount) fail('La fórmula está asignada a un suplidor.', 409);
  }
}

export async function contactOperation(client, resource, method, recordId, body, actor = null, context = null) {
  const isFormula = resource === 'formulas';
  const table = isFormula ? 'formulas_precios' : resource === 'clientes' ? 'clientes' : 'suplidores';
  const fields = table === 'clientes' ? customer : supplier;
  const keys = isFormula
    ? formulaFields
    : table === 'clientes'
      ? [...Object.keys(fields), 'permiteCredito']
      : Object.keys(fields);
  allowedKeys(body, method === 'DELETE' ? [] : keys, recordId !== null);

  // La asignación y la baja adquieren primero el mismo bloqueo de fórmula.
  if (table === 'suplidores' && body.formulaId != null) {
    const formula = await client.query('SELECT activo FROM formulas_precios WHERE id=$1 FOR SHARE', [id(body.formulaId, 'la fórmula')]);
    if (!formula.rows[0]?.activo) fail('Selecciona una fórmula activa.');
  }
  let previous = null;
  if (recordId !== null) {
    const version = id(body.version, 'la versión');
    previous = (await client.query(`SELECT * FROM ${table} WHERE id=$1 FOR UPDATE`, [recordId])).rows[0];
    if (!previous?.activo || Number(previous.version) !== version) fail('El registro cambió. Actualiza antes de guardar.', 409);
    if (previous.es_contado) fail('El cliente de contado está protegido.', 409);
  }
  const hasAllowCredit = table === 'clientes' && method !== 'DELETE' && Object.hasOwn(body, 'permiteCredito');
  let nextAllowCredit = null;
  let creditPolicyChanged = false;
  if (hasAllowCredit) {
    nextAllowCredit = normalizeAllowCredit(body.permiteCredito);
    const prevAllowCredit = method === 'POST'
      ? true
      : await readCustomerAllowsCredit(client, recordId, context?.customerCreditPolicy ?? null);
    creditPolicyChanged = nextAllowCredit !== prevAllowCredit;
    if (creditPolicyChanged) {
      if (!isOwner(actor?.role)) {
        fail('Solo el dueño puede autorizar o bloquear el crédito de un cliente.', 403);
      }
      if (!(await hasAuditTable(client))) {
        fail('Actualiza el esquema de la base de datos (bitacora_y_pin) antes de configurar el permiso de crédito por cliente.', 409);
      }
    }
  }
  if (table === 'clientes' && method !== 'DELETE' && !isOwner(actor?.role) && Object.hasOwn(body, 'limiteCredito')) {
    const nextLimit = body.limiteCredito === null ? null : money(cents(body.limiteCredito, 'el límite de crédito'));
    const prevLimit = previous?.limite_credito == null ? null : String(previous.limite_credito);
    if (method === 'POST' ? nextLimit !== null : nextLimit !== prevLimit) {
      fail('Solo el dueño puede asignar o modificar el límite de crédito de un cliente.', 403);
    }
  }
  if (method === 'DELETE') {
    await refuseUsedRecord(client, table, recordId);
    if (table === 'formulas_precios') {
      await client.query('UPDATE suplidores SET formula_id=NULL WHERE formula_id=$1 AND NOT activo', [recordId]);
    }
    const extra = table === 'suplidores' ? ',formula_id=NULL' : '';
    const updated = (await client.query(`UPDATE ${table} SET activo=false${extra},version=version+1,actualizado_en=now() WHERE id=$1 RETURNING version`, [recordId])).rows[0];
    return { id: recordId, version: Number(updated.version) };
  }
  let columns, values;
  if (isFormula) {
    columns = ['nombre', 'factor_costo', 'recargo1', 'recargo2', 'recargo3'];
    values = [text(body.nombre, 'el nombre'), ...formulaValues(body.factorCosto, body.recargo1, body.recargo2, body.recargo3)];
  } else {
    // Omitir un campo conserva su valor exacto; en altas, PostgreSQL aplica el default.
    const changes = Object.entries(fields).filter(([key]) => key === 'nombre' || Object.hasOwn(body, key));
    columns = changes.map(([, [column]]) => column);
    values = changes.map(([field, [, validate]]) => {
      // El alta anterior aceptaba null para RNC/teléfono y guardaba texto vacío.
      const legacyEmpty = method === 'POST' && (field === 'rnc' || field === 'tel') && body[field] === null;
      return validate(legacyEmpty ? '' : body[field]);
    });
  }
  const parameters = columns.map((_, i) => '$' + (i + 1));
  const result = recordId === null
    ? await client.query(`INSERT INTO ${table}(${columns.join(',')}) VALUES(${parameters.join(',')}) RETURNING id`, values)
    : await client.query(`UPDATE ${table} SET ${columns.map((col, i) => col + '=' + parameters[i]).join(',')},version=version+1,actualizado_en=now()
        WHERE id=$${values.length + 1} RETURNING id`, [...values, recordId]);
  return {
    id: Number(result.rows[0].id),
    ...(creditPolicyChanged ? { permiteCredito: nextAllowCredit } : {}),
  };
}

export async function restoreContactOperation(client, resource, recordId, body, occurredAt = null) {
  const table = resource === 'formulas' ? 'formulas_precios' : resource === 'clientes' ? 'clientes' : 'suplidores';
  allowedKeys(body, [], true);
  const version = id(body.version, 'la versión');
  const previous = (await client.query(`SELECT id, activo, version FROM ${table} WHERE id=$1 FOR UPDATE`, [recordId])).rows[0];
  if (!previous) fail('No se encontró el registro en la papelera.', 404);
  if (previous.activo) fail('Este registro ya está activo.', 409);
  if (Number(previous.version) !== version) fail('El registro cambió. Actualiza la papelera antes de restaurar.', 409);
  const updated = (await client.query(
    `UPDATE ${table} SET activo=true, version=version+1, actualizado_en=COALESCE($2::timestamptz, now()) WHERE id=$1 RETURNING version`,
    [recordId, occurredAt ?? null],
  )).rows[0];
  return { id: recordId, version: Number(updated.version) };
}
