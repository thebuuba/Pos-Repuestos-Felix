import { costUnits, decimalUnits, quantityUnits } from "../../../src/pos/operation-fields.js";
const zone = "America/Santo_Domingo";
const dayFormat = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
const hourFormat = new Intl.DateTimeFormat("es-DO", { timeZone: zone, hour: "2-digit", hourCycle: "h23" });
const dayLabel = new Intl.DateTimeFormat("es-DO", { timeZone: "UTC", day: "numeric", month: "short" });
const monthLabel = new Intl.DateTimeFormat("es-DO", { timeZone: "UTC", month: "short" });
// API money and quantities have at most two fractional places. Totals can exceed
// the safe integer range even when each individual document fits in a Number.
const cents = value => {
  const text = typeof value === "number" ? value.toFixed(2) : String(value ?? 0);
  const [whole, fraction = ""] = text.split(".");
  return BigInt(whole + fraction.slice(0, 2).padEnd(2, "0"));
};
const netSaleCents = sale => {
  const total = cents(sale?.total ?? 0);
  const ret = cents(sale?.returned ?? 0);
  return total > ret ? total - ret : 0n;
};
const netSaleBreakdown = sale => {
  const origTotal = cents(sale.total);
  const amount = netSaleCents(sale);
  const origBase = sale.netBase !== undefined ? cents(sale.netBase) : cents(sale.subtotal) - cents(sale.discount ?? 0);
  const origItbis = cents(sale.itbis);
  if (amount === origTotal) return { base: origBase, itbis: origItbis, amount, hasReturns: false };
  const base = origTotal > 0n && amount > 0n ? (origBase * amount + origTotal / 2n) / origTotal : 0n;
  return { base, itbis: amount - base, amount, hasReturns: true };
};
const money = amount => decimalUnits(amount, 2);
const lineCostCents = (costUnit, quantity) => {
  const unit = costUnits(costUnit, "el costo");
  const qty = quantityUnits(quantity, "la cantidad");
  return (unit * qty + 5000n) / 10000n;
};
export const averageAmount = (total, count) => {
  if (!count) return "0.00";
  const n = BigInt(count);
  return money((cents(total) + n / 2n) / n);
};
const hoursLabel = h => `${h % 12 || 12}${h < 12 ? "a" : "p"}`;
const methods = { efectivo: "Efectivo", tarjeta: "Tarjeta", transferencia: "Transferencia", cheque: "Cheque", contado: "Contado", credito: "Crédito", desconocido: "Sin registrar" };

export const businessDay = (date = new Date()) =>
  typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : dayFormat.format(new Date(date));
export const shiftDay = (day, offset) => {
  const date = new Date(day);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
};
export const paymentLabel = sale => methods[sale.method ?? sale.condition] ?? methods.desconocido;
export const salesTotal = rows => money(rows.reduce((sum, row) => sum + netSaleCents(row), 0n));
export const sumAmounts = amounts => money(amounts.reduce((sum, amount) => sum + cents(amount), 0n));

export function paymentGroups(rows, byCondition) {
  const hasMethods = rows.some(row => ["efectivo", "tarjeta", "transferencia", "cheque", "credito"].includes(row.method));
  const useCondition = byCondition && !hasMethods;
  const hasCheque = rows.some(row => row.method === "cheque");
  const baseKeys = useCondition
    ? ["contado", "credito"]
    : hasCheque
      ? ["efectivo", "tarjeta", "transferencia", "cheque", "credito"]
      : ["efectivo", "tarjeta", "transferencia", "credito"];
  const groups = new Map(baseKeys.map(key => [key, { key, label: methods[key], cents: 0n, count: 0 }]));
  for (const row of rows) {
    const key = (useCondition ? row.condition : row.method ?? row.condition) ?? "desconocido";
    const group = groups.get(key) ?? { key, label: methods[key] ?? methods.desconocido, cents: 0n, count: 0 };
    group.count++;
    group.cents += netSaleCents(row);
    groups.set(key, group);
  }
  return [...groups.values()].map(group => ({ ...group, total: money(group.cents) }));
}

export function monthlyActivity(sales, today) {
  const totals = new Map();
  for (const sale of sales) {
    const day = businessDay(sale.date);
    if (day > today || sale.status === "anulada") continue;
    const month = day.slice(0, 7);
    totals.set(month, (totals.get(month) ?? 0n) + netSaleCents(sale));
  }
  const year = Number(today.slice(0, 4));
  const currentIndex = Number(today.slice(5, 7)) - 1;
  const monthRow = index => {
    const date = new Date(Date.UTC(year, index));
    const key = date.toISOString().slice(0, 7);
    const month = monthLabel.format(date).replace(".", "");
    return { month: month.charAt(0).toUpperCase() + month.slice(1), total: money(totals.get(key) ?? 0n) };
  };
  return { data: Array.from({ length: 12 }, (_, index) => monthRow(index)), currentIndex,
    lastSix: Array.from({ length: 6 }, (_, index) => monthRow(currentIndex - 5 + index)) };
}

