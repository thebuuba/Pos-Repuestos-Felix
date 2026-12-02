// Caché estrictamente en memoria RAM (esta pestaña) para el desbloqueo opcional de 5 minutos.
// Nunca persiste en localStorage, sessionStorage ni disco; se borra al vencer, recargar o bloquear manualmente.

const UNLOCK_DURATION_MS = 5 * 60 * 1000;
let cachedPin = null;
let expiresAt = 0;
const listeners = new Set();

function notify() {
  for (const fn of listeners) fn();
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

export function rememberEditPinFor5Min(pin) {
  const clean = typeof pin === "string" ? pin.trim() : "";
  if (!/^\d{4,8}$/.test(clean)) return;
  cachedPin = clean;
  expiresAt = Date.now() + UNLOCK_DURATION_MS;
  notify();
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
