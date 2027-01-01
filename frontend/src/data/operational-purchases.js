import { calculateCascadeFormula, calculateCascadeFromCost, normalizeFormula } from '../../../src/domain/pricing.js';
import { costUnits, decimalUnits, money, quantityUnits, signedCents } from '../../../src/pos/operation-fields.js';

export const purchaseDecimal = value => String(value).replace(/^\./, '0.').replace(/^0+(?=\d)/, '');

const MAX_COST_UNITS = 9_999_999_999_999_900n; // 999999999999.9900
const MULTIPLY_RE = /^\s*(\d+(?:\.\d{1,2})?|\.\d{1,2})\s*[*xX]\s*(\d+(?:\.\d{1,2})?|\.\d{1,2})\s*$/;

export function cleanPurchaseDecimal(value) {
  if (value === null || value === undefined || value === '') return '';
  const text = String(value).trim();
  const match = /^(\d+)\.(\d+)$/.exec(text);
  if (!match) return text;
  const trimmed = match[2].replace(/0+$/, '');
  const fraction = trimmed.length <= 2 ? trimmed.padEnd(2, '0') : trimmed;
  return `${match[1]}.${fraction}`;
}

/**
 * Evaluates a money expression for purchases using exact integer math (4 decimals):
 * - Package division "1440/144" or "1/144".
 * - Multiplication "53*2" or "100x2".
 * - Mixed left-to-right steps "53*2/10" or "1440/12*2".
 * - A leading "*" marks ITBIS directo (×1.18) for the amount: "*100".
 */
export function evaluatePurchaseMoneyExpression(raw) {
  const text = raw === null || raw === undefined ? '' : String(raw).trim();
  if (!text) return { isExpression: false, directItbis: false, value: '', exactValue: '' };
  const directItbis = text.startsWith('*');
  const body = directItbis ? text.slice(1).trim() : text;
  if (directItbis && !body) {
    return { isExpression: true, directItbis: true, incomplete: true, error: 'Escribe el precio después de * (ej. *100 para ×1.18).' };
  }
  if (!/[*xX/]/.test(body)) {
    if (!directItbis) {
      return { isExpression: false, directItbis: false, value: text, exactValue: text };
    }
    try {
      const base = purchaseDecimal(body);
      const clean4 = decimalUnits(costUnits(base, 'el importe'), 4);
      return {
        isExpression: true,
        directItbis: true,
        baseExactValue: clean4,
        exactValue: clean4,
        value: cleanPurchaseDecimal(clean4),
        numerator: base,
      };
    } catch (err) {
      return { isExpression: true, directItbis: true, error: err?.message || 'Importe inválido.' };
    }
  }
  const match = /^\s*(\d+(?:\.\d{1,4})?|\.\d{1,4})((?:\s*[*/xX]\s*(?:\d+(?:\.\d{1,4})?|\.\d{1,4}))+)\s*$/.exec(body);
  if (!match) {
    return { isExpression: true, directItbis, incomplete: true, error: 'Escribe expresión válida (ej. 53*2 o 1440/144).' };
  }
  try {
    const left = purchaseDecimal(match[1]);
    let acc = costUnits(left, 'el importe');
    let hasMul = false;
    let hasDiv = false;
    let right = left;
    const pairRe = /([*/xX])\s*(\d+(?:\.\d{1,4})?|\.\d{1,4})/g;
    let pair;
    while ((pair = pairRe.exec(match[2]))) {
      const op = pair[1];
      const rhs = purchaseDecimal(pair[2]);
      const factor4 = costUnits(rhs, 'el factor');
      if (factor4 <= 0n) {
        return { isExpression: true, directItbis, error: 'El factor debe ser mayor que cero.' };
      }
      if (op === '/') {
        hasDiv = true;
        acc = (acc * 10000n + factor4 / 2n) / factor4;
      } else {
        hasMul = true;
        acc = (acc * factor4 + 5000n) / 10000n;
      }
      if (acc > MAX_COST_UNITS) {
        return { isExpression: true, directItbis, error: 'El costo unitario resultante supera el máximo admitido.' };
      }
      right = rhs;
    }
    const exactValue = decimalUnits(acc, 4);
    const result = {
      isExpression: true,
      directItbis,
      operator: hasDiv && !hasMul ? '/' : '*',
      left,
      right,
      exactValue,
      value: cleanPurchaseDecimal(exactValue),
    };
    if (hasDiv && !hasMul) {
      result.numerator = left;
      result.divisor = right;
    }
    return result;
  } catch (err) {
    return { isExpression: true, directItbis, error: err?.message || 'Expresión inválida.' };
  }
}

