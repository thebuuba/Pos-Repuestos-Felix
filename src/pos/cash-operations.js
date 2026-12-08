import { cents, decimalUnits, money, signedCents, wholePesos, roundPesoCents, id, text, fail } from './operation-fields.js';

export const CASH_DENOMINATIONS = [2000, 1000, 500, 200, 100, 50, 25, 10, 5, 1];
export const OPTIONAL_OPENING_DENOMINATIONS = [200, 1000, 2000];
const ALLOWED_DENOM_KEYS = new Set(CASH_DENOMINATIONS.map(String));
const ALLOWED_OPTIONAL_OPENING = new Set(OPTIONAL_OPENING_DENOMINATIONS);

export function normalizeOptionalOpeningBills(raw) {
  if (!Array.isArray(raw)) fail('Revisa los billetes opcionales de apertura.');
  const selected = new Set();
  for (const item of raw) {
    const value = Number(item);
    if (!Number.isSafeInteger(value) || !ALLOWED_OPTIONAL_OPENING.has(value)) {
      fail('Billete opcional de apertura no admitido.');
    }
    selected.add(value);
  }
  return OPTIONAL_OPENING_DENOMINATIONS.filter(d => selected.has(d));
}

export function formatOptionalOpeningBillsDetalle(bills) {
  const clean = normalizeOptionalOpeningBills(bills);
  return clean.length ? `Billetes apertura: ${clean.join(', ')}` : 'Billetes apertura: ninguno';
}

export function parseOptionalOpeningBillsFromDetalle(detalle) {
  if (typeof detalle !== 'string' || !detalle) return null;
  const marker = /Billetes apertura:\s*([^\n·]+)/i.exec(detalle);
  if (!marker) return null;
  const raw = marker[1].trim();
  if (/^ninguno$/i.test(raw)) return [];
  const selected = new Set();
  for (const part of raw.split(',')) {
    const value = Number.parseInt(part.trim(), 10);
    if (Number.isSafeInteger(value) && ALLOWED_OPTIONAL_OPENING.has(value)) selected.add(value);
  }
  return OPTIONAL_OPENING_DENOMINATIONS.filter(d => selected.has(d));
}

export function normalizeCashBreakdown(raw, expectedTotalCents = null) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    fail('Revisa el desglose de billetes y monedas.');
  }
  const clean = {};
  let sumPesos = 0n;
  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWED_DENOM_KEYS.has(key)) fail('Denominación de billete o moneda no admitida.');
    if (value === '' || value === null || value === undefined) continue;
    const str = String(value).trim();
    if (!/^\d{1,6}$/.test(str)) fail('La cantidad de billetes y monedas debe ser un número entero.');
    const qty = Number.parseInt(str, 10);
    if (!Number.isSafeInteger(qty) || qty < 0 || qty > 999999) fail('Cantidad inválida en el desglose de efectivo.');
    if (qty > 0) {
      clean[key] = qty;
      sumPesos += BigInt(key) * BigInt(qty);
    }
  }
  if (expectedTotalCents !== null && sumPesos * 100n !== expectedTotalCents) {
    fail('El desglose de billetes y monedas no coincide con el total indicado.');
  }
  return clean;
}

export function formatCashBreakdown(breakdown) {
  if (!breakdown || typeof breakdown !== 'object') return '';
  const parts = [];
  for (const denom of CASH_DENOMINATIONS) {
    const qty = Number(breakdown[String(denom)] ?? breakdown[denom] ?? 0);
    if (Number.isSafeInteger(qty) && qty > 0) parts.push(`${denom}×${qty}`);
  }
  return parts.length ? parts.join(', ') : 'sin billetes ni monedas (RD$ 0)';
}

