// Utilidades centralizadas de fecha y hora en la zona del negocio (America/Santo_Domingo).
export const BUSINESS_TIMEZONE = "America/Santo_Domingo";

const isoDayFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: BUSINESS_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const shortDateTimeFormatter = new Intl.DateTimeFormat("es-DO", {
  timeZone: BUSINESS_TIMEZONE,
  dateStyle: "short",
  timeStyle: "short",
});

const shortTimeFormatter = new Intl.DateTimeFormat("es-DO", {
  timeZone: BUSINESS_TIMEZONE,
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

const dayMonthFormatter = new Intl.DateTimeFormat("es-DO", {
  timeZone: BUSINESS_TIMEZONE,
  day: "2-digit",
  month: "2-digit",
});

const dayMonthYearFormatter = new Intl.DateTimeFormat("es-DO", {
  timeZone: BUSINESS_TIMEZONE,
  day: "2-digit",
  month: "2-digit",
  year: "2-digit",
});

const weekdayFormatter = new Intl.DateTimeFormat("es-DO", {
  timeZone: BUSINESS_TIMEZONE,
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
});

export function businessTodayIso(now = new Date()) {
  return isoDayFormatter.format(now);
}

export function businessMonthIso(now = new Date()) {
  return businessTodayIso(now).slice(0, 7);
}

export function formatBusinessDateTime(value, fallback = "No registrada") {
  if (!value) return fallback;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [y, m, d] = value.split("-");
    return `${d}/${m}/${y}`;
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? shortDateTimeFormatter.format(date) : fallback;
}

export function formatBusinessTime(value, fallback = "") {
  if (!value) return fallback;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? shortTimeFormatter.format(date) : fallback;
}

/**
 * Formatea la hora de una alerta/evento en zona America/Santo_Domingo:
 * - Mismo día: "Hoy 11:42 a. m."
 * - Día anterior: "Ayer 4:15 p. m."
 * - Mismo año: "28/11 · 4:15 p. m."
 * - Solo fecha YYYY-MM-DD (sin hora real): "Hoy", "Ayer" o "28/11" (nunca inventa medianoche).
 */
export function formatAlertTime(value, now = new Date()) {
  if (!value) return "";
  const todayIso = businessTodayIso(now);
  const yesterdayDate = new Date(new Date(`${todayIso}T12:00:00Z`).getTime() - 86_400_000);
  const yesterdayIso = yesterdayDate.toISOString().slice(0, 10);

  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    if (value === todayIso) return "Hoy";
    if (value === yesterdayIso) return "Ayer";
    const [y, m, d] = value.split("-");
    return y === todayIso.slice(0, 4) ? `${d}/${m}` : `${d}/${m}/${y.slice(2)}`;
  }

  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const dayIso = businessTodayIso(date);
  const timeText = shortTimeFormatter.format(date);
  if (dayIso === todayIso) return `Hoy ${timeText}`;
  if (dayIso === yesterdayIso) return `Ayer ${timeText}`;
  if (dayIso.slice(0, 4) === todayIso.slice(0, 4)) {
    return `${dayMonthFormatter.format(date)} · ${timeText}`;
  }
  return `${dayMonthYearFormatter.format(date)} · ${timeText}`;
}

export function formatBusinessLongDate(now = new Date()) {
  return weekdayFormatter.format(now);
}
