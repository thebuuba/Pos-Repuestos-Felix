const STORAGE_KEY = "felix-thermal-ticket-v1";

export const DEFAULT_THERMAL_TICKET = Object.freeze({
  width80Mm: 68,
  width58Mm: 46,
  padLeftMm: 1.5,
  padRightMm: 2,
  fontSizePx: 11,
});

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(max, Math.max(min, n)) * 10) / 10;
}

export function normalizeThermalTicketSettings(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    width80Mm: clampNumber(src.width80Mm, 56, 78, DEFAULT_THERMAL_TICKET.width80Mm),
    width58Mm: clampNumber(src.width58Mm, 38, 54, DEFAULT_THERMAL_TICKET.width58Mm),
    padLeftMm: clampNumber(src.padLeftMm, 0, 8, DEFAULT_THERMAL_TICKET.padLeftMm),
    padRightMm: clampNumber(src.padRightMm, 0, 8, DEFAULT_THERMAL_TICKET.padRightMm),
    fontSizePx: Math.round(clampNumber(src.fontSizePx, 9, 14, DEFAULT_THERMAL_TICKET.fontSizePx)),
  };
}

export function loadThermalTicketSettings() {
  if (typeof window === "undefined") return { ...DEFAULT_THERMAL_TICKET };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_THERMAL_TICKET };
    return normalizeThermalTicketSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_THERMAL_TICKET };
  }
}

export function applyThermalTicketVars(settings = loadThermalTicketSettings()) {
  if (typeof document === "undefined") return;
  const s = normalizeThermalTicketSettings(settings);
  const root = document.documentElement;
  root.style.setProperty("--ticket-width-80", `${s.width80Mm}mm`);
  root.style.setProperty("--ticket-width-58", `${s.width58Mm}mm`);
  root.style.setProperty("--ticket-pad-left", `${s.padLeftMm}mm`);
  root.style.setProperty("--ticket-pad-right", `${s.padRightMm}mm`);
  root.style.setProperty("--ticket-font-size", `${s.fontSizePx}px`);
  root.style.setProperty("--ticket-font-size-58", `${Math.max(9, s.fontSizePx - 1)}px`);
}

export function saveThermalTicketSettings(next) {
  const normalized = normalizeThermalTicketSettings(next);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      /* Ignore storage errors on restricted browsers. */
    }
  }
  applyThermalTicketVars(normalized);
  return normalized;
}

export function resetThermalTicketSettings() {
  return saveThermalTicketSettings(DEFAULT_THERMAL_TICKET);
}