export function parseCashBreakdownFromDetalle(detalle) {
  if (typeof detalle !== 'string' || !detalle) return null;
  const marker = /Desglose:\s*([^\n·]+)/i.exec(detalle);
  if (!marker) return null;
  const raw = marker[1].trim();
  if (/^sin billetes ni monedas/i.test(raw)) return {};
  const result = {};
  for (const part of raw.split(',')) {
    const m = /^\s*(\d+)\s*[×xX*]\s*(\d+)\s*$/.exec(part);
    if (!m || !ALLOWED_DENOM_KEYS.has(m[1])) continue;
    const qty = Number.parseInt(m[2], 10);
    if (Number.isSafeInteger(qty) && qty > 0) result[m[1]] = qty;
  }
  return Object.keys(result).length > 0 ? result : null;
}

export function breakdownToRows(breakdown) {
  if (!breakdown || typeof breakdown !== 'object') return null;
  return CASH_DENOMINATIONS
    .map(denom => {
      const qty = Number(breakdown[String(denom)] ?? breakdown[denom] ?? 0);
      if (!Number.isSafeInteger(qty) || qty <= 0) return null;
      return {
        denom,
        kind: denom >= 50 ? 'billete' : 'moneda',
        qty,
        subtotal: denom * qty,
      };
    })
    .filter(Boolean);
}

const emptySummary = () => ({ opening: 0, cashSales: 0, cardSales: 0, transferSales: 0, chequeSales: 0, creditSales: 0,
  entradas: 0, salidas: 0, cobros: 0, pagos: 0, expected: 0, roundingAdjustment: 0, invoices: 0 });
const iso = date => date instanceof Date ? date.toISOString() : date;
const closure = row => ({ id: Number(row.id), openedAt: iso(row.abierto_en), closedAt: iso(row.cerrado_en),
  cashier: row.cajero, opening: Number(row.fondo), expected: Number(row.esperado), counted: Number(row.contado), sales: Number(row.ventas) });

function abonoCashCents(row) {
  const base = cents(row.monto);
  if (row.ajuste_centavos === undefined || row.ajuste_centavos === null || row.ajuste_centavos === '' || row.ajuste_centavos === 0 || row.ajuste_centavos === '0' || row.ajuste_centavos === '0.00') {
    return base;
  }
  return base + signedCents(row.ajuste_centavos, 'el ajuste de centavos');
}

