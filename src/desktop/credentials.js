import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { matchesStateTag } from '../pos/state-tag.js';
import { CURRENT_BACKUP_VERSION } from '../pos/relational-backup.js';

// Windows protects cached server sessions for the current Windows user.
// Secrets travel over stdin/stdout pipes, never command arguments or logs.
function dpapi(value, decrypt) {
  if (process.platform !== 'win32') throw new Error('El almacén de acceso de esta aplicación requiere Windows.');
  const operation = decrypt ? 'Unprotect' : 'Protect';
  const command = `Add-Type -AssemblyName System.Security; $data=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $result=[Security.Cryptography.ProtectedData]::${operation}($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::Out.Write([Convert]::ToBase64String($result))`;
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let output = '';
    child.stdout.setEncoding('utf8'); child.stdout.on('data', value => { output += value; });
    child.once('error', () => reject(new Error('No se pudo abrir el almacén de acceso de Windows.')));
    child.once('close', code => code === 0 ? resolve(decrypt ? Buffer.from(output, 'base64').toString('utf8') : output) : reject(new Error('Windows no pudo proteger los datos de acceso.')));
    child.stdin.end(decrypt ? value : Buffer.from(value).toString('base64'));
  });
}
export const windowsSecrets = { protect: value => dpapi(value, false), unprotect: value => dpapi(value, true) };

// macOS protects cached server sessions with AES-256-GCM using a 256-bit key
// stored in the current user's login Keychain via `security -i` (stdin only,
// never command arguments or logs).
const MACOS_KEYCHAIN_SERVICE = 'com.repuestosfelix.pos.session-key';
const MACOS_KEYCHAIN_ACCOUNT = 'session-master-key';
const KEYCHAIN_LABEL_PATTERN = /^[A-Za-z0-9._-]{1,120}$/;

function runMacosSecurity(args, stdinText = null) {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/security', args, {
      stdio: [stdinText === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', () => reject(new Error('No se pudo abrir el Llavero de macOS.')));
    child.once('close', code => resolve({ code, stdout, stderr }));
    if (stdinText !== null) child.stdin.end(stdinText);
  });
}

export function createMacosSecrets({
  service = MACOS_KEYCHAIN_SERVICE,
  account = MACOS_KEYCHAIN_ACCOUNT,
} = {}) {
  if (!KEYCHAIN_LABEL_PATTERN.test(service) || !KEYCHAIN_LABEL_PATTERN.test(account)) {
    throw new Error('Identificador de Llavero de macOS no válido.');
  }
  let cachedKey = null;
  let queue = Promise.resolve();
  const serialize = fn => {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  };

  const loadMasterKey = createIfMissing => serialize(async () => {
    if (process.platform !== 'darwin') {
      throw new Error('El almacén de acceso de macOS requiere macOS.');
    }
    if (cachedKey) return cachedKey;

    const readExisting = async () => {
      const found = await runMacosSecurity(['find-generic-password', '-s', service, '-a', account, '-w']);
      if (found.code !== 0) return null;
      const hex = found.stdout.trim();
      if (!/^[0-9a-f]{64}$/i.test(hex)) {
        throw new Error('La llave almacenada en el Llavero de macOS está dañada.');
      }
      return Buffer.from(hex, 'hex');
    };

    const existing = await readExisting();
    if (existing) {
      cachedKey = existing;
      return cachedKey;
    }
    if (!createIfMissing) {
      throw new Error('macOS no encontró la llave de acceso en el Llavero.');
    }

    const freshKey = randomBytes(32);
    // Insert atomically without `-U` so concurrent processes can never overwrite
    // a key that another process just created in the login Keychain.
    const saved = await runMacosSecurity(
      ['-i'],
      `add-generic-password -s ${service} -a ${account} -w ${freshKey.toString('hex')}\n`,
    );
    if (saved.code === 0) {
      cachedKey = freshKey;
      return cachedKey;
    }
    // Exit 45 (errSecDuplicateItem / -25299) means another process won the race: reload its key.
    const winner = await readExisting();
    if (winner) {
      cachedKey = winner;
      return cachedKey;
    }
    throw new Error('macOS no pudo guardar la llave de acceso en el Llavero.');
  });

  return {
    async protect(value) {
      if (typeof value !== 'string') throw new Error('Dato de acceso no válido.');
      const key = await loadMasterKey(true);
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
    },
    async unprotect(value) {
      if (typeof value !== 'string') throw new Error('macOS no pudo abrir los datos de acceso protegidos.');
      const parts = value.split(':');
      if (parts.length !== 4 || parts[0] !== 'v1') {
        throw new Error('macOS no pudo abrir los datos de acceso protegidos.');
      }
      const iv = Buffer.from(parts[1], 'base64');
      const tag = Buffer.from(parts[2], 'base64');
      const encrypted = Buffer.from(parts[3], 'base64');
      if (iv.length !== 12 || tag.length !== 16) {
        throw new Error('macOS no pudo abrir los datos de acceso protegidos.');
      }
      const key = await loadMasterKey(false);
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
      } catch {
        throw new Error('macOS no pudo abrir los datos de acceso protegidos.');
      }
    },
    resetCache() {
      cachedKey = null;
    },
  };
}

