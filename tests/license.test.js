import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import pg from 'pg';
import {
  createLicenseGuard,
  normalizeLicenseConfig,
  signLicensePayload,
  verifyLicenseToken,
} from '../src/license.js';
import { validateClientProfile } from '../scripts/client-profile.mjs';
import { migrateDatabase } from '../src/db/migrations.js';
import { hostingConfig } from '../src/hosting.js';
import { createApp } from '../src/server.js';
import { DesktopLedger } from '../src/desktop/ledger.js';
import { DesktopEngine } from '../src/desktop/engine.js';
import { desktopServer } from '../src/desktop/server.js';
import { readSyncBootstrap, writeSyncOperation } from '../src/pos/sync-operations.js';
import { temporaryPostgres } from './postgres.js';

async function generateEd25519Pair() {
  const pair = await globalThis.crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const privateKey = Buffer.from(await globalThis.crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64');
  const publicKey = Buffer.from(await globalThis.crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64');
  return { privateKey, publicKey };
}

test('Repuestos Félix queda excluido permanentemente del control de licencias y las firmas Ed25519 validan manipulación y reloj atrasado', async () => {
  const { privateKey, publicKey } = await generateEd25519Pair();

  // 1. Repuestos Félix jamás puede habilitar licencia ni actualización obligatoria aunque alguien edite profile.json
  const felixProfile = validateClientProfile({
    slug: 'repuestos-felix',
    brand: { name: 'Repuestos Félix' },
    windows: { mandatoryUpdates: true },
    license: { enabled: true, endpoint: 'https://pos-licencias.example.workers.dev/v1/license/repuestos-felix', publicKey },
  }, 'repuestos-felix');
  assert.equal(felixProfile.license.enabled, false);
  assert.equal(felixProfile.windows.mandatoryUpdates, false);

  const normalizedFelix = normalizeLicenseConfig({
    enabled: true,
    slug: 'repuestos-felix',
    endpoint: 'https://pos-licencias.example.workers.dev/v1/license/repuestos-felix',
    publicKey,
  });
  assert.equal(normalizedFelix.enabled, false);

  // 2. Otro taller con licencia activa firmada
  const config = normalizeLicenseConfig({
    enabled: true,
    slug: 'taller-demo',
    endpoint: 'https://pos-licencias.example.workers.dev/v1/license/taller-demo',
    publicKey,
  });
  assert.equal(config.enabled, true);

  const nowMs = Date.parse('2026-12-21T16:00:00Z');
  const activeToken = await signLicensePayload({
    v: 1,
    slug: 'taller-demo',
    status: 'active',
    expiresAt: '2026-12-31T23:59:59-04:00',
    graceDays: 5,
    issuedAt: '2026-12-21T15:00:00Z',
    supportMessage: 'Contacta a soporte.',
    supportContact: 'WhatsApp 809-555-0000',
  }, privateKey);

  const okOnline = await verifyLicenseToken(activeToken, config, { nowMs, mode: 'online' });
  assert.equal(okOnline.allowed, true);

  // 3. Alteración del payload o copia a otro taller falla firma
  const tampered = { ...activeToken, payload: { ...activeToken.payload, expiresAt: '2035-12-31T23:59:59-04:00' } };
  const badTampered = await verifyLicenseToken(tampered, config, { nowMs, mode: 'online' });
  assert.equal(badTampered.allowed, false);
  assert.equal(badTampered.reason, 'invalid_signature');

  const otherWorkshop = normalizeLicenseConfig({ ...config, slug: 'otro-taller' });
  const badSlug = await verifyLicenseToken(activeToken, otherWorkshop, { nowMs, mode: 'online' });
  assert.equal(badSlug.allowed, false);
  assert.equal(badSlug.reason, 'mismatch');

  // 4. Gracia offline y protección contra atrasar reloj de Windows
  const threeDaysPastExpiry = Date.parse('2027-01-04T12:00:00Z');
  assert.equal((await verifyLicenseToken(activeToken, config, { nowMs: threeDaysPastExpiry, mode: 'online' })).allowed, false);
  assert.equal((await verifyLicenseToken(activeToken, config, { nowMs: threeDaysPastExpiry, mode: 'offline' })).allowed, true);

  const sixDaysPastExpiry = Date.parse('2027-01-07T12:00:00Z');
  assert.equal((await verifyLicenseToken(activeToken, config, { nowMs: sixDaysPastExpiry, mode: 'offline' })).allowed, false);

  // Si alguien atrasa el reloj a diciembre 2026 cuando el equipo ya había visto enero 7, sigue bloqueado
  const rolledBack = await verifyLicenseToken(activeToken, config, {
    nowMs: Date.parse('2026-12-22T12:00:00Z'),
    mode: 'offline',
    maxSeenMs: sixDaysPastExpiry,
  });
  assert.equal(rolledBack.allowed, false);
  assert.equal(rolledBack.reason, 'clock_rollback');

  // 5. Suspensión inmediata ignora gracia
  const suspendedToken = await signLicensePayload({
    ...activeToken.payload,
    status: 'suspended',
    supportMessage: 'Servicio pausado por renovación pendiente.',
  }, privateKey);
  const suspendedCheck = await verifyLicenseToken(suspendedToken, config, { nowMs, mode: 'offline' });
  assert.equal(suspendedCheck.allowed, false);
  assert.equal(suspendedCheck.reason, 'suspended');
  assert.equal(suspendedCheck.message, 'Servicio pausado por renovación pendiente.');
});

test('Web E2E: invisible cuando está activa, pantalla limpia al suspender y reactivación en 1 clic', { timeout: 120_000 }, async (t) => {
  const { privateKey, publicKey } = await generateEd25519Pair();
  let currentToken = await signLicensePayload({
    v: 1,
    slug: 'taller-demo',
    status: 'active',
    expiresAt: '2027-12-31T23:59:59-04:00',
    graceDays: 5,
    issuedAt: new Date().toISOString(),
    supportMessage: 'Servicio pausado por mantenimiento.',
    supportContact: 'Soporte · 809-555-1234',
  }, privateKey);

  // Servidor central de licencias simulado
  const licenseServer = createServer((req, res) => {
    if (req.url === '/v1/license/taller-demo') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(currentToken));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => licenseServer.listen(0, '127.0.0.1', resolve));
  const licenseEndpoint = `http://127.0.0.1:${licenseServer.address().port}/v1/license/taller-demo`;

  let db, admin, pool, server, browser;
  t.after(async () => {
    try { await browser?.close(); } finally {
      try {
        await Promise.all([
          server?.listening ? new Promise(r => server.close(r)) : Promise.resolve(),
          licenseServer.listening ? new Promise(r => licenseServer.close(r)) : Promise.resolve(),
        ]);
      } finally {
        try { await Promise.all([pool?.end(), admin?.end()]); } finally {
          await db?.stop();
        }
      }
    }
  });

  db = await temporaryPostgres();
  admin = new pg.Pool({ connectionString: db.connectionString });
  await migrateDatabase(admin);
  pool = new pg.Pool({ connectionString: db.connectionString, options: '-c role=pos_app' });

  const licenseGuard = createLicenseGuard({
    enabled: true,
    slug: 'taller-demo',
    endpoint: licenseEndpoint,
    publicKey,
  }, { cacheTtlMs: 0 });

  server = await createApp(pool, {
    assetsDirectory: pathToFileURL(path.resolve('dist/operational') + path.sep),
    hosting: hostingConfig({}),
    databaseLabel: 'Supabase - Taller Demo',
    licenseGuard,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1366, height: 820 }, locale: 'es-DO' });
  const page = await context.newPage();

  // 1. Con licencia activa: POS funciona normal y es 100% invisible
  await page.goto(`${origin}/ventas`, { waitUntil: 'networkidle' });
  await page.locator('[data-sale-search]').waitFor();
  const visibleText = await page.locator('body').innerText();
  assert.doesNotMatch(visibleText, /licencia|suscripci[oó]n|temporalmente pausado/i, 'No debe mostrar ningún texto de licencia mientras esté activa');

  // 1b. Un cliente Windows viejo sin cabecera X-Felix-App-Version recibe 426 (Actualización requerida)
  const legacySyncRes = await fetch(`${origin}/api/sync/bootstrap`);
  assert.equal(legacySyncRes.status, 426);

  // 2. Suspender licencia en el servidor central y recargar
  currentToken = await signLicensePayload({
    ...currentToken.payload,
    status: 'suspended',
    issuedAt: new Date().toISOString(),
  }, privateKey);
  await page.reload({ waitUntil: 'networkidle' });
  await page.getByRole('heading', { name: 'Servicio temporalmente pausado' }).waitFor();
  const pausedText = await page.locator('body').innerText();
  assert.match(pausedText, /Servicio pausado por mantenimiento/);
  assert.match(pausedText, /Soporte · 809-555-1234/);

  // 3. Reactivar licencia y presionar "Verificar acceso"
  currentToken = await signLicensePayload({
    ...currentToken.payload,
    status: 'active',
    issuedAt: new Date().toISOString(),
  }, privateKey);
  await page.getByRole('button', { name: 'Verificar acceso' }).click();
  await page.locator('[data-sale-search]').waitFor();
});

test('Windows Desktop offline conserva el pase firmado en SQLite, bloquea si expira/suspende y se reactiva al verificar', { timeout: 120_000 }, async (t) => {
  const { privateKey, publicKey } = await generateEd25519Pair();
  let fakeNowMs = Date.parse('2026-12-21T16:00:00Z');
  let remoteOnline = true;
  let currentToken = await signLicensePayload({
    v: 1,
    slug: 'taller-demo',
    status: 'active',
    expiresAt: '2026-12-31T23:59:59-04:00',
    graceDays: 3,
    issuedAt: '2026-12-21T15:00:00Z',
    supportMessage: 'Renovación requerida para continuar.',
    supportContact: '809-555-9999',
  }, privateKey);

  const licenseFetcher = async () => {
    if (!remoteOnline) throw new Error('offline');
    return new Response(JSON.stringify(currentToken), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const dir = await mkdtemp(path.join(tmpdir(), 'felix-license-desktop-'));
  const db = await temporaryPostgres();
  const cloud = new pg.Pool({ connectionString: db.connectionString });
  let engine, server;
  t.after(async () => {
    if (server?.listening) await new Promise(r => server.close(r));
    await engine?.close();
    await cloud.end();
    await db.stop();
    await rm(dir, { recursive: true, force: true });
  });
  await migrateDatabase(cloud);

  const ledger = new DesktopLedger(dir);
  engine = new DesktopEngine(ledger);
  const bootstrap = await readSyncBootstrap(cloud, 'Prueba');
  await engine.adopt(bootstrap);

  // Crear sesión local simulada (dueño autenticado)
  const { passwordRecord, tokenHash } = await import('../src/desktop/credentials.js');
  const sessionToken = 'test-desktop-session-token';
  const actorId = '00000000-0000-4000-8000-000000000001';
  ledger.set('profile', {
    id: actorId,
    username: 'dueno',
    name: 'dueno',
    role: 'dueno',
    generation: 'gen-1',
    ...passwordRecord('123456'),
    onlineAt: Date.now(),
    allowOffline: true,
  });
  ledger.database.prepare('INSERT INTO sessions VALUES(?,?,?)').run(tokenHash(sessionToken), actorId, Date.now() + 86400000);

  const fakeRemote = {
    cookie: null,
    clear() {},
    async request(reqPath, options) {
      if (!remoteOnline) throw Object.assign(new Error('Sin conexión'), { status: 503 });
      if (reqPath === '/api/account') return { id: actorId, username: 'dueno', role: 'dueno' };
      if (reqPath === '/api/sync/bootstrap') return readSyncBootstrap(cloud, 'Prueba');
      if (reqPath === '/api/sync/operations') return writeSyncOperation(cloud, options.body, 'Prueba', { id: actorId, name: 'dueno' });
      if (reqPath === '/api/license/token') return { enabled: true, token: currentToken };
      throw Object.assign(new Error('Not found'), { status: 404 });
    },
  };

  server = desktopServer(engine, fakeRemote, path.resolve('dist/operational'), null, {
    license: {
      enabled: true,
      slug: 'taller-demo',
      endpoint: 'https://pos-licencias.example.workers.dev/v1/license/taller-demo',
      publicKey,
    },
    licenseFetcher,
    licenseNow: () => fakeNowMs,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const req = (reqPath, { method = 'GET', body } = {}) => fetch(origin + reqPath, {
    method,
    headers: {
      Cookie: `felix-desktop=${sessionToken}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json', Origin: origin } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  // 1. Online inicial descarga pase firmado y permite leer /api/state
  const res1 = await req('/api/state');
  assert.equal(res1.status, 200);
  assert.ok(ledger.get('licenseToken')?.signature, 'Debe guardar el pase firmado en SQLite');

  // 2. Desconectado de internet dentro de fecha + gracia (2027-01-02): sigue funcionando offline
  remoteOnline = false;
  fakeNowMs = Date.parse('2027-01-02T12:00:00Z');
  assert.equal((await req('/api/state')).status, 200);

  // 3. Desconectado de internet pasando fecha + gracia (2027-01-06): bloquea con 402 LICENSE_PAUSED
  fakeNowMs = Date.parse('2027-01-06T12:00:00Z');
  const expiredRes = await req('/api/state');
  assert.equal(expiredRes.status, 402);
  const expiredBody = await expiredRes.json();
  assert.equal(expiredBody.code, 'LICENSE_PAUSED');
  assert.equal(expiredBody.license?.contact, '809-555-9999');

  // 4. Intentar atrasar reloj de Windows de vuelta a diciembre 2026 sigue bloqueado
  fakeNowMs = Date.parse('2026-12-22T12:00:00Z');
  assert.equal((await req('/api/state')).status, 402);

  // 5. Reconectar con licencia renovada y verificar acceso desbloquea y sincroniza de inmediato a 'online'
  remoteOnline = true;
  ledger.set('remoteCookie', 'test-protected-cookie');
  fakeNowMs = Date.parse('2027-01-06T13:00:00Z');
  currentToken = await signLicensePayload({
    ...currentToken.payload,
    expiresAt: '2027-02-28T23:59:59-04:00',
    issuedAt: '2027-01-06T12:30:00Z',
  }, privateKey);
  const checkRes = await req('/api/desktop/license/check', { method: 'POST', body: {} });
  assert.equal(checkRes.status, 200);
  const checkJson = await checkRes.json();
  assert.equal(checkJson.paused, false);
  assert.equal(checkJson.status?.connection, 'online', 'Al reactivar licencia debe sincronizar de inmediato y quedar Al día');
  assert.equal((await req('/api/state')).status, 200);
});

test('Panel /admin del Worker central autentica con cookie segura, firma Ed25519 y rechaza Repuestos Félix', async () => {
  const { default: licenseWorker } = await import('../license-server/worker.js');
  const { privateKey, publicKey } = await generateEd25519Pair();
  const store = new Map();
  const env = {
    ADMIN_PASSWORD: 'MiClaveSegura2027!',
    ADMIN_SESSION_SECRET: 'secreto-sesion-prueba-32-bytes-ok',
    LICENSE_PRIVATE_KEY: privateKey,
    LICENSES: {
      async get(k) { return store.get(k) ?? null; },
      async put(k, v) { store.set(k, v); },
      async list({ prefix = '' } = {}) {
        return { keys: [...store.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })) };
      },
    },
  };
  const base = 'https://pos-licencias.example.workers.dev';

  // 1. HTML y JS del panel cargan, pero API requiere sesión
  assert.equal((await licenseWorker.fetch(new Request(`${base}/admin`), env)).status, 200);
  assert.equal((await licenseWorker.fetch(new Request(`${base}/admin/app.js`), env)).status, 200);
  assert.equal((await licenseWorker.fetch(new Request(`${base}/admin/api/licenses`), env)).status, 401);

  // 2. Contraseña incorrecta devuelve 401
  const badLogin = await licenseWorker.fetch(new Request(`${base}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ password: 'wrong' }),
  }), env);
  assert.equal(badLogin.status, 401);

  // 3. Contraseña correcta emite cookie HttpOnly + Secure + SameSite=Strict
  const goodLogin = await licenseWorker.fetch(new Request(`${base}/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ password: env.ADMIN_PASSWORD }),
  }), env);
  assert.equal(goodLogin.status, 200);
  const setCookie = goodLogin.headers.get('set-cookie') || '';
  assert.match(setCookie, /pos_lic_admin=[^;]+/);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  const cookiePair = setCookie.split(';')[0];

  // 4. Rechaza Repuestos Félix siempre
  const felixAttempt = await licenseWorker.fetch(new Request(`${base}/admin/api/licenses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookiePair },
    body: JSON.stringify({ slug: 'repuestos-felix', status: 'suspended', hasta: '2027-02-28', graceDays: 5 }),
  }), env);
  assert.equal(felixAttempt.status, 400);

  // 5. Activa gordo-r indefinidamente desde el panel y el token firmado verifica con la llave pública
  const saveRes = await licenseWorker.fetch(new Request(`${base}/admin/api/licenses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookiePair },
    body: JSON.stringify({ slug: 'gordo-r', status: 'active', indefinite: true, supportContact: '809-555-0000' }),
  }), env);
  assert.equal(saveRes.status, 200);

  const pubRes = await licenseWorker.fetch(new Request(`${base}/v1/license/gordo-r`), env);
  assert.equal(pubRes.status, 200);
  const signedToken = await pubRes.json();
  assert.match(signedToken.payload.expiresAt, /^2099-12-31/);
  const verified = await verifyLicenseToken(signedToken, {
    enabled: true,
    slug: 'gordo-r',
    endpoint: `${base}/v1/license/gordo-r`,
    publicKey,
  }, { nowMs: Date.parse('2035-06-15T18:00:00Z'), mode: 'online' });
  assert.equal(verified.allowed, true);
  assert.equal(verified.validSignature, true);

  // 6. Listado del panel muestra gordo-r
  const listRes = await licenseWorker.fetch(new Request(`${base}/admin/api/licenses`, {
    headers: { Cookie: cookiePair },
  }), env);
  assert.equal(listRes.status, 200);
  const listData = await listRes.json();
  assert.equal(listData.licenses.length, 1);
  assert.equal(listData.licenses[0].slug, 'gordo-r');
  assert.equal(listData.licenses[0].payload.status, 'active');
});