function totals(turn, sales, movements, payments = [], closedAt = null) {
  const closedMs = closedAt ? new Date(closedAt).getTime() : null;
  const activeSales = sales.filter(row => row.estado !== 'anulada' ||
    (closedMs !== null && row.anulada_en && new Date(row.anulada_en).getTime() > closedMs));
  const sum = predicate => activeSales.filter(predicate).reduce((total, row) => total + cents(row.total), 0n);
  const moved = type => movements.filter(row => row.tipo === type).reduce((total, row) => total + cents(row.monto), 0n);
  const paid = type => payments.filter(row => row.tipo === type && row.metodo_pago === 'efectivo').reduce((total, row) => total + abonoCashCents(row), 0n);
  const cash = sum(row => row.metodo_pago === 'efectivo');
  const incoming = moved('entrada'), outgoing = moved('salida');
  const cobros = paid('cobro'), pagos = paid('pago');
  const rawExpected = cents(turn.fondo) + cash + incoming + cobros - outgoing - pagos;
  const expected = roundPesoCents(rawExpected);
  const roundingAdjustment = expected - rawExpected;
  return { rawExpected, expected, roundingAdjustment, sales: sum(() => true), summary: {
    ...emptySummary(), opening: Number(turn.fondo), cashSales: Number(money(cash)),
    cardSales: Number(money(sum(row => row.metodo_pago === 'tarjeta'))),
    transferSales: Number(money(sum(row => row.metodo_pago === 'transferencia'))),
    chequeSales: Number(money(sum(row => row.metodo_pago === 'cheque'))),
    creditSales: Number(money(sum(row => row.metodo_pago === 'credito'))),
    entradas: Number(money(incoming)), salidas: Number(money(outgoing)),
    cobros: Number(money(cobros)), pagos: Number(money(pagos)),
    expected: expected >= 0n ? Number(money(expected)) : Number(decimalUnits(expected, 2)),
    roundingAdjustment: Number(decimalUnits(roundingAdjustment, 2)),
    invoices: activeSales.length,
  } };
}
export function cashTurnTotals(turn, sales, movements, payments = [], closedAt = null) {
  return totals(turn, sales, movements, payments, closedAt);
}
export function cashPresentation(data) {
  const turn = data.turnos_caja.find(row => row.cerrado_en === null);
  const movements = turn ? data.movimientos_caja.filter(row => row.caja_id === turn.id) : [];
  const payments = turn ? (data.abonos_cuentas || []).filter(row => row.caja_id === turn.id) : [];
  return {
    session: turn ? { id: Number(turn.id), version: Number(turn.version), open: true, openedAt: iso(turn.abierto_en),
      cashier: turn.cajero, openingAmount: Number(turn.fondo) } : { id: null, version: null, open: false, openedAt: '', cashier: '' },
    summary: turn ? totals(turn, data.ventas.filter(row => row.caja_id === turn.id), movements, payments).summary : emptySummary(),
    movements: movements.map(row => ({ id: Number(row.id), sessionId: Number(row.caja_id), type: row.tipo,
      amount: Number(row.monto), description: row.concepto, date: iso(row.creado_en) })).reverse(),
    closures: data.turnos_caja
      .filter(row => row.cerrado_en !== null)
      .map(closure)
      .sort((a, b) => (b.closedAt || '').localeCompare(a.closedAt || '') || (b.openedAt || '').localeCompare(a.openedAt || '') || b.id - a.id),
  };
}
async function hasAbonoAdjustColumn(client) {
  const res = await client.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='abonos_cuentas' AND column_name='ajuste_centavos' LIMIT 1",
  );
  return res.rowCount > 0;
}
export async function turnTotals(client, turn, { atClose = false } = {}) {
  const closedAt = atClose ? turn.cerrado_en : null;
  const withAdj = await hasAbonoAdjustColumn(client);
  const sales = closedAt
    ? (await client.query(
        "SELECT total,metodo_pago,estado,anulada_en FROM ventas WHERE caja_id=$1 AND (estado='activa' OR (estado='anulada' AND anulada_en>$2::timestamptz))",
        [turn.id, closedAt],
      )).rows
    : (await client.query("SELECT total,metodo_pago,estado FROM ventas WHERE caja_id=$1 AND estado='activa'", [turn.id])).rows;
  const movements = (await client.query('SELECT tipo,monto FROM movimientos_caja WHERE caja_id=$1', [turn.id])).rows;
  const payments = (await client.query(
    withAdj
      ? 'SELECT tipo,metodo_pago,monto,ajuste_centavos FROM abonos_cuentas WHERE caja_id=$1'
      : 'SELECT tipo,metodo_pago,monto FROM abonos_cuentas WHERE caja_id=$1',
    [turn.id],
  )).rows;
  return totals(turn, sales, movements, payments, closedAt);
}
// Shared order for sales, movements and closing prevents a sale from entering a closed turn.
export async function lockCash(client, cajaId, version, occurredAt = null) {
  await client.query('SELECT pg_advisory_xact_lock(74198233)');
  const turn = (await client.query('SELECT * FROM turnos_caja WHERE cerrado_en IS NULL FOR UPDATE')).rows[0];
  if (!turn || Number(turn.id) !== id(cajaId, 'el turno de caja')) fail('La caja está cerrada o cambió de turno. Actualiza los datos y abre la caja para vender.', 409);
  if (version !== undefined && Number(turn.version) !== id(version, 'la versión de caja')) fail('La caja cambió. Revisa los movimientos y el efectivo esperado antes de continuar.', 409);
  if (occurredAt && new Date(occurredAt).getTime() < new Date(turn.abierto_en).getTime()) {
    fail('La fecha del equipo es anterior a la apertura de caja. Revisa la hora del equipo.', 409);
  }
  return turn;
}
export async function cashOperation(client, path, body, actor, occurredAt = null) {
  const user = text(actor.id, 'el usuario de caja');
  if (path === '/api/caja/abrir') {
    const openingCents = wholePesos(body.monto, 'el fondo inicial');
    normalizeCashBreakdown(body.desglose, openingCents);
    const amount = money(openingCents);
    await client.query('SELECT pg_advisory_xact_lock(74198233)');
    if ((await client.query('SELECT 1 FROM turnos_caja WHERE cerrado_en IS NULL')).rowCount) fail('Ya hay un turno de caja abierto. Actualiza los datos.', 409);
    if (occurredAt) {
      const last = (await client.query('SELECT cerrado_en FROM turnos_caja ORDER BY abierto_en DESC, id DESC LIMIT 1')).rows[0];
      if (last?.cerrado_en && new Date(occurredAt).getTime() < new Date(last.cerrado_en).getTime()) {
        fail('La fecha del equipo es anterior al último cierre de caja. Revisa la hora del equipo.', 409);
      }
    }
    const row = (await client.query('INSERT INTO turnos_caja(usuario,cajero,fondo,abierto_en) VALUES($1,$2,$3,COALESCE($4::timestamptz,clock_timestamp())) RETURNING id',
      [user, text(actor.name, 'el cajero'), amount, occurredAt])).rows[0];
    return { id: Number(row.id) };
  }
  const turn = await lockCash(client, body.cajaId, id(body.version, 'la versión de caja'), occurredAt);
  const summary = await turnTotals(client, turn);
  if (path === '/api/caja/movimiento') {
    if (!['entrada', 'salida'].includes(body.tipo)) fail('Selecciona entrada o salida.');
    const amount = wholePesos(body.monto, 'el monto');
    if (!amount) fail('El movimiento debe ser mayor que cero.');
    if (body.tipo === 'salida' && amount > summary.rawExpected) fail('La salida supera el efectivo esperado en caja.', 409);
    // Validate resulting balance before committing, including the numeric upper bound.
    money(summary.rawExpected + (body.tipo === 'entrada' ? amount : -amount));
    const row = (await client.query('INSERT INTO movimientos_caja(caja_id,tipo,monto,concepto,usuario,creado_en) VALUES($1,$2,$3,$4,$5,COALESCE($6::timestamptz,clock_timestamp())) RETURNING id',
      [turn.id, body.tipo, money(amount), text(body.concepto, 'el concepto'), user, occurredAt])).rows[0];
    await client.query('UPDATE turnos_caja SET version=version+1 WHERE id=$1', [turn.id]);
    return { id: Number(row.id) };
  }
  const counted = wholePesos(body.conteo, 'el conteo');
  normalizeCashBreakdown(body.desglose, counted);
  const row = (await client.query(`UPDATE turnos_caja SET cerrado_en=COALESCE($6::timestamptz,clock_timestamp()),cerrado_por=$2,esperado=$3,contado=$4,ventas=$5,version=version+1
    WHERE id=$1 RETURNING *`, [turn.id, user, money(summary.expected), money(counted), money(summary.sales), occurredAt])).rows[0];
  return closure(row);
}

