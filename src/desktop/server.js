import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { matchesPassword, passwordRecord, tokenHash } from './credentials.js';
import { matchesStateTag, stateTag } from '../pos/state-tag.js';
import { allowedOperation, isOwner, normalizeRole, redactBackupTablesForRole, redactSnapshotForRole } from '../pos/roles.js';
import {
  fetchSignedLicenseToken,
  licensePausedBody,
  normalizeLicenseConfig,
  verifyLicenseSignature,
  verifyLicenseToken,
} from '../license.js';

const pages = new Set(['/', '/index.html', '/panel', '/ventas', '/inventario', '/compras', '/taller', '/caja', '/clientes', '/suplidores', '/reportes', '/cuentas-por-cobrar', '/cuentas-por-pagar', '/recordatorios', '/configuracion', '/ayuda']);
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json' };
const security = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin', 'Permissions-Policy': 'camera=(self), usb=(self), serial=(self), loopback-network=(self), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' http://127.0.0.1:19421 ws://127.0.0.1:40213 ws://localhost:40213; media-src 'self' blob:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'" };
const error = (message, status = 400) => Object.assign(new Error(message), { status });
const labels = { productos: 'Producto', clientes: 'Cliente', suplidores: 'Suplidor', formulas: 'Fórmula', recordatorios: 'Recordatorio', espera: 'Venta en espera', 'compras-espera': 'Compra en espera', configuracion: 'Configuración', ventas: 'Venta', compras: 'Compra', caja: 'Caja', cuentas: 'Abono', ncf: 'Comprobante NCF', taller: 'Cuenta taller' };