export const evaluatePurchaseDivision = evaluatePurchaseMoneyExpression;

/**
 * Evaluates an optional package quantity expression like "2*144" or "3x12".
 * A leading "*" marks ITBIS directo (×1.18), e.g. "*10" or "*2*12".
 */
export function evaluatePurchaseQuantity(raw) {
  const text = raw === null || raw === undefined ? '' : String(raw).trim();
  if (!text) return { isExpression: false, directItbis: false, value: '' };
  const directItbis = text.startsWith('*');
  const body = directItbis ? text.slice(1).trim() : text;
  if (directItbis && !body) {
    return { isExpression: true, directItbis: true, incomplete: true, error: 'Escribe la cantidad después de * (ej. *10).' };
  }
  if (!/[*xX]/.test(body)) {
    if (directItbis) {
      try {
        quantityUnits(purchaseDecimal(body), 'la cantidad', 0.01);
      } catch (err) {
        return { isExpression: true, directItbis: true, error: err?.message || 'Cantidad inválida.' };
      }
    }
    return { isExpression: directItbis, directItbis, value: body };
  }
  const match = MULTIPLY_RE.exec(body);
  if (!match) {
    return { isExpression: true, directItbis, incomplete: true, error: 'Escribe paquetes*unidades (ej. 2*144).' };
  }
  try {
    const a = quantityUnits(purchaseDecimal(match[1]), 'la cantidad', 0.01);
    const b = quantityUnits(purchaseDecimal(match[2]), 'las unidades por paquete', 0.01);
    const product = (a * b + 50n) / 100n;
    const formatted = decimalUnits(product, 2);
    quantityUnits(formatted, 'la cantidad', 0.01);
    const cleaned = formatted.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
    return {
      isExpression: true,
      directItbis,
      left: purchaseDecimal(match[1]),
      right: purchaseDecimal(match[2]),
      value: cleaned,
    };
  } catch (err) {
    return { isExpression: true, directItbis, error: err?.message || 'Cantidad inválida.' };
  }
}

export function resolvePurchaseMoneyInput(raw) {
  const parsed = evaluatePurchaseMoneyExpression(raw);
  if (parsed.isExpression) {
    if (parsed.error) throw new Error(parsed.error);
    return parsed.exactValue;
  }
  return purchaseDecimal(parsed.value);
}

export function resolvePurchaseQuantityInput(raw) {
  const parsed = evaluatePurchaseQuantity(raw);
  if (parsed.isExpression) {
    if (parsed.error) throw new Error(parsed.error);
    return parsed.value;
  }
  return purchaseDecimal(parsed.value);
}

/**
 * Groups duplicate product lines within a purchase invoice so users see how many
 * times each item appears and their combined quantity before uploading.
 */
export function analyzePurchaseDuplicates(lines) {
  const byKey = new Map();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const normCode = String(line.code || '').trim().toLowerCase();
    const idKey = line.productId != null ? `id:${line.productId}` : (normCode ? `code:${normCode}` : null);
    if (!idKey) continue;
    let group = byKey.get(idKey);
    if (!group) {
      group = {
        idKey,
        code: line.code,
        name: line.name,
        productId: line.productId ?? null,
        keys: [],
        count: 0,
        totalQuantity: 0,
        costs: new Set(),
      };
      byKey.set(idKey, group);
    }
    group.keys.push(line.key);
    group.count += 1;
    const q = Number(evaluatePurchaseQuantity(line.quantity).value);
    if (Number.isFinite(q) && q > 0) {
      group.totalQuantity = Math.round((group.totalQuantity + q) * 100) / 100;
    }
    const resolvedCost = evaluatePurchaseDivision(line.cost);
    group.costs.add(resolvedCost.error ? String(line.cost) : cleanPurchaseDecimal(resolvedCost.exactValue || resolvedCost.value));
  }
  const groups = [];
  const byLineKey = new Map();
  const byProductKey = new Map();
  for (const group of byKey.values()) {
    const info = {
      idKey: group.idKey,
      code: group.code,
      name: group.name,
      productId: group.productId,
      keys: group.keys,
      count: group.count,
      totalQuantity: group.totalQuantity,
      allSameCost: group.costs.size === 1,
    };
    byProductKey.set(group.idKey, info);
    if (group.count > 1) {
      groups.push(info);
      for (const lineKey of group.keys) byLineKey.set(lineKey, info);
    }
  }
  return { groups, byLineKey, byProductKey };
}