export async function validateCashRestore(client) {
  const turns = (await client.query('SELECT * FROM turnos_caja')).rows;
  if (turns.length) {
    const withAdj = await hasAbonoAdjustColumn(client);
    // 3 consultas fijas agrupadas por caja_id en lugar de 3*N consultas por turno.
    const [allSales, allMovements, allPayments] = await Promise.all([
      client.query('SELECT caja_id,total,metodo_pago,estado,anulada_en FROM ventas WHERE caja_id IS NOT NULL'),
      client.query('SELECT caja_id,tipo,monto FROM movimientos_caja'),
      client.query(withAdj
        ? 'SELECT caja_id,tipo,metodo_pago,monto,ajuste_centavos FROM abonos_cuentas WHERE caja_id IS NOT NULL'
        : 'SELECT caja_id,tipo,metodo_pago,monto FROM abonos_cuentas WHERE caja_id IS NOT NULL'),
    ]);
    const groupByTurn = list => {
      const map = new Map();
      for (const row of list) {
        const key = String(row.caja_id);
        let bucket = map.get(key);
        if (!bucket) { bucket = []; map.set(key, bucket); }
        bucket.push(row);
      }
      return map;
    };
    const salesByTurn = groupByTurn(allSales.rows);
    const movementsByTurn = groupByTurn(allMovements.rows);
    const paymentsByTurn = groupByTurn(allPayments.rows);
    for (const turn of turns) {
      const key = String(turn.id);
      const closedAt = turn.cerrado_en || null;
      const summary = totals(
        turn,
        salesByTurn.get(key) || [],
        movementsByTurn.get(key) || [],
        paymentsByTurn.get(key) || [],
        closedAt,
      );
      if (turn.cerrado_en) {
        const savedExpected = cents(turn.esperado);
        const validExpected = savedExpected === summary.rawExpected || savedExpected === summary.expected;
        if (!validExpected || cents(turn.ventas) !== summary.sales) {
          fail('El respaldo contiene un cierre de caja que no coincide con sus ventas y movimientos.');
        }
      }
    }
  }
  const invalid = await client.query(`SELECT 1 FROM ventas v JOIN turnos_caja c ON c.id=v.caja_id
    WHERE v.creado_en<c.abierto_en OR (c.cerrado_en IS NOT NULL AND v.creado_en>c.cerrado_en)
    UNION ALL SELECT 1 FROM movimientos_caja m JOIN turnos_caja c ON c.id=m.caja_id
    WHERE m.creado_en<c.abierto_en OR (c.cerrado_en IS NOT NULL AND m.creado_en>c.cerrado_en)
    UNION ALL SELECT 1 FROM abonos_cuentas a JOIN turnos_caja c ON c.id=a.caja_id
    WHERE a.creado_en<c.abierto_en OR (c.cerrado_en IS NOT NULL AND a.creado_en>c.cerrado_en) LIMIT 1`);
  if (invalid.rowCount) fail('El respaldo contiene operaciones fuera de su turno de caja.');
  const overlapping = await client.query(`SELECT 1 FROM (
    SELECT abierto_en,lag(COALESCE(cerrado_en,'infinity'::timestamptz)) OVER(ORDER BY abierto_en,id) AS cierre_anterior
    FROM turnos_caja
  ) turnos WHERE abierto_en<cierre_anterior LIMIT 1`);
  if (overlapping.rowCount) fail('El respaldo contiene turnos de caja superpuestos.');
  const negative = await client.query(`WITH eventos AS (
    SELECT caja_id,creado_en AS instante,total AS cambio,0 AS origen,id FROM ventas WHERE metodo_pago='efectivo'
    UNION ALL SELECT caja_id,anulada_en AS instante,-total AS cambio,3 AS origen,id FROM ventas WHERE metodo_pago='efectivo' AND estado='anulada'
    UNION ALL SELECT caja_id,creado_en AS instante,CASE WHEN tipo='entrada' THEN monto ELSE -monto END,1,id FROM movimientos_caja
    UNION ALL SELECT caja_id,creado_en AS instante,CASE WHEN tipo='cobro' THEN monto ELSE -monto END,2,id FROM abonos_cuentas WHERE metodo_pago='efectivo'
  ), saldos AS (
    SELECT c.fondo+sum(e.cambio) OVER(PARTITION BY e.caja_id ORDER BY e.instante,(e.cambio<0),e.origen,e.id
      ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS saldo
    FROM eventos e JOIN turnos_caja c ON c.id=e.caja_id
  ) SELECT 1 FROM saldos WHERE saldo<0 LIMIT 1`);
  if (negative.rowCount) fail('El respaldo contiene un saldo de caja negativo entre operaciones.');
}
