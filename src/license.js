const DEFAULT_PAUSED_MESSAGE = 'Servicio temporalmente pausado. Contacta a soporte para reactivar el acceso.';
const CLOCK_DRIFT_TOLERANCE_MS = 10 * 60 * 1000;
const DAY_MS = 86_400_000;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;

export const DEFAULT_LICENSE_PAUSED_MESSAGE = DEFAULT_PAUSED_MESSAGE;

function decodeBase64(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const clean = value.trim();
  try {
    if (typeof Buffer !== 'undefined') {
      const buf = Buffer.from(clean, 'base64');
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function encodeBase64(bytes) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

export function canonicalLicensePayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const slug = typeof raw.slug === 'string' ? raw.slug.trim().toLowerCase() : '';
  const status = raw.status === 'active' || raw.status === 'suspended' ? raw.status : '';
  const expiresAt = typeof raw.expiresAt === 'string' ? raw.expiresAt.trim() : '';
  const issuedAt = typeof raw.issuedAt === 'string' ? raw.issuedAt.trim() : '';
  const graceDays = Number.isInteger(raw.graceDays) && raw.graceDays >= 0 && raw.graceDays <= 90 ? raw.graceDays : null;
  if (raw.v !== 1 || !SLUG_RE.test(slug) || !status || !expiresAt || !Number.isFinite(Date.parse(expiresAt))) return null;
  if (!issuedAt || !Number.isFinite(Date.parse(issuedAt)) || graceDays === null) return null;
  const supportMessage = typeof raw.supportMessage === 'string' ? raw.supportMessage.trim().slice(0, 300) : '';
  const supportContact = typeof raw.supportContact === 'string' ? raw.supportContact.trim().slice(0, 120) : '';
  return {
    v: 1,
    slug,
    status,
    expiresAt,
    graceDays,
    issuedAt,
    supportMessage,
    supportContact,
  };
}

export function serializeLicensePayload(payload) {
  const canonical = canonicalLicensePayload(payload);
  if (!canonical) throw new Error('Contenido de licencia inválido.');
  return JSON.stringify(canonical);
}

export function normalizeLicenseConfig(raw) {
  if (!raw || typeof raw !== 'object' || raw.enabled !== true) {
    return { enabled: false };
  }
  const slug = typeof raw.slug === 'string' ? raw.slug.trim().toLowerCase() : '';
  if (!SLUG_RE.test(slug) || slug === 'repuestos-felix') {
    return { enabled: false };
  }
  const endpoint = typeof raw.endpoint === 'string' ? raw.endpoint.trim() : '';
  const publicKey = typeof raw.publicKey === 'string' ? raw.publicKey.trim() : '';
  if (!endpoint || !publicKey) {
    return { enabled: false };
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(endpoint);
  } catch {
    return { enabled: false };
  }
  const allowedProtocol = parsedUrl.protocol === 'https:'
    || (parsedUrl.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(parsedUrl.hostname));
  if (!allowedProtocol) {
    return { enabled: false };
  }
  return {
    enabled: true,
    slug,
    endpoint: parsedUrl.toString(),
    publicKey,
  };
}

export function licenseConfigFromEnv(env = {}) {
  const enabled = env?.LICENSE_ENABLED === 'true' || env?.LICENSE_ENABLED === '1';
  if (!enabled) return { enabled: false };
  return normalizeLicenseConfig({
    enabled: true,
    slug: env.LICENSE_SLUG,
    endpoint: env.LICENSE_ENDPOINT,
    publicKey: env.LICENSE_PUBLIC_KEY,
  });
}

const importedKeyCache = new Map();

async function importPublicKey(spkiBase64) {
  let promise = importedKeyCache.get(spkiBase64);
  if (!promise) {
    const keyBytes = decodeBase64(spkiBase64);
    if (!keyBytes || keyBytes.byteLength < 32) return null;
    promise = globalThis.crypto.subtle
      .importKey('spki', keyBytes, { name: 'Ed25519' }, false, ['verify'])
      .catch(() => null);
    importedKeyCache.set(spkiBase64, promise);
  }
  return promise;
}

export async function signLicensePayload(payload, pkcs8Base64) {
  const canonical = canonicalLicensePayload(payload);
  if (!canonical) throw new Error('Los datos de la licencia no son válidos.');
  const keyBytes = decodeBase64(pkcs8Base64);
  if (!keyBytes) throw new Error('La llave privada de licencia no es válida.');
  const privateKey = await globalThis.crypto.subtle.importKey('pkcs8', keyBytes, { name: 'Ed25519' }, false, ['sign']);
  const bytes = new TextEncoder().encode(JSON.stringify(canonical));
  const signatureBuffer = await globalThis.crypto.subtle.sign('Ed25519', privateKey, bytes);
  return {
    payload: canonical,
    signature: encodeBase64(new Uint8Array(signatureBuffer)),
  };
}

export async function verifyLicenseSignature(token, config) {
  const normalized = normalizeLicenseConfig(config);
  if (!normalized.enabled) return { valid: false, reason: 'disabled', payload: null };
  if (!token || typeof token !== 'object' || Array.isArray(token)) {
    return { valid: false, reason: 'missing', payload: null };
  }
  const canonical = canonicalLicensePayload(token.payload);
  if (!canonical || canonical.slug !== normalized.slug) {
    return { valid: false, reason: 'mismatch', payload: null };
  }
  const sigBytes = decodeBase64(token.signature);
  if (!sigBytes || sigBytes.byteLength !== 64) {
    return { valid: false, reason: 'invalid_signature', payload: null };
  }
  const publicKey = await importPublicKey(normalized.publicKey);
  if (!publicKey) {
    return { valid: false, reason: 'invalid_key', payload: null };
  }
  const messageBytes = new TextEncoder().encode(JSON.stringify(canonical));
  let ok = false;
  try {
    ok = await globalThis.crypto.subtle.verify('Ed25519', publicKey, sigBytes, messageBytes);
  } catch {
    ok = false;
  }
  if (!ok) {
    return { valid: false, reason: 'invalid_signature', payload: null };
  }
  return { valid: true, reason: 'ok', payload: canonical };
}

export async function verifyLicenseToken(token, config, { nowMs = Date.now(), mode = 'online', maxSeenMs = 0 } = {}) {
  const normalized = normalizeLicenseConfig(config);
  if (!normalized.enabled) {
    return { allowed: true, enabled: false, reason: 'disabled', message: '', contact: '', payload: null };
  }
  const checked = await verifyLicenseSignature(token, normalized);
  if (!checked.valid) {
    return {
      allowed: false,
      enabled: true,
      validSignature: false,
      reason: checked.reason,
      message: DEFAULT_PAUSED_MESSAGE,
      contact: '',
      payload: null,
    };
  }
  const payload = checked.payload;
  const message = payload.supportMessage || DEFAULT_PAUSED_MESSAGE;
  const contact = payload.supportContact || '';
  if (payload.status === 'suspended') {
    return {
      allowed: false,
      enabled: true,
      validSignature: true,
      reason: 'suspended',
      message,
      contact,
      payload,
    };
  }
  const safeMaxSeen = Number.isFinite(maxSeenMs) && maxSeenMs > 0 ? maxSeenMs : 0;
  const clockTampered = safeMaxSeen > 0 && nowMs < safeMaxSeen - CLOCK_DRIFT_TOLERANCE_MS;
  const effectiveNowMs = clockTampered ? safeMaxSeen : nowMs;
  const expiresAtMs = Date.parse(payload.expiresAt);
  const graceMs = mode === 'offline' ? payload.graceDays * DAY_MS : 0;
  if (effectiveNowMs > expiresAtMs + graceMs) {
    return {
      allowed: false,
      enabled: true,
      validSignature: true,
      reason: clockTampered ? 'clock_rollback' : 'expired',
      message,
      contact,
      payload,
    };
  }
  return {
    allowed: true,
    enabled: true,
    validSignature: true,
    reason: 'active',
    message: '',
    contact: '',
    payload,
  };
}

export function licensePausedBody(check) {
  const message = (check?.message && String(check.message).trim()) || DEFAULT_PAUSED_MESSAGE;
  const contact = (check?.contact && String(check.contact).trim()) || '';
  return {
    error: message,
    code: 'LICENSE_PAUSED',
    license: {
      paused: true,
      message,
      contact,
    },
  };
}

export async function fetchSignedLicenseToken(endpoint, { fetcher = fetch, timeoutMs = 4000 } = {}) {
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : undefined;
  const response = await fetcher(endpoint, {
    method: 'GET',
    headers: { Accept: 'application/json', 'Cache-Control': 'no-store' },
    signal,
  });
  if (!response.ok) {
    const err = new Error(`No se pudo consultar la licencia (${response.status}).`);
    err.status = response.status;
    throw err;
  }
  return response.json();
}

export function createLicenseGuard(rawConfig, {
  fetcher = fetch,
  cacheTtlMs = 15_000,
  pausedCacheTtlMs = 0,
  timeoutMs = 4000,
  now = () => Date.now(),
} = {}) {
  const config = normalizeLicenseConfig(rawConfig);
  if (!config.enabled) {
    return {
      enabled: false,
      config,
      async check() {
        return { allowed: true, enabled: false, reason: 'disabled', message: '', contact: '', token: null };
      },
    };
  }
  let cachedToken = null;
  let cachedAt = 0;
  let lastAllowed = true;
  let inFlight = null;

  async function refresh() {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        const fetched = await fetchSignedLicenseToken(config.endpoint, { fetcher, timeoutMs });
        const sig = await verifyLicenseSignature(fetched, config);
        if (sig.valid) {
          cachedToken = { payload: sig.payload, signature: fetched.signature };
          cachedAt = now();
        }
        return cachedToken;
      } catch {
        return cachedToken;
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  return {
    enabled: true,
    config,
    async check({ force = false } = {}) {
      const currentMs = now();
      const effectiveTtl = lastAllowed ? cacheTtlMs : pausedCacheTtlMs;
      if (force || !cachedToken || currentMs - cachedAt >= effectiveTtl) {
        await refresh();
      }
      if (!cachedToken) {
        lastAllowed = false;
        return {
          allowed: false,
          enabled: true,
          reason: 'unavailable',
          message: DEFAULT_PAUSED_MESSAGE,
          contact: '',
          token: null,
        };
      }
      const verified = await verifyLicenseToken(cachedToken, config, { nowMs: currentMs, mode: 'online' });
      lastAllowed = Boolean(verified.allowed);
      return { ...verified, token: cachedToken };
    },
  };
}