function parseTwoDecimalCents(raw, { allowSigned = false } = {}) {
  const clean = purchaseDecimal(String(raw ?? '').trim().replace(/,/g, '.'));
  const re = allowSigned ? /^-?\d{1,12}(?:\.\d{1,2})?$/ : /^\d{1,12}(?:\.\d{1,2})?$/;
  if (!re.test(clean)) return null;
  return allowSigned
    ? signedCents(clean, 'el ajuste')
    : (() => {
        const [whole, frac = ''] = clean.split('.');
        return BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0'));
      })();
}

export function signedPurchaseMoney(raw) {
  return parseTwoDecimalCents(raw, { allowSigned: true });
}

function solveUnitCostForTargetCents(qty2, targetLineCents, oldCost4) {
  if (!qty2 || qty2 <= 0n || targetLineCents < 0n) return null;
  const approxNewCost4 = (targetLineCents * 10000n + qty2 / 2n) / qty2;
  for (const offset of [0n, -1n, 1n, -2n, 2n]) {
    const candCost4 = approxNewCost4 + offset;
    if (candCost4 < 0n || candCost4 > MAX_COST_UNITS) continue;
    const checkCents = (candCost4 * qty2 + 5000n) / 10000n;
    if (checkCents === targetLineCents && (oldCost4 === undefined || candCost4 >= 0n)) {
      return decimalUnits(candCost4, 4);
    }
  }
  return null;
}

/**
 * Compares the calculated purchase total against the physical paper invoice total
 * and computes both an invoice-level difference (any amount) and a 1-line exact
 * 4-decimal unit cost adjustment when the difference is small.
 */
export function computePaperInvoiceComparison(pricedLines, systemTotalStr, paperTotalRaw) {
  const raw = String(paperTotalRaw ?? '').trim();
  if (!raw || systemTotalStr === null || systemTotalStr === undefined) {
    return { active: false };
  }
  const paperCents = parseTwoDecimalCents(raw, { allowSigned: false });
  if (paperCents === null) {
    return { active: true, invalid: true, error: 'Escribe el total en papel con hasta 2 decimales.' };
  }
  const systemCents = parseTwoDecimalCents(systemTotalStr, { allowSigned: false });
  if (systemCents === null) {
    return { active: false };
  }
  const diffCents = paperCents - systemCents;
  const absDiff = diffCents < 0n ? -diffCents : diffCents;
  if (diffCents === 0n) {
    return { active: true, status: 'exact', paperCents, systemCents, paperMoney: money(paperCents), diffCents: 0n, absDiffMoney: '0.00', signedDiffMoney: '0.00' };
  }
  const withinThreshold = absDiff <= 500n || (systemCents > 0n && absDiff * 100n <= systemCents);
  const absDiffMoney = money(absDiff);
  const signedDiffMoney = (diffCents > 0n ? '+' : '-') + absDiffMoney;

  // Find a valid line whose 4-decimal unit cost can absorb diffCents exactly.
  let adjustment = null;
  if (withinThreshold && pricedLines.length > 0) {
    const candidates = pricedLines
      .filter(l => l.units !== undefined && l.cents !== undefined && !l.error && !l.changed)
      .sort((a, b) => {
        const aOne = a.units === 100n ? 0 : 1;
        const bOne = b.units === 100n ? 0 : 1;
        if (aOne !== bOne) return aOne - bOne;
        if (a.units !== b.units) return a.units < b.units ? -1 : 1;
        return b.cents > a.cents ? 1 : b.cents < a.cents ? -1 : 0;
      });
    for (const line of candidates) {
      let oldCost4;
      try {
        oldCost4 = costUnits(resolvePurchaseMoneyInput(line.cost), 'el costo');
      } catch {
        continue;
      }
      const exactCost = solveUnitCostForTargetCents(line.units, line.cents + diffCents, oldCost4);
      if (exactCost) {
        adjustment = {
          lineKey: line.key,
          lineName: line.name,
          oldCost: cleanPurchaseDecimal(decimalUnits(oldCost4, 4)),
          newCost: cleanPurchaseDecimal(exactCost),
          newCostExact: exactCost,
        };
        break;
      }
    }
  }

  return {
    active: true,
    status: withinThreshold ? 'small-diff' : 'large-diff',
    paperCents,
    paperMoney: money(paperCents),
    systemCents,
    diffCents,
    absDiffMoney,
    signedDiffMoney,
    withinThreshold,
    adjustment,
  };
}

