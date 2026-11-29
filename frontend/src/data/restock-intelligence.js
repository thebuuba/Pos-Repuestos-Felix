import { documentaryDate } from '../lib/accounts.js';
import { businessTodayIso } from '../lib/dates.js';
import { formatNumber } from '../lib/format.js';

const DAY_MS = 86_400_000;
const WINDOW_DAYS = 30;
const SAFETY_COVERAGE_DAYS = 7;
const TARGET_REORDER_DAYS = 14;
const VELOCITY_MIN_UNITS = 3;
const VELOCITY_WARN_DAYS = 7;
const VELOCITY_CRIT_DAYS = 2;

function isoDateOffset(todayDate, deltaDays) {
  const shifted = new Date(todayDate.getTime() + deltaDays * DAY_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function businessDayOf(value) {
  if (!value) return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? businessTodayIso(parsed) : null;
}

/**
 * Computes per-product sales velocity and intelligent restock recommendations
 * over the last 30 business days. Pure & deterministic (Web, PWA, Windows offline).
 */
export function buildRestockIntelligence({ products = [], sales = [], now = new Date() } = {}) {
  const todayIso = businessTodayIso(now);
  const todayDate = documentaryDate(todayIso);
  const cutoffIso = isoDateOffset(todayDate, -WINDOW_DAYS);

  const sold30ByProduct = new Map();
  const activeDaysByProduct = new Map();

  for (let i = 0; i < sales.length; i++) {
    const sale = sales[i];
    if (!sale || sale.status === 'anulada') continue;
    const saleDay = businessDayOf(sale.date);
    if (!saleDay || saleDay < cutoffIso || saleDay > todayIso) continue;
    const lines = sale.lines ?? [];
    for (let j = 0; j < lines.length; j++) {
      const line = lines[j];
      if (!line || line.productId == null) continue;
      // Historical NetPOS CxC migration lines are financial balances, never real stock velocity.
      if (line.code === 'CXC-NETPOS') continue;
      const qty = Number(line.quantity) || 0;
      if (qty <= 0) continue;
      sold30ByProduct.set(line.productId, (sold30ByProduct.get(line.productId) ?? 0) + qty);
      let days = activeDaysByProduct.get(line.productId);
      if (!days) {
        days = new Set();
        activeDaysByProduct.set(line.productId, days);
      }
      days.add(saleDay);
    }
  }

  const byProductId = new Map();
  const recommendations = [];

  for (let i = 0; i < products.length; i++) {
    const p = products[i];
    if (!p) continue;
    const stock = Number(p.stock) || 0;
    const manualMin = Number(p.minStock) || 0;
    const notify = p.notifyMinStock !== false;
    const sold30 = Math.round((sold30ByProduct.get(p.id) ?? 0) * 100) / 100;
    const activeDays = activeDaysByProduct.get(p.id)?.size ?? 0;
    const dailyRate = sold30 / WINDOW_DAYS;
    const daysLeft = dailyRate > 0 ? stock / dailyRate : Infinity;

    // Intelligent suggested minimum based on 7-day demand coverage when there is real velocity.
    let suggestedMin = null;
    if (sold30 >= VELOCITY_MIN_UNITS || activeDays >= 2) {
      suggestedMin = Math.max(2, Math.ceil(dailyRate * SAFETY_COVERAGE_DAYS));
    } else if (sold30 > 0) {
      suggestedMin = Math.max(1, Math.ceil(sold30 / 4));
    }

    const effectiveMin = suggestedMin !== null ? Math.max(manualMin, suggestedMin) : manualMin;
    const belowManualMin = manualMin > 0 && stock <= manualMin;
    const velocityAlert = sold30 >= VELOCITY_MIN_UNITS && daysLeft <= VELOCITY_WARN_DAYS;
    const intelligentLow = suggestedMin !== null && stock <= suggestedMin && (sold30 >= VELOCITY_MIN_UNITS || activeDays >= 2);
    const outHot = stock <= 0 && sold30 > 0;
    const outCold = stock <= 0 && sold30 === 0 && manualMin > 0;

    let urgency = null; // 'critical' | 'high' | 'medium' | null
    let reason = '';
    let bucket = null; // 'urgent' | 'manual' | 'smart' | 'out'

    if (notify) {
      if (outHot) {
        urgency = 'critical';
        bucket = 'urgent';
        reason = `Agotado · vendió ${formatNumber(sold30)} en 30 d`;
      } else if (velocityAlert && daysLeft <= VELOCITY_CRIT_DAYS) {
        urgency = 'critical';
        bucket = 'urgent';
        const d = Math.max(1, Math.ceil(daysLeft));
        reason = `Se agota en ~${d} ${d === 1 ? 'día' : 'días'} (${formatNumber(Math.round(dailyRate * 10) / 10)}/día)`;
      } else if (velocityAlert) {
        urgency = 'high';
        bucket = 'urgent';
        const d = Math.max(1, Math.ceil(daysLeft));
        reason = `Rotación alta · dura ~${d} días (${formatNumber(sold30)} en 30 d)`;
      } else if (belowManualMin) {
        urgency = stock <= 0 ? 'high' : 'medium';
        bucket = stock <= 0 ? 'out' : 'manual';
        reason = stock <= 0
          ? `Agotado · tu mínimo es ${formatNumber(manualMin)}`
          : `Bajo tu mínimo (${formatNumber(stock)} de ${formatNumber(manualMin)})`;
      } else if (intelligentLow) {
        urgency = 'medium';
        bucket = 'smart';
        reason = `Recomendado por ventas · mín. sugerido ${formatNumber(suggestedMin)} (${formatNumber(sold30)} en 30 d)`;
      } else if (outCold) {
        urgency = 'medium';
        bucket = 'out';
        reason = `Agotado · tu mínimo es ${formatNumber(manualMin)}`;
      }
    }

    const targetStock = Math.max(
      effectiveMin > 0 ? effectiveMin * 2 : 0,
      dailyRate > 0 ? Math.ceil(dailyRate * TARGET_REORDER_DAYS) : 0,
      manualMin > 0 ? manualMin : 0,
    );
    const recommendedOrderQty = Math.max(1, Math.ceil(Math.max(0, targetStock - stock)));

    const insight = {
      product: p,
      stock,
      manualMin,
      suggestedMin,
      effectiveMin,
      sold30,
      activeDays,
      dailyRate,
      daysLeft,
      notify,
      urgency,
      bucket,
      reason,
      recommendedOrderQty,
      shouldReorder: urgency !== null,
      suggestUpdateMin: suggestedMin !== null && suggestedMin !== manualMin && (sold30 >= VELOCITY_MIN_UNITS || activeDays >= 2),
    };
    byProductId.set(p.id, insight);
    if (insight.shouldReorder) recommendations.push(insight);
  }

  const urgencyRank = { critical: 3, high: 2, medium: 1 };
  recommendations.sort((a, b) =>
    (urgencyRank[b.urgency] ?? 0) - (urgencyRank[a.urgency] ?? 0) ||
    a.daysLeft - b.daysLeft ||
    b.sold30 - a.sold30 ||
    a.stock - b.stock ||
    a.product.name.localeCompare(b.product.name, 'es'),
  );

  return {
    byProductId,
    recommendations,
    counts: {
      total: recommendations.length,
      urgent: recommendations.filter(r => r.urgency === 'critical' || r.urgency === 'high').length,
      manual: recommendations.filter(r => r.bucket === 'manual').length,
      smart: recommendations.filter(r => r.bucket === 'smart').length,
      out: recommendations.filter(r => r.stock <= 0).length,
    },
  };
}