export function desktopServer(engine, remote, assetsDirectory, desktopHost = null, options = {}) {
  const ledger = engine.ledger;
  const licenseConfig = normalizeLicenseConfig(options?.license);
  const mandatoryUpdates = Boolean(options?.mandatoryUpdates);
  const licenseFetcher = options?.licenseFetcher || fetch;
  const licenseNow = options?.licenseNow || (() => Date.now());
  let syncing = null, authenticationAttempt = null, stopped = false, licenseRefreshFlight = null;
  const sameProfile = (current, expected) => current?.id === expected?.id && current?.generation === expected?.generation;

  async function refreshDesktopLicense({ force = false } = {}) {
    if (!licenseConfig.enabled) return { allowed: true, enabled: false };
    if (licenseRefreshFlight && !force) return licenseRefreshFlight;
    const job = (async () => {
      let candidate = null;
      try {
        candidate = await fetchSignedLicenseToken(licenseConfig.endpoint, { fetcher: licenseFetcher, timeoutMs: 4000 });
      } catch {
        try {
          const fromWorker = await remote.request('/api/license/token', { timeoutMs: 4000 });
          if (fromWorker?.token) candidate = fromWorker.token;
        } catch { /* offline: keep stored token */ }
      }
      if (candidate) {
        const sig = await verifyLicenseSignature(candidate, licenseConfig);
        if (sig.valid) {
          const stored = { payload: sig.payload, signature: candidate.signature };
          ledger.set('licenseToken', stored);
          const issuedMs = Date.parse(sig.payload.issuedAt) || 0;
          const prevMax = Number(ledger.get('licenseMaxSeenMs') || 0);
          const nowMs = licenseNow();
          ledger.set('licenseMaxSeenMs', Math.max(prevMax, nowMs, issuedMs));
        }
      }
      return evaluateDesktopLicense({ allowFetch: false });
    })().finally(() => { if (licenseRefreshFlight === job) licenseRefreshFlight = null; });
    licenseRefreshFlight = job;
    return job;
  }

  async function evaluateDesktopLicense({ allowFetch = true } = {}) {
    if (!licenseConfig.enabled) return { allowed: true, enabled: false };
    let storedToken = ledger.get('licenseToken');
    if (!storedToken && allowFetch) {
      return refreshDesktopLicense({ force: true });
    }
    const nowMs = licenseNow();
    const prevMax = Number(ledger.get('licenseMaxSeenMs') || 0);
    if (nowMs > prevMax) ledger.set('licenseMaxSeenMs', nowMs);
    return verifyLicenseToken(storedToken, licenseConfig, {
      nowMs,
      mode: 'offline',
      maxSeenMs: Math.max(prevMax, nowMs),
    });
  }

  async function requireDesktopLicense() {
    if (!licenseConfig.enabled) return;
    const check = await evaluateDesktopLicense({ allowFetch: true });
    if (!check.allowed) {
      const payload = licensePausedBody(check);
      throw Object.assign(new Error(payload.error), {
        status: 402,
        code: payload.code,
        license: payload.license,
      });
    }
  }
  function revokeAccess(expected) {
    if (stopped) return;
    const profile = ledger.get('profile');
    if (expected && !sameProfile(profile, expected)) {
      if (authenticationAttempt && sameProfile(expected, authenticationAttempt.previous) && profile?.generation === authenticationAttempt.generation)
        authenticationAttempt.revoked = true;
      return;
    }
    if (profile) ledger.set('profile', { ...profile, generation: randomUUID(), allowOffline: false });
    ledger.database.exec('DELETE FROM sessions'); remote.clear();
    engine.connection = 'authentication';
  }
  function synchronize(retryConflicts = false, { forceLicenseRefresh = false, background = false } = {}) {
    if (stopped) return Promise.resolve(null);
    if (syncing) return (retryConflicts || forceLicenseRefresh) ? syncing.then(() => synchronize(retryConflicts, { forceLicenseRefresh })) : syncing;
    if (authenticationAttempt) return Promise.resolve(engine.status());
    const profile = ledger.get('profile');
    if (!profile?.allowOffline || !ledger.get('remoteCookie')) return Promise.resolve(engine.status());
    const currentProfile = () => {
        if (stopped) throw error('El servicio local se está cerrando.', 503);
        const current = ledger.get('profile');
        if (!current?.allowOffline || !sameProfile(current, profile)) throw error('Inicia sesión para sincronizar.', 401);
        return current;
    };
    let observedIdentity = null;
    let roleChangedDuringSync = false;
    const applyObservedIdentity = async (identity) => {
      if (!identity?.id) return;
      observedIdentity = identity;
      if (identity.id !== profile.id) {
        revokeAccess(profile);
        throw error('La cuenta del servidor cambió. Vuelve a iniciar sesión.', 401);
      }
      const nextRole = normalizeRole(identity.role);
      await engine.serial(() => {
        const latest = currentProfile();
        const roleChanged = normalizeRole(latest.role) !== nextRole;
        ledger.set('profile', { ...latest, role: nextRole, onlineAt: Date.now() });
        if (roleChanged) {
          ledger.set('needsRefresh', true);
          ledger.set('bootstrapEtag', null);
          roleChangedDuringSync = true;
        }
      });
    };
    const request = async (path, options) => {
      currentProfile();
      let headerIdentity = null;
      let result;
      try {
        result = await remote.request(path, {
          ...options,
          ...(forceLicenseRefresh ? { forceLicenseRefresh: true } : {}),
          expectedUserId: profile.id,
          onIdentity: info => { headerIdentity = info; },
        });
      }
      catch (cause) {
        if (cause.status === 401) revokeAccess(profile);
        if (cause.status === 402 && licenseConfig.enabled) {
          await refreshDesktopLicense({ force: true }).catch(() => {});
        }
        throw cause;
      }
      currentProfile();
      if (headerIdentity) {
        await applyObservedIdentity(headerIdentity);
      }
      return result;
    };
    syncing = (async () => {
      try {
        if (licenseConfig.enabled) await refreshDesktopLicense({ force: forceLicenseRefresh }).catch(() => {});
        const elapsed = typeof profile.onlineAt === 'number' ? Date.now() - profile.onlineAt : Infinity;
        const identityFresh = background
          && !retryConflicts
          && !forceLicenseRefresh
          && !ledger.pending().length
          && engine.connection === 'online'
          && elapsed >= 0
          && elapsed < 60_000
          && Boolean(remote.serverSupportsIdentityHeaders);
        if (!identityFresh) {
          const identity = await request('/api/account');
          await applyObservedIdentity(identity);
        }
        let status = await engine.synchronize(request, currentProfile, { retryConflicts });
        if (identityFresh && !observedIdentity) {
          const identity = await request('/api/account');
          await applyObservedIdentity(identity);
        }
        if (roleChangedDuringSync && !ledger.pending().length && ledger.get('needsRefresh')) {
          roleChangedDuringSync = false;
          status = await engine.synchronize(request, currentProfile, { retryConflicts });
        }
        return status;
      } catch (cause) {
        if (stopped) return null;
        if (cause.status === 402 && licenseConfig.enabled) {
          await refreshDesktopLicense({ force: true }).catch(() => {});
        }
        if (sameProfile(ledger.get('profile'), profile)) {
          engine.connection = cause.status === 401 ? 'authentication' : 'offline';
          engine.lastError = cause.status === 401 ? cause.message : 'Sin conexión al servidor. Las operaciones confirmadas quedan guardadas en este equipo.';
        }
        return engine.status();
      }
    })().finally(() => { syncing = null; });
    return syncing;
  }
  const hasActiveLocalSessions = () => !stopped && Boolean(ledger.database.prepare('SELECT 1 FROM sessions WHERE expires>? LIMIT 1').get(Date.now()));
  const timer = setInterval(() => {
    if (!hasActiveLocalSessions() && !ledger.pending().length) return;
    synchronize(false, { background: true }).catch(() => {});
  }, 6000); timer.unref();
  const pendingRows = () => ledger.pending().map(row => ({
    reference: row.operation_id, date: row.record.occurredAt, operation: labels[row.record.path.split('/')[2]] || 'Operación',
    status: row.status, error: row.error, total: row.record.expected.effect?.total || null,
  }));
  const server = createServer(async (request, response) => {
    const send = (status, data, headers = {}) => { response.writeHead(status, { ...security, 'Content-Type': 'application/json; charset=utf-8', ...headers }); response.end(JSON.stringify(data)); };
    try {
      const host = request.headers.host;
      if (host !== '127.0.0.1:' + server.address().port) throw error('Nombre de servidor no permitido.', 403);
      const origin = 'http://' + host;
      const url = new URL(request.url, origin);
      if (url.origin !== origin) throw error('Origen no permitido.', 403);
      const path = url.pathname;
      if (!['GET', 'HEAD'].includes(request.method) && (request.headers.origin !== origin || request.headers['sec-fetch-site'] === 'cross-site')) throw error('Origen no permitido.', 403);
      let body;
      if (!['GET', 'HEAD'].includes(request.method) && path !== '/logout') {
        if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') throw error('Se requiere application/json.', 415);
        const chunks = []; let length = 0;
        for await (const chunk of request) { length += chunk.length; if (length > 1024 * 1024) throw error('La solicitud es demasiado grande.', 413); chunks.push(chunk); }
        try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { throw error('Solicitud inválida.'); }
      }
      const cookie = request.headers.cookie?.split(';').map(item => item.trim()).find(item => item.startsWith('felix-desktop='))?.slice(14) || '';
      const access = () => {
        const session = cookie && ledger.database.prepare('SELECT * FROM sessions WHERE token_hash=? AND expires>?').get(tokenHash(cookie), Date.now());
        const profile = ledger.get('profile');
        if (!session || !profile?.allowOffline || session.user_id !== profile.id || Date.now() - profile.onlineAt >= 30 * 86400000) return null;
        if (session.expires < Date.now() + 29 * 86400000 && ledger.database.prepare('SELECT token_hash FROM remembered_sessions WHERE token_hash=?').get(session.token_hash)) {
          ledger.database.prepare('UPDATE sessions SET expires=? WHERE token_hash=?').run(Date.now() + 30 * 86400000, session.token_hash);
          response.setHeader('Set-Cookie', `felix-desktop=${cookie}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`);
        }
        return profile;
      };
      const requireAccess = () => { const profile = access(); if (!profile) throw error('Inicia sesión para acceder al sistema.', 401); return profile; };
      const authenticated = Boolean(access());
      if (path === '/login' && request.method === 'POST' || path === '/cuenta/clave' && request.method === 'POST') {
        if (typeof body?.username !== 'string' || typeof body?.password !== 'string' || body.password.length > 2000) throw error('Indica tu usuario y contraseña.');
        const username = body.username.trim().toLowerCase();
        const { token, seconds } = await engine.serial(async () => {
          const profile = ledger.get('profile');
          const attempt = { previous: profile, generation: randomUUID(), revoked: false };
          authenticationAttempt = attempt;
          if (profile) ledger.set('profile', { ...profile, generation: attempt.generation });
          remote.invalidatePending?.();
          const previousCookie = remote.cookie;
          const previousProtectedCookie = ledger.get('remoteCookie');
          let identity;
          try {
            await remote.request(path, { method: 'POST', body: { ...body, remember: true }, authenticated: false });
            identity = await remote.request('/api/account');
            if (ledger.pending().some(row => row.record.actor.id !== identity.id)) {
              remote.cookie = previousCookie;
              ledger.set('remoteCookie', previousProtectedCookie);
              throw error('Sincroniza primero con la cuenta que registró las operaciones pendientes.', 409);
            }
            const nextRole = normalizeRole(identity.role);
            const roleChanged = Boolean(profile && normalizeRole(profile.role) !== nextRole);
            if (licenseConfig.enabled) {
              await refreshDesktopLicense({ force: true }).catch(() => {});
            }
            if (!engine.pool || (roleChanged && !ledger.pending().length)) {
              try {
                await engine.adopt(await remote.request('/api/sync/bootstrap'));
              } catch (bootstrapCause) {
                if (bootstrapCause.status !== 402) throw bootstrapCause;
              }
            } else if (roleChanged) {
              ledger.set('needsRefresh', true);
            }
            ledger.set('profile', { id: identity.id, username: identity.username, name: identity.username, role: nextRole, generation: randomUUID(),
              ...passwordRecord(path === '/cuenta/clave' ? body.newPassword : body.password), onlineAt: Date.now(), allowOffline: true });
            engine.connection = 'online';
          } catch (cause) {
            // A failed attempt is not a new authenticated generation. Restore the
            // previous identity, cookie and enforce any real 401 received while it waited.
            remote.cookie = previousCookie;
            ledger.set('remoteCookie', previousProtectedCookie);
            if (profile && ledger.get('profile')?.generation === attempt.generation) {
              ledger.set('profile', profile);
              if (attempt.revoked) revokeAccess(profile);
            }
            if (cause.status < 500 || path === '/cuenta/clave') throw cause;
            if (!engine.pool || !profile?.allowOffline || !ledger.get('profile')?.allowOffline || username !== profile.username || Date.now() - profile.onlineAt >= 30 * 86400000 || !matchesPassword(body.password, profile))
              throw error('Para este primer acceso o renovación necesitas conexión y una cuenta válida.', 401);
            identity = profile; engine.connection = 'offline';
          } finally { authenticationAttempt = null; }
          const token = randomBytes(32).toString('base64url');
          const seconds = body.remember ? 30 * 86400 : 8 * 3600;
          ledger.database.prepare('INSERT INTO sessions VALUES(?,?,?)').run(tokenHash(token), identity.id, Date.now() + seconds * 1000);
          if (body.remember) ledger.database.prepare('INSERT INTO remembered_sessions VALUES(?)').run(tokenHash(token));
          return { token, seconds };
        });
        send(200, { redirect: '/ventas' }, { 'Set-Cookie': `felix-desktop=${token}; Path=/; HttpOnly; SameSite=Strict${body.remember ? '; Max-Age=' + seconds : ''}` });
        synchronize().catch(() => {}); return;
      }
      if (path === '/health') return send(200, { ok: true, desktop: true });
      if (path === '/logout' && request.method === 'POST') {
        ledger.database.prepare('DELETE FROM sessions WHERE token_hash=?').run(tokenHash(cookie));
        if (!hasActiveLocalSessions() && !ledger.pending().length && ledger.get('remoteCookie')) {
          remote.request('/logout', { method: 'POST', timeoutMs: 3000 }).catch(() => {}).finally(() => {
            if (!stopped && !hasActiveLocalSessions()) remote.clear();
          });
        }
        return send(200, { redirect: '/login' }, { 'Set-Cookie': 'felix-desktop=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' });
      }
      if ((pages.has(path) || path.startsWith('/api/')) && !authenticated) {
        if (pages.has(path)) { response.writeHead(303, { ...security, Location: '/login' }); response.end(); return; }
        throw error('Inicia sesión para acceder al sistema.', 401);
      }
      if (path === '/api/account') {
        if (request.method === 'GET') {
          // Evitar competir por refresh_token con synchronize(), esperar cualquier login
          // en curso dentro de engine.serial() y NO retener engine.serial() durante la red.
          if (syncing) await syncing.catch(() => {});
          const freshProfile = await engine.serial(() => requireAccess());
          if (engine.connection === 'offline' && !syncing) {
            return send(200, {
              id: freshProfile.id,
              username: freshProfile.username,
              role: normalizeRole(freshProfile.role),
              canChangeUsername: false,
              canChangePassword: false,
              offline: true,
            });
          }
          try {
            const remoteAccount = await remote.request(path, { timeoutMs: 5000 });
            if (remoteAccount?.id && remoteAccount.id !== freshProfile.id) {
              revokeAccess(freshProfile);
              throw error('La cuenta del servidor cambió. Vuelve a iniciar sesión.', 401);
            }
            let roleChanged = false;
            if (remoteAccount?.id === freshProfile.id && remoteAccount.role) {
              const nextRole = normalizeRole(remoteAccount.role);
              await engine.serial(() => {
                const current = ledger.get('profile');
                if (current && sameProfile(current, freshProfile) && normalizeRole(current.role) !== nextRole) {
                  ledger.set('profile', { ...current, role: nextRole });
                  ledger.set('needsRefresh', true);
                  ledger.set('bootstrapEtag', null);
                  roleChanged = true;
                }
              });
            }
            if (roleChanged) synchronize().catch(() => {});
            return send(200, remoteAccount);
          } catch (cause) {
            if (cause.status === 401) { revokeAccess(freshProfile); throw cause; }
            return send(200, {
              id: freshProfile.id,
              username: freshProfile.username,
              role: normalizeRole(freshProfile.role),
              canChangeUsername: false,
              canChangePassword: false,
              offline: true,
            });
          }
        }
        if (request.method !== 'PUT') throw error('Método no permitido.', 405);
        const profile = requireAccess();
        if (ledger.pending().length) throw error('Sincroniza las operaciones pendientes antes de cambiar tu cuenta.', 409);
        try {
          const result = await remote.request(path, { method: 'PUT', body });
          await engine.serial(() => revokeAccess(profile));
          return send(200, result, { 'Set-Cookie': 'felix-desktop=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' });
        } catch (cause) {
          if (cause.status === 401) await engine.serial(() => revokeAccess(profile));
          throw cause;
        }
      }
      if (path === '/api/usuarios' || /^\/api\/usuarios\/[^/]+$/.test(path)) {
        const profile = requireAccess();
        if (normalizeRole(profile.role) !== 'dueno') {
          throw error('Tu cuenta de cajero no tiene permiso para esta operación.', 403);
        }
        const allowedMethod = path === '/api/usuarios' ? ['GET', 'POST'].includes(request.method) : request.method === 'PUT';
        if (!allowedMethod) throw error('Método no permitido.', 405);
        try {
          const result = await remote.request(path, request.method === 'GET' ? {} : { method: request.method, body });
          return send(request.method === 'POST' ? 201 : 200, result);
        } catch (cause) {
          if (cause.status === 401) { revokeAccess(profile); throw cause; }
          if (!cause.status || cause.status >= 500) {
            if (request.method === 'GET') {
              return send(200, {
                available: false,
                offline: true,
                reason: 'Sin conexión al servidor. Conéctate a internet para administrar usuarios.',
                users: [],
              });
            }
            throw error('Sin conexión al servidor. Conéctate a internet para administrar usuarios.', 503);
          }
          throw cause;
        }
      }
      if (path === '/api/desktop/status' && request.method === 'GET') {
        const status = engine.status();
        if (syncing && status.connection === 'offline' && !status.reconciling && !status.conflict) {
          status.connection = 'checking';
          status.error = null;
        }
        status.update = desktopHost?.updateStatus?.() ?? null;
        status.mandatoryUpdates = mandatoryUpdates;
        return send(200, status);
      }
      if (path === '/api/desktop/update/check' && request.method === 'POST') {
        requireAccess();
        const silent = Boolean(body?.silent);
        const next = desktopHost?.checkUpdate?.(silent) ?? null;
        return send(200, { update: next });
      }
      if (path === '/api/desktop/update' && request.method === 'POST') {
        const profile = requireAccess();
        if (!mandatoryUpdates && !isOwner(profile.role)) throw error('Solo el dueño puede instalar actualizaciones en este equipo.', 403);
        const next = desktopHost?.applyUpdate?.();
        if (!next) throw error('No hay una actualización lista para instalar en este momento.', 409);
        return send(200, { update: next });
      }
      if (path === '/api/desktop/printers') {
        const readDrawerConfig = () => {
          const stored = ledger.get('cashDrawer');
          return {
            printer: typeof stored?.printer === 'string' ? stored.printer : '',
            pin: ['pin2', 'pin5', 'both'].includes(stored?.pin) ? stored.pin : 'both',
            autoOpenOnCash: stored?.autoOpenOnCash !== false,
          };
        };
        if (request.method === 'GET') {
          requireAccess();
          const config = readDrawerConfig();
          const bridge = typeof desktopHost?.bridgeStatus === 'function'
            ? desktopHost.bridgeStatus()
            : { active: false, port: 19421 };
          if (!desktopHost?.listPrinters) {
            return send(200, { available: Boolean(desktopHost?.openDrawer), printers: [], defaultPrinter: null, config, bridge });
          }
          try {
            const info = await desktopHost.listPrinters();
            return send(200, { available: true, printers: info.printers || [], defaultPrinter: info.defaultPrinter || null, config, bridge });
          } catch {
            return send(200, { available: Boolean(desktopHost?.openDrawer), printers: [], defaultPrinter: null, config, bridge });
          }
        }
        if (request.method === 'PUT') {
          const profile = requireAccess();
          if (!isOwner(profile.role)) throw error('Solo el dueño puede configurar la impresora de la gaveta.', 403);
          const printer = typeof body?.printer === 'string' ? body.printer.trim().slice(0, 260) : '';
          const pin = ['pin2', 'pin5', 'both'].includes(body?.pin) ? body.pin : 'both';
          const autoOpenOnCash = body?.autoOpenOnCash !== false;
          const next = { printer, pin, autoOpenOnCash };
          ledger.set('cashDrawer', next);
          return send(200, { ok: true, config: next });
        }
        throw error('Método no permitido.', 405);
      }
      if (path === '/api/desktop/drawer/open' && request.method === 'POST') {
        requireAccess();
        if (!desktopHost?.openDrawer) {
          throw error('La apertura física de gaveta requiere la aplicación de escritorio.', 503);
        }
        const stored = ledger.get('cashDrawer');
        const printer = typeof body?.printer === 'string'
          ? body.printer.trim().slice(0, 260)
          : (typeof stored?.printer === 'string' ? stored.printer : '');
        const pin = ['pin2', 'pin5', 'both'].includes(body?.pin)
          ? body.pin
          : (['pin2', 'pin5', 'both'].includes(stored?.pin) ? stored.pin : 'both');
        const outcome = await desktopHost.openDrawer({ printer, pin });
        return send(200, { ok: true, printer: outcome?.printer || printer });
      }
      if (path === '/api/desktop/sync' && request.method === 'POST') return send(200, await synchronize(!body?.background));
      if (path === '/api/desktop/license/check' && request.method === 'POST') {
        requireAccess();
        if (!licenseConfig.enabled) return send(200, { paused: false });
        const check = await refreshDesktopLicense({ force: true });
        if (!check.allowed) {
          return send(200, { paused: true, message: check.message, contact: check.contact });
        }
        // Sincronizar de inmediato al reactivar para volver a «Al día» sin esperar al temporizador.
        const syncStatus = await synchronize(false, { forceLicenseRefresh: true }).catch(() => engine.status());
        return send(200, { paused: false, status: syncStatus });
      }
      if (path === '/api/desktop/conflict/discard' && request.method === 'POST') {
        const profile = requireAccess();
        await engine.discardConflict(body?.operationId, profile);
        return send(200, await synchronize(true));
      }
      if (path === '/api/desktop/pending' && request.method === 'GET') return send(200, pendingRows());
      if (path === '/api/desktop/reconciliation' && request.method === 'GET') {
        const intent = ledger.get('reconciliation');
        return send(200, { deviceId: intent?.deviceId || ledger.get('deviceId'), databaseId: intent?.databaseId || ledger.get('databaseId'),
          operationIds: intent?.operationIds || ledger.pending().map(row => row.operation_id), operations: pendingRows(), resuming: Boolean(intent) });
      }
      if (path === '/api/desktop/reconcile' && request.method === 'POST') {
        const profile = requireAccess();
        const current = () => {
          if (stopped) throw error('El servicio local se está cerrando.', 503);
          const active = requireAccess();
          if (!sameProfile(active, profile)) throw error('La sesión cambió durante la revisión.', 401);
          return active;
        };
        const requestRemote = async (path, options) => {
          current();
          let result;
          try { result = await remote.request(path, options); }
          catch (cause) { if (cause.status === 401) revokeAccess(profile); throw cause; }
          current(); return result;
        };
        const identity = await requestRemote('/api/account');
        await engine.serial(() => {
          const active = current();
          if (identity.id !== active.id) { revokeAccess(profile); throw error('La cuenta del servidor cambió. Vuelve a iniciar sesión.', 401); }
          ledger.set('profile', { ...active, onlineAt: Date.now() });
        });
        return send(200, await engine.reconcile(requestRemote, current, body));
      }
      if (path === '/api/desktop/archive' && request.method === 'GET') {
        const profile = requireAccess();
        const role = normalizeRole(profile.role);
        const rawArchives = ledger.archives();
        const archives = isOwner(role)
          ? rawArchives
          : rawArchives
              .filter(entry => entry.actorId === profile.id)
              .map(entry => ({
                ...entry,
                checkpoint: entry.checkpoint ? redactBackupTablesForRole(entry.checkpoint, role) : entry.checkpoint,
              }));
        return send(200,
          { format: 'repuestos-felix-revision', version: 1, exportedAt: new Date().toISOString(), archives },
          { 'Content-Disposition': 'attachment; filename="historial-revision-pos.json"' });
      }
      if (path === '/api/desktop/export' && request.method === 'GET') {
        const profile = requireAccess();
        const role = normalizeRole(profile.role);
        const ops = ledger.pending()
          .filter(row => isOwner(role) || row.record?.actor?.id === profile.id)
          .map(row => ({ ...row.record, error: row.error }));
        return send(200,
          { format: 'repuestos-felix-pendientes', version: 1, exportedAt: new Date().toISOString(), databaseId: ledger.get('databaseId'), operations: ops },
          { 'Content-Disposition': 'attachment; filename="operaciones-pendientes-pos.json"' });
      }
      if (path === '/api/state' && request.method === 'GET') {
        if (!engine.pool && syncing) await syncing.catch(() => {});
        return await engine.serial(async () => {
          const profile = requireAccess();
          await requireDesktopLicense();
          const role = normalizeRole(profile.role);
          const tag = stateTag({ databaseId: ledger.get('databaseId'), revision: ledger.get('revision'), databaseLabel: 'Este equipo · almacenamiento local', role });
          const headers = { ETag: tag, 'X-Felix-Role': role };
          if (engine.pool && matchesStateTag(request.headers['if-none-match'], tag)) return send(304, undefined, headers);
          const compact = request.headers['x-felix-compact'] === '1';
          return send(200, redactSnapshotForRole(await engine.snapshot({ compact }), role), headers);
        });
      }
      const productMovementsMatch = request.method === 'GET' ? /^\/api\/productos\/([1-9]\d*)\/movimientos$/.exec(path) : null;
      if (productMovementsMatch) {
        if (!engine.pool && syncing) await syncing.catch(() => {});
        return await engine.serial(async () => {
          const profile = requireAccess();
          const role = normalizeRole(profile.role);
          return send(200, await engine.productMovements(Number(productMovementsMatch[1]), role));
        });
      }
      const cashClosureMatch = request.method === 'GET' ? /^\/api\/caja\/cierres\/([1-9]\d*)$/.exec(path) : null;
      if (cashClosureMatch) {
        if (!engine.pool && syncing) await syncing.catch(() => {});
        return await engine.serial(async () => {
          const profile = requireAccess();
          const role = normalizeRole(profile.role);
          return send(200, await engine.cashClosureDetail(Number(cashClosureMatch[1]), role));
        });
      }
      if (path === '/api/papelera' && request.method === 'GET') {
        if (!engine.pool && syncing) await syncing.catch(() => {});
        return await engine.serial(async () => {
          const profile = requireAccess();
          const role = normalizeRole(profile.role);
          if (!allowedOperation(role, 'GET', '/api/papelera')) throw error('Tu cuenta de cajero no tiene permiso para esta operación.', 403);
          return send(200, await engine.trash());
        });
      }
      if (path === '/api/bitacora' && request.method === 'GET') {
        if (!engine.pool && syncing) await syncing.catch(() => {});
        return await engine.serial(async () => {
          const profile = requireAccess();
          const role = normalizeRole(profile.role);
          if (!allowedOperation(role, 'GET', '/api/bitacora')) throw error('Tu cuenta de cajero no tiene permiso para esta operación.', 403);
          return send(200, await engine.auditLog({
            limit: url.searchParams.get('limit'),
            offset: url.searchParams.get('offset'),
            module: url.searchParams.get('modulo') || 'all',
            user: url.searchParams.get('usuario') || 'all',
            severity: url.searchParams.get('severidad') || 'all',
            query: url.searchParams.get('q') || '',
          }));
        });
      }
      if (path === '/api/backup' && request.method === 'GET') {
        const profile = requireAccess();
        await requireDesktopLicense();
        if (!allowedOperation(normalizeRole(profile.role), 'GET', '/api/backup')) throw error('Tu cuenta de cajero no tiene permiso para esta operación.', 403);
        return send(200, ledger.backup());
      }
      if (path.startsWith('/api/') && ['POST', 'PUT', 'DELETE'].includes(request.method)) {
        const profile = requireAccess();
        await requireDesktopLicense();
        const role = normalizeRole(profile.role);
        if (!allowedOperation(role, request.method, path)) throw error('Tu cuenta de cajero no tiene permiso para esta operación.', 403);
        const rawDelta = request.headers['x-felix-delta'];
        const deltaBaseRevision = typeof rawDelta === 'string' && /^\d+$/.test(rawDelta) && Number.isSafeInteger(Number(rawDelta)) ? Number(rawDelta) : null;
        const compact = request.headers['x-felix-compact'] === '1';
        const result = await engine.write(request.method, path, body, request.headers['idempotency-key'], () => {
          const current = requireAccess(); return { id: current.id, name: current.username, role: normalizeRole(current.role), generation: current.generation };
        }, {
          ...(deltaBaseRevision !== null ? { deltaBaseRevision } : {}),
          ...(compact ? { compact: true } : {}),
        });
        send(200, redactSnapshotForRole(result, role), { ETag: stateTag({ ...result, role }) }); synchronize().catch(() => {}); return;
      }
      if (!['GET', 'HEAD'].includes(request.method)) throw error('Método no permitido.', 405);
      if (path === '/desktop.js') { response.writeHead(200, { ...security, 'Content-Type': mime['.js'] }); response.end('window.__FELIX_DESKTOP__ = true;'); return; }
      let name = pages.has(path) ? 'index.html' : path === '/login' ? 'login.html' : path.slice(1);
      if (!/^[a-zA-Z0-9_./-]+$/.test(name) || name.includes('..') || name.startsWith('.') || !Object.keys(mime).some(extension => name.endsWith(extension))) throw error('Recurso no encontrado.', 404);
      const filename = resolve(assetsDirectory, name);
      if (!filename.startsWith(resolve(assetsDirectory) + sep)) throw error('Recurso no encontrado.', 404);
      let data = await readFile(filename).catch(() => { throw error('Recurso no encontrado.', 404); });
      if (name.endsWith('.html')) {
        let html = data.toString().replace('<head>', '<head><script src="/desktop.js"></script>');
        if (name === 'login.html') html = html.replace('<html ', '<html data-accounts="true" ');
        data = Buffer.from(html);
      }
      const immutable = /^assets\/pwa\/(app-[a-f0-9]{16}\.js|styles-[a-f0-9]{16}\.css|chunk-[A-Z0-9]{8}\.(?:js|css))$/.test(name);
      response.writeHead(200, {
        ...security,
        ...(immutable ? { 'Cache-Control': 'public, max-age=31536000, immutable' } : {}),
        'Content-Type': mime[Object.keys(mime).find(extension => name.endsWith(extension))],
      });
      response.end(request.method === 'HEAD' ? undefined : data);
    } catch (cause) { send(cause.status || 503, { error: cause.status ? cause.message : 'No se confirmó la operación. Los datos guardados permanecen en este equipo.', ...(cause.status && cause.code ? { code: cause.code } : {}), ...(cause.license && { license: cause.license }), ...(cause.rejection && { rejection: cause.rejection }) }); }
  });
  server.once('listening', () => { synchronize().catch(() => {}); });
  server.on('close', () => { stopped = true; clearInterval(timer); });
  return server;
}