/**
 * Proportionally distributes a target invoice total across all valid lines' unit costs
 * using 4-decimal precision and absorbs any rounding penny on a matching line.
 */
export function prorateCostsAcrossLines(pricedLines, targetCents) {
  if (targetCents < 0n || !Array.isArray(pricedLines) || !pricedLines.length) return null;
  const eligible = pricedLines.filter(
    l => l.units !== undefined && l.units > 0n && l.cents !== undefined && !l.error && !l.changed,
  );
  if (eligible.length !== pricedLines.length) return null;
  const currentTotalCents = eligible.reduce((sum, l) => sum + l.cents, 0n);
  if (currentTotalCents <= 0n) return null;

  const updates = new Map();
  let appliedCents = 0n;
  const rows = [];
  for (const line of eligible) {
    let oldCost4;
    try {
      oldCost4 = costUnits(resolvePurchaseMoneyInput(line.cost), 'el costo');
    } catch {
      return null;
    }
    const scaledTarget = (line.cents * targetCents + currentTotalCents / 2n) / currentTotalCents;
    const solved = solveUnitCostForTargetCents(line.units, scaledTarget, oldCost4);
    const exactCost = solved ?? decimalUnits((scaledTarget * 10000n + line.units / 2n) / line.units, 4);
    const actualCost4 = costUnits(exactCost, 'el costo');
    const actualCents = (actualCost4 * line.units + 5000n) / 10000n;
    appliedCents += actualCents;
    updates.set(line.key, exactCost);
    rows.push({ line, oldCost4, actualCents });
  }

  let remainderCents = targetCents - appliedCents;
  if (remainderCents !== 0n) {
    const candidates = [...rows].sort((a, b) => {
      const aOne = a.line.units === 100n ? 0 : 1;
      const bOne = b.line.units === 100n ? 0 : 1;
      if (aOne !== bOne) return aOne - bOne;
      if (a.line.units !== b.line.units) return a.line.units < b.line.units ? -1 : 1;
      return b.actualCents > a.actualCents ? 1 : b.actualCents < a.actualCents ? -1 : 0;
    });
    for (const item of candidates) {
      const exactCost = solveUnitCostForTargetCents(item.line.units, item.actualCents + remainderCents, item.oldCost4);
      if (exactCost) {
        const nextCents = (costUnits(exactCost, 'el costo') * item.line.units + 5000n) / 10000n;
        appliedCents += nextCents - item.actualCents;
        updates.set(item.line.key, exactCost);
        remainderCents = targetCents - appliedCents;
        break;
      }
    }
  }

  return {
    updates,
    appliedCents,
    residualCents: targetCents - appliedCents,
    count: updates.size,
  };
}

export function purchaseLineAmounts(cost, quantity) {
  const units = quantityUnits(resolvePurchaseQuantityInput(quantity), 'la cantidad', 0.01);
  const unitCost = costUnits(resolvePurchaseMoneyInput(cost), 'el costo');
  const cents = (unitCost * units + 5000n) / 10000n;
  return { units, cents, subtotal: money(cents) };
}

export function purchaseCostFromList(listPrice, formula, options = {}) {
  const parsed = evaluatePurchaseMoneyExpression(listPrice);
  if (parsed.isExpression && parsed.error) throw new Error(parsed.error);
  const decimal = parsed.isExpression ? parsed.exactValue : purchaseDecimal(parsed.value);
  if (!decimal) return '';
  const useDirectItbis = Boolean(options?.directItbis || parsed.directItbis);
  if (useDirectItbis) {
    const base4 = costUnits(decimal, 'el precio de lista');
    const withItbis4 = (base4 * 118n + 50n) / 100n;
    if (withItbis4 > MAX_COST_UNITS) throw new Error('El costo con ITBIS resultante supera el máximo admitido.');
    return cleanPurchaseDecimal(decimalUnits(withItbis4, 4));
  }
  if (!formula) {
    costUnits(decimal, 'el precio de lista');
    return cleanPurchaseDecimal(decimal);
  }
  return calculateCascadeFormula(decimal, formula, 0).cost;
}