export const macosSecrets = createMacosSecrets();
export const platformSecrets = process.platform === 'darwin' ? macosSecrets : windowsSecrets;
export function passwordRecord(password) {
  const salt = randomBytes(32).toString('hex');
  return { salt, hash: scryptSync(password, salt, 32).toString('hex') };
}
export function matchesPassword(password, profile) {
  if (!profile?.salt || !profile?.hash || typeof password !== 'string' || password.length > 2000) return false;
  const digest = scryptSync(password, profile.salt, 32);
  const expected = Buffer.from(profile.hash, 'hex');
  return expected.length === digest.length && timingSafeEqual(digest, expected);
}
export const tokenHash = token => createHash('sha256').update(token).digest('hex');

function sessionCookie(headers, name) {
  // Older fetch implementations combine Set-Cookie; Expires contains a comma.
  const values = headers.getSetCookie?.() ?? (headers.get('set-cookie') || '').split(/,(?=\s*[^;,\s]+=)/);
  let result;
  for (const value of values) {
    const [pair, ...attributes] = value.split(';').map(part => part.trim());
    if (!pair.startsWith(name + '=')) continue;
    const attrs = new Map(attributes.map(part => {
      const index = part.indexOf('=');
      return [part.slice(0, index < 0 ? undefined : index).toLowerCase(), index < 0 ? '' : part.slice(index + 1).trim()];
    }));
    const age = attrs.get('max-age');
    const expired = /^-?\d+$/.test(age ?? '') ? Number(age) <= 0 : Date.parse(attrs.get('expires')) <= Date.now();
    result = pair === name + '=' || expired ? '' : pair;
  }
  return result;
}

