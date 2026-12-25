// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
var ITBIS_RATE = 0.18;
var CURRENCY = "";
var INVOICE_CURRENCY = "$";
var moneyFormatter = new Intl.NumberFormat("es-DO", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const unitMoneyFormatter = new Intl.NumberFormat("es-DO", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});
var intFormatter = new Intl.NumberFormat("es-DO");
function formatMoney(value, withSymbol = false) {
  const formatted = moneyFormatter.format(value);
  return withSymbol ? `${INVOICE_CURRENCY}${formatted}` : formatted;
}
function formatWholeMoney(value, withSymbol = false) {
  const formatted = intFormatter.format(Math.round(Number(value) || 0));
  return withSymbol ? `${INVOICE_CURRENCY}${formatted}` : formatted;
}
function formatCashMoney(value, withSymbol = false) {
  const num = Number(value) || 0;
  const hasCents = Math.abs(Math.round(num * 100)) % 100 !== 0;
  return hasCents ? formatMoney(num, withSymbol) : formatWholeMoney(num, withSymbol);
}
function formatNumber(value) {
  return intFormatter.format(value);
}
function formatUnitMoney(value, withSymbol = false) {
  const formatted = unitMoneyFormatter.format(value);
  return withSymbol ? `${INVOICE_CURRENCY}${formatted}` : formatted;
}
function formatInvoiceMoney(value) {
  return formatMoney(value, true);
}
function formatInvoiceCashMoney(value) {
  return formatCashMoney(value, true);
}
function formatInvoiceUnitMoney(value) {
  return formatUnitMoney(value, true);
}
function splitMoney(value) {
  const [whole, cents] = moneyFormatter.format(value).split(".");
  return {
    whole,
    cents: cents ?? "00",
  };
}
function round2(value) {
  return Math.round(value * 100) / 100;
}
function parseWholeCashInput(raw) {
  return String(raw ?? "").trim().replace(/[\s,]+/g, "");
}
function formatWholeCashInput(raw) {
  const str = String(raw ?? "");
  const trimmed = str.trim();
  if (!trimmed) return "";
  if (!/^[\d,\s]+$/.test(trimmed)) return str;
  const digits = trimmed.replace(/[\s,]+/g, "");
  if (!digits) return "";
  const normalized = digits.replace(/^0+(?=\d)/, "");
  return normalized.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}
export {
  ITBIS_RATE,
  round2,
  formatMoney,
  formatWholeMoney,
  formatCashMoney,
  formatUnitMoney,
  formatInvoiceMoney,
  formatInvoiceCashMoney,
  formatInvoiceUnitMoney,
  splitMoney,
  CURRENCY,
  INVOICE_CURRENCY,
  formatNumber,
  parseWholeCashInput,
  formatWholeCashInput,
};