export function purchaseListFromCost(cost, formula) {
  if (cost === null || cost === undefined || cost === '') return '';
  const decimal = purchaseDecimal(cost);
  if (!decimal) return '';
  try {
    const unitCost = costUnits(decimal, 'el costo');
    if (unitCost === 0n) return cleanPurchaseDecimal(decimal);
    if (!formula || formula.costFactor === null || formula.costFactor === undefined || formula.costFactor === '') {
      return cleanPurchaseDecimal(decimal);
    }
    const normalized = normalizeFormula({ costFactor: formula.costFactor, margins: { p1: 0, p2: 0, p3: 0 } }).costFactor;
    const factorUnits = BigInt(normalized.replace('.', ''));
    if (factorUnits === 0n) return cleanPurchaseDecimal(decimal);
    const numerator = unitCost * 1_000_000n;
    const denominator = factorUnits * 100n;
    const cents = (numerator + denominator / 2n) / denominator;
    return money(cents);
  } catch {
    return cleanPurchaseDecimal(decimal);
  }
}

export function purchaseSuggestedPrices(cost, formula, rounding = 0) {
  if (!formula || cost === '' || cost === null || cost === undefined) return null;
  const decimal = resolvePurchaseMoneyInput(cost);
  return calculateCascadeFromCost(decimal, formula, rounding).prices;
}

export function purchasePrices(cost, _formula, _rounding, existingPrices) {
  const decimal = resolvePurchaseMoneyInput(cost);
  costUnits(decimal, 'el costo');
  return existingPrices
    ? { p1: cleanPurchaseDecimal(existingPrices.p1), p2: cleanPurchaseDecimal(existingPrices.p2) }
    : {};
}

export function purchaseOperation(input) {
  const hasAdj = input.adjustment !== undefined && input.adjustment !== null && String(input.adjustment).trim() !== '' && Number(input.adjustment) !== 0;
  return {
    databaseId: input.databaseId, method: 'POST', path: '/api/compras',
    payload: {
      suplidorId: input.supplierId, numero: input.supplierInvoice,
      ...(input.date ? { fecha: input.date } : {}),
      ...(input.condition ? { condicion: input.condition === 'credito' ? 'Credito' : 'Contado' } : {}),
      ...(input.condition === 'credito' && input.dueDate ? { vencimiento: input.dueDate } : {}),
      ...(hasAdj ? {
        ajuste: typeof input.adjustment === 'number' ? input.adjustment.toFixed(2) : String(input.adjustment).trim(),
        ...(input.adjustmentNote ? { notaAjuste: String(input.adjustmentNote).trim() } : {}),
      } : {}),
      ...(input.heldPurchaseId != null && input.heldPurchaseVersion != null ? {
        esperaCompraId: input.heldPurchaseId,
        versionEsperaCompra: input.heldPurchaseVersion,
      } : {}),
      items: input.lines.map(line => {
        const p1 = purchaseDecimal(line.prices.p1);
        const p2 = purchaseDecimal(line.prices.p2);
        const p3 = line.prices.p3 !== undefined && line.prices.p3 !== '' ? purchaseDecimal(line.prices.p3) : p2;
        const rawMin = line.minStock !== undefined && line.minStock !== null ? String(line.minStock).trim() : '';
        const rawAdvance = line.appliedStockQty !== undefined && line.appliedStockQty !== null ? String(line.appliedStockQty).trim() : '';
        const hasAdvance = rawAdvance !== '' && Number(rawAdvance) > 0;
        return {
          productoId: line.productId ?? null, versionProducto: line.productVersion ?? null,
          codigo: line.code,
          ...(line.reference !== undefined ? { referencia: line.reference } : {}),
          ...(rawMin !== '' ? { stockMinimo: purchaseDecimal(rawMin) } : {}),
          ...(hasAdvance ? { stockAdelantado: purchaseDecimal(rawAdvance) } : {}),
          nombre: line.name, cantidad: resolvePurchaseQuantityInput(line.quantity), costo: resolvePurchaseMoneyInput(line.cost),
          precio1: p1, precio2: p2, precio3: p3,
        };
      }),
    },
  };
}

export function purchaseTotals(lines) {
  if (lines.some(line => line.cents === undefined)) return { total: null, units: '—' };
  const units = decimalUnits(lines.reduce((sum, line) => sum + line.units, 0n), 2);
  try {
    return { units, total: money(lines.reduce((sum, line) => sum + line.cents, 0n)) };
  } catch (error) {
    return { units, total: null, error: error.message };
  }
}