export function peakHoursActivity(sales, today) {
  const baseDays = ["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];
  const hours = ["8a", "9a", "10a", "11a", "12p", "1p", "2p", "3p", "4p", "5p", "6p"];
  const start = shiftDay(today, -29);
  const floorIso = shiftDay(today, -30);
  // 7 rows: 0=Lun .. 5=Sáb, 6=Dom (only included if Sunday has sales)
  const matrix = Array.from({ length: 7 }, () => Array(hours.length).fill(0));
  let count = 0;
  let hasSunday = false;
  for (let i = 0; i < sales.length; i++) {
    const sale = sales[i];
    if (!sale || sale.status === "anulada") continue;
    const ts = sale.createdAt || sale.date;
    if (typeof ts !== "string" || ts.length <= 10) continue;
    if (ts.slice(0, 10) < floorIso) continue;
    const parsed = new Date(ts);
    if (!Number.isFinite(parsed.getTime())) continue;
    const dayIso = businessDay(parsed);
    if (dayIso < start || dayIso > today) continue;
    const utcDay = new Date(dayIso + "T00:00:00Z").getUTCDay(); // 0=Dom..6=Sáb
    const rowIdx = utcDay === 0 ? 6 : utcDay - 1;
    if (rowIdx === 6) hasSunday = true;
    const rawHour = Number(hourFormat.format(parsed)) % 24;
    const colIdx = Math.max(0, Math.min(hours.length - 1, rawHour - 8));
    matrix[rowIdx][colIdx] += 1;
    count += 1;
  }
  const days = hasSunday ? [...baseDays, "Dom"] : baseDays;
  if (count === 0) {
    return {
      days,
      hours,
      values: null,
      subtitle: "Últimos 30 días",
      emptyMessage: "Aún no hay facturas con hora registrada en los últimos 30 días.",
    };
  }
  const values = hasSunday ? matrix : matrix.slice(0, 6);
  return {
    days,
    hours,
    values,
    subtitle: "Últimos 30 días",
  };
}

export function reportData(sales, products, period, end, operational) {
  const start = period === "mes" ? end.slice(0, 8) + "01" : shiftDay(end, period === "7d" ? -6 : period === "30d" ? -29 : 0);
  const inPeriod = [];
  const valid = [];
  const validDays = [];
  for (let i = 0; i < sales.length; i++) {
    const sale = sales[i];
    const day = businessDay(sale.date);
    if (day >= start && day <= end) {
      inPeriod.push(sale);
      if (sale.status !== "anulada") {
        valid.push(sale);
        validDays.push(day);
      }
    }
  }
  const catalog = new Map();
  if (valid.length > 0) {
    for (let i = 0; i < products.length; i++) {
      catalog.set(products[i].id, products[i]);
    }
  }
  const articles = new Map(), categorySales = new Map(), daySales = new Map(), hourSales = new Map();
  const fiscalGroups = new Map((operational ? [] : ["B01", "B02", "B14", "B15"])
    .map(type => [type, { type, count: 0, base: 0n, itbis: 0n }]));
  let net = 0n, tax = 0n, cost = 0n, costedNet = 0n, costedSales = 0;
  const needHours = period === "hoy";
  for (let sIdx = 0; sIdx < valid.length; sIdx++) {
    const sale = valid[sIdx];
    const { base, itbis, amount, hasReturns } = netSaleBreakdown(sale);
    net += base;
    tax += itbis;
    const day = validDays[sIdx];
    daySales.set(day, (daySales.get(day) ?? 0n) + amount);
    if (needHours) {
      const ts = sale.createdAt || sale.date;
      const hour = typeof ts === "string" && ts.length > 10 && Number.isFinite(Date.parse(ts)) ? Number(hourFormat.format(new Date(ts))) % 24 : null;
      hourSales.set(hour, (hourSales.get(hour) ?? 0n) + amount);
    }
    const type = operational && !sale.ncf ? "Sin NCF" : sale.comprobante;
    const group = fiscalGroups.get(type) ?? { type, count: 0, base: 0n, itbis: 0n };
    group.count++;
    group.base += base;
    group.itbis += itbis;
    fiscalGroups.set(type, group);
    const lineNetQtys = sale.lines.map(line => {
      const sold = cents(line.quantity);
      const ret = cents(line.returned ?? 0);
      return sold > ret ? sold - ret : 0n;
    });
    const rawLineBases = sale.lines.map((line, idx) => {
      const origLineBase = cents(line.base ?? line.subtotal);
      if (!hasReturns) return origLineBase;
      const sold = cents(line.quantity);
      const kept = lineNetQtys[idx];
      if (sold <= 0n || kept <= 0n) return 0n;
      return kept === sold ? origLineBase : (origLineBase * kept + sold / 2n) / sold;
    });
    const rawLinesTotal = rawLineBases.reduce((sum, val) => sum + val, 0n);
    const needsAllocation = (cents(sale.discount ?? 0) > 0n || hasReturns) && rawLinesTotal > 0n && rawLinesTotal !== base;
    let allocated = 0n;
    let saleCost = 0n;
    let saleHasAllCosts = sale.lines.length > 0;
    for (let idx = 0; idx < sale.lines.length; idx++) {
      const line = sale.lines[idx];
      const netQty = lineNetQtys[idx];
      if (hasReturns && netQty <= 0n) continue;
      const product = catalog.get(line.productId);
      const row = articles.get(line.productId) ?? { id: line.productId, name: line.name, code: line.code, qty: 0n, revenue: 0n, cost: 0n, costCount: 0, lineCount: 0 };
      row.qty += netQty;
      row.lineCount += 1;
      const isLastActive = !sale.lines.slice(idx + 1).some((_, offset) => !hasReturns || lineNetQtys[idx + 1 + offset] > 0n);
      const revenue = rawLinesTotal === 0n
        ? 0n
        : needsAllocation
          ? (isLastActive ? base - allocated : (base * rawLineBases[idx] + rawLinesTotal / 2n) / rawLinesTotal)
          : rawLineBases[idx];
      allocated += revenue;
      row.revenue += revenue;
      if (!operational) {
        const lineCost = cents(((product?.cost ?? 0) * Number(money(netQty))).toFixed(2));
        row.cost += lineCost;
        row.costCount += 1;
        cost += lineCost;
      } else if (line.costUnit !== null && line.costUnit !== undefined && line.costUnit !== "") {
        const lineCost = lineCostCents(line.costUnit, money(netQty));
        row.cost += lineCost;
        row.costCount += 1;
        saleCost += lineCost;
      } else {
        saleHasAllCosts = false;
      }
      articles.set(line.productId, row);
      const category = product?.category || "Sin categoría";
      categorySales.set(category, (categorySales.get(category) ?? 0n) + revenue);
    }
    if (operational && saleHasAllCosts) {
      cost += saleCost;
      costedNet += base;
      costedSales += 1;
    }
  }
  const series = [];
  if (period === "hoy" && hourSales.size && !hourSales.has(null)) {
    const first = Math.min(8, ...hourSales.keys()), last = Math.max(18, ...hourSales.keys());
    for (let h = first; h <= last; h++) series.push({ label: hoursLabel(h), total: money(hourSales.get(h) ?? 0n) });
  } else {
    for (let day = start; day <= end; day = shiftDay(day, 1)) {
      series.push({ label: dayLabel.format(new Date(day)), total: money(daySales.get(day) ?? 0n) });
    }
  }
  const top = [...articles.values()].sort((a, b) => Number(b.revenue - a.revenue)).slice(0, 7)
    .map(row => ({
      ...row,
      qty: Number(money(row.qty)).toLocaleString("es-DO"),
      revenue: money(row.revenue),
      profit: !operational
        ? money(row.revenue - row.cost)
        : row.lineCount > 0 && row.costCount === row.lineCount
          ? money(row.revenue - row.cost)
          : null,
    }));
  const categories = [...categorySales].sort((a, b) => Number(b[1] - a[1])).map(([category, amount]) => [category, money(amount)]);
  const fiscal = [...fiscalGroups.values()].map(group => ({ ...group, base: money(group.base), itbis: money(group.itbis) }));
  const profit = !operational
    ? money(net - cost)
    : valid.length === 0
      ? money(0n)
      : costedSales > 0
        ? money(costedNet - cost)
        : null;
  const profitBase = !operational ? net : costedNet;
  const profitMargin = profit !== null && profitBase > 0n
    ? (Number(profit) / Number(money(profitBase))) * 100
    : 0;
  return { inPeriod, valid, series, categories, top, fiscal, methods: paymentGroups(valid, operational),
    total: salesTotal(valid), net: money(net), itbis: money(tax), profit, profitMargin,
    profitCoverage: operational ? { costed: costedSales, total: valid.length } : null,
    voided: inPeriod.length - valid.length };
}

// Preserve literal text fields when the report is opened in a spreadsheet.
export function salesCsv(sales) {
  const cell = value => {
    let text = String(value ?? "");
    if (/^\s*[=+@-]|^[\t\r\n]/.test(text)) text = "'" + text;
    return '"' + text.replaceAll('"', '""') + '"';
  };
  const header = ["Registro", "Fecha", "Cliente", "Tipo", "NCF", "Pago", "Base (RD$)", "ITBIS (RD$)", "Total (RD$)", "Estado"];
  const rows = sales.map(s => {
    const { base, itbis, amount } = netSaleBreakdown(s);
    return [s.number, businessDay(s.date), s.customerName, s.comprobante, s.ncf, paymentLabel(s),
      money(base), money(itbis), money(amount), s.status ?? "Registrada"];
  });
  return "\uFEFF" + [header, ...rows].map(row => row.map(cell).join(",")).join("\r\n");
}

export function downloadSales(sales, filename) {
  const url = URL.createObjectURL(new Blob([salesCsv(sales)], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename + ".csv";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