export class RemoteClient {
  constructor(ledger, { origin = 'https://repuestos-felix-pos.repuestosfelix1994.workers.dev', appVersion = '', secrets = platformSecrets, fetcher = fetch } = {}) {
    const url = new URL(origin);
    if (url.pathname !== '/' || url.search || url.hash || url.username || url.password ||
        !(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))) throw new Error('Dirección del servidor no permitida.');
    this.origin = url.origin; this.appVersion = typeof appVersion === 'string' ? appVersion.trim() : ''; this.ledger = ledger; this.secrets = secrets; this.fetcher = fetcher; this.cookie = null; this.revision = 0; this.serverSupportsIdentityHeaders = false;
    this.cookieName = url.protocol === 'https:' ? '__Host-felix-session' : 'felix-session';
    this.abortController = new AbortController();
  }
  abortAll() {
    this.abortController.abort();
    this.abortController = new AbortController();
  }
  async request(path, { method = 'GET', body, key, authenticated = true, etag, receiptOnly = false, forceLicenseRefresh = false, backupVersion = CURRENT_BACKUP_VERSION, timeoutMs = 25000, expectedUserId = null, onIdentity = null } = {}) {
    if (!path.startsWith('/api/') && !['/login', '/logout', '/cuenta/clave'].includes(path)) throw new Error('Ruta remota no permitida.');
    const revision = this.revision;
    if (authenticated && this.cookie === null) {
      const stored = this.ledger.get('remoteCookie');
      const loaded = stored ? await this.secrets.unprotect(stored) : '';
      if (this.revision !== revision) throw Object.assign(new Error('La sesión cambió mientras se abrían las credenciales. Reintenta la solicitud.'), { status: 503 });
      if (this.cookie === null) this.cookie = loaded;
    }
    let response;
    const signal = typeof AbortSignal.any === 'function'
      ? AbortSignal.any([AbortSignal.timeout(timeoutMs), this.abortController.signal])
      : AbortSignal.timeout(timeoutMs);
    const minimalBootstrap = path === '/api/sync/bootstrap' || path === '/api/sync/retire';
    try {
      response = await this.fetcher(this.origin + path, { method, redirect: 'manual', signal,
        headers: { 'Content-Type': 'application/json', Origin: this.origin, ...(authenticated && this.cookie && { Cookie: this.cookie }), ...(key && { 'Idempotency-Key': key }), ...(etag && { 'If-None-Match': etag }),
          ...(path.startsWith('/api/sync/') && { 'X-Felix-Backup-Version': String(backupVersion) }),
          ...(path.startsWith('/api/sync/') && this.appVersion && { 'X-Felix-App-Version': this.appVersion }),
          ...(forceLicenseRefresh && { 'X-Felix-License-Refresh': '1' }),
          ...(minimalBootstrap && { 'X-Felix-Bootstrap': 'minimal' }),
          ...(receiptOnly === true && method === 'POST' && path === '/api/sync/operations' && { Prefer: 'return=receipt' }) },
        body: body && JSON.stringify(body) });
    } catch { throw Object.assign(new Error('No se pudo conectar con el servidor.'), { status: 503 }); }
    const notModified = response.status === 304 && path === '/api/sync/bootstrap' && method === 'GET' &&
      etag && response.headers.get('etag') && matchesStateTag(etag, response.headers.get('etag'));
    const result = notModified ? { notModified: true, etag: response.headers.get('etag') } : await response.json().catch(() => null);
    if (response.status === 401 && authenticated && this.revision === revision) this.clear();
    if ((!response.ok && !notModified) || !result) throw Object.assign(new Error(result?.error || 'El servidor no confirmó la solicitud.'), {
      status: response.status >= 300 && response.status !== 304 ? response.status : 503,
      ...(path === '/api/sync/retire' && response.status === 409 && result?.retirementRejection &&
        typeof result.retirementRejection === 'object' && !Array.isArray(result.retirementRejection) && { retirementRejection: result.retirementRejection }),
    });
    const remoteUserId = response.headers.get('x-felix-user-id');
    const remoteRole = response.headers.get('x-felix-role');
    if (authenticated && remoteUserId && remoteRole) {
      if (expectedUserId && remoteUserId !== expectedUserId) {
        if (this.revision === revision) this.clear();
        throw Object.assign(new Error('La cuenta del servidor cambió. Vuelve a iniciar sesión.'), { status: 401 });
      }
      if (this.revision === revision) this.serverSupportsIdentityHeaders = true;
      onIdentity?.({ id: remoteUserId, role: remoteRole });
    }
    const bootstrapEtag = response.headers.get('x-felix-bootstrap-etag');
    if (bootstrapEtag && result && typeof result === 'object' && !Array.isArray(result)) {
      result.bootstrapEtag = bootstrapEtag;
    }
    const nextCookie = sessionCookie(response.headers, this.cookieName);
    if (nextCookie !== undefined && this.revision === revision) {
      if (!nextCookie) this.clear();
      else {
        const protectedCookie = await this.secrets.protect(nextCookie);
        // A late response or DPAPI completion must not undo a newer login/logout.
        if (this.revision === revision) {
          this.ledger.set('remoteCookie', protectedCookie);
          this.cookie = nextCookie;
          this.revision++;
        }
      }
    }
    return result;
  }
  invalidatePending() { this.revision++; }
  clear() { this.ledger.set('remoteCookie', null); this.cookie = ''; this.revision++; this.serverSupportsIdentityHeaders = false; }
}
