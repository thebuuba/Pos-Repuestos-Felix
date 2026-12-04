// Caché estrictamente en memoria RAM (esta pestaña) para el desbloqueo temporal del PIN.
// El PIN nunca persiste en localStorage, sessionStorage ni disco; se borra al vencer, recargar o bloquear manualmente.
// Solo la duración predeterminada en minutos se guarda como preferencia visual.

const DURATION_PREF_KEY = "felix-pin-remember-minutes";
export const MIN_PIN_REMEMBER_MINUTES = 1;
export const MAX_PIN_REMEMBER_MINUTES = 480;
export const DEFAULT_PIN_REMEMBER_MINUTES = 5;
export const PIN_DURATION_PRESETS = [2, 5, 15, 30];

let cachedPin = null;
let expiresAt = 0;
const listeners = new Set();

function notify() {
  for (const fn of listeners) fn();
}

export function clampPinRememberMinutes(raw) {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return DEFAULT_PIN_REMEMBER_MINUTES;
  return Math.max(MIN_PIN_REMEMBER_MINUTES, Math.min(MAX_PIN_REMEMBER_MINUTES, n));
}

export function getDefaultPinRememberMinutes() {
  if (typeof window === "undefined" || typeof window.localStorage === "undefined") {
    return DEFAULT_PIN_REMEMBER_MINUTES;
  }
  try {
    const raw = window.localStorage.getItem(DURATION_PREF_KEY);
    if (!raw) return DEFAULT_PIN_REMEMBER_MINUTES;
    return clampPinRememberMinutes(raw);
  } catch {
    return DEFAULT_PIN_REMEMBER_MINUTES;
  }
}

export function setDefaultPinRememberMinutes(minutes) {
  const clamped = clampPinRememberMinutes(minutes);
  if (typeof window !== "undefined" && typeof window.localStorage !== "undefined") {
    try {
      window.localStorage.setItem(DURATION_PREF_KEY, String(clamped));
    } catch {
      /* ignore storage errors */
    }
  }
  notify();
  return clamped;
}

export function getCachedEditPin() {
  if (!cachedPin) return null;
  if (Date.now() >= expiresAt) {
    cachedPin = null;
    expiresAt = 0;
    notify();
    return null;
  }
  return cachedPin;
}

export function getCachedEditPinRemainingMs() {
  if (!cachedPin) return 0;
  const rem = expiresAt - Date.now();
  if (rem <= 0) {
    cachedPin = null;
    expiresAt = 0;
    notify();
    return 0;
  }
  return rem;
}

export function rememberEditPin(pin, minutes = getDefaultPinRememberMinutes()) {
  const clean = typeof pin === "string" ? pin.trim() : "";
  if (!/^\d{4,8}$/.test(clean)) return;
  const mins = clampPinRememberMinutes(minutes);
  cachedPin = clean;
  expiresAt = Date.now() + mins * 60 * 1000;
  notify();
}

export function rememberEditPinFor5Min(pin) {
  rememberEditPin(pin, DEFAULT_PIN_REMEMBER_MINUTES);
}

export function clearCachedEditPin() {
  if (cachedPin === null && expiresAt === 0) return;
  cachedPin = null;
  expiresAt = 0;
  notify();
}

export function subscribePinSession(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
