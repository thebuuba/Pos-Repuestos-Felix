import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createMacosSecrets, platformSecrets, macosSecrets } from '../src/desktop/credentials.js';
import { startDesktop } from '../src/desktop/main.js';
import { memoryPool } from '../src/desktop/memory-pool.js';
import { handleRequest } from '../src/http/app.js';
import { hostingConfig } from '../src/hosting.js';
import { migrateDatabase } from '../src/db/migrations.js';
import { readSnapshot } from '../src/pos/store.js';
import { testAuthService } from './fixtures/supabase-auth.js';
import { buildMacosPayload, verifyMacosPayload } from '../scripts/build-macos.mjs';
import { mergeLatestManifest, mergeSha256Text } from '../scripts/release-manifest.mjs';

const isMac = process.platform === 'darwin';

test('macosSecrets protege y desprotege credenciales con Llavero + AES-256-GCM y rechaza alteraciones', { skip: !isMac, timeout: 20_000 }, async t => {
  assert.equal(platformSecrets, macosSecrets);
  const service = `com.repuestosfelix.pos.test-${randomUUID().slice(0, 12)}`;
  const account = 'test-key';
  t.after(() => {
    spawnSync('/usr/bin/security', ['delete-generic-password', '-s', service, '-a', account], { stdio: 'ignore' });
  });

  const secrets = createMacosSecrets({ service, account });
  const sample = '__Host-felix-session=token-sintetico-macos-12345';

  // Concurrent initial protect() calls must share one serialized Keychain creation cleanly.
  const [first, second] = await Promise.all([secrets.protect(sample), secrets.protect(sample)]);
  assert.match(first, /^v1:[^:]+:[^:]+:[^:]+$/);
  assert.match(second, /^v1:[^:]+:[^:]+:[^:]+$/);
  assert.notEqual(first, second, 'Cada cifrado debe usar un IV aleatorio distinto.');
  assert.equal(first.includes('token-sintetico'), false);

  assert.equal(await secrets.unprotect(first), sample);
  assert.equal(await secrets.unprotect(second), sample);

  // Drop in-memory cache to prove the key reloads directly from macOS Keychain.
  secrets.resetCache();
  assert.equal(await secrets.unprotect(first), sample);

  // Cross-instance concurrent creation against a fresh Keychain service must converge on one winning key
  // without overwriting or losing ciphertext from either caller.
  const raceService = `com.repuestosfelix.pos.race-${randomUUID().slice(0, 12)}`;
  t.after(() => {
    spawnSync('/usr/bin/security', ['delete-generic-password', '-s', raceService, '-a', account], { stdio: 'ignore' });
  });
  const instanceA = createMacosSecrets({ service: raceService, account });
  const instanceB = createMacosSecrets({ service: raceService, account });
  const [encA, encB] = await Promise.all([instanceA.protect('sesion-A'), instanceB.protect('sesion-B')]);
  instanceA.resetCache();
  instanceB.resetCache();
  assert.equal(await instanceB.unprotect(encA), 'sesion-A');
  assert.equal(await instanceA.unprotect(encB), 'sesion-B');

  // Tampering with ciphertext/tag must fail AES-GCM verification.
  const parts = first.split(':');
  const mutatedCipher = Buffer.from(parts[3], 'base64');
  mutatedCipher[0] ^= 0xff;
  const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:${mutatedCipher.toString('base64')}`;
  await assert.rejects(secrets.unprotect(tampered), /macOS no pudo abrir/);
  await assert.rejects(secrets.unprotect('formato-invalido'), /macOS no pudo abrir/);
});

test('buildMacosPayload empaqueta el runtime de macOS, arranca FELIX_READY y rechaza instancias duplicadas', { skip: !isMac, timeout: 45_000 }, async t => {
  const manifest = await buildMacosPayload({ client: 'repuestos-felix' });
  assert.equal(manifest.format, 'repuestos-felix-macos-payload-v1');
  assert.equal(manifest.client, 'repuestos-felix');
  assert.ok(manifest.files.some(file => file.path === 'runtime/node'));
  assert.ok(manifest.files.some(file => file.path === 'app/src/desktop/main.js'));
  await verifyMacosPayload();

  const payloadRoot = resolve('dist/macos-payload');
  const nodeBin = join(payloadRoot, 'runtime', 'node');
  const nodeInfo = await stat(nodeBin);
  assert.ok((nodeInfo.mode & 0o111) !== 0, 'runtime/node debe ser ejecutable');

  const dataDir = await mkdtemp(join(tmpdir(), 'felix-macos-runtime-'));
  let child;
  t.after(async () => {
    if (child && child.exitCode === null) {
      child.stdin?.end();
      await new Promise(done => {
        const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} done(); }, 5000);
        child.once('exit', () => { clearTimeout(timer); done(); });
      });
    }
    await rm(dataDir, { recursive: true, force: true });
  });

  const launch = () => spawn(
    nodeBin,
    [join(payloadRoot, 'app', 'src', 'desktop', 'main.js'), '--data-dir', dataDir, '--assets', join(payloadRoot, 'app', 'assets')],
    { cwd: join(payloadRoot, 'app'), stdio: ['pipe', 'pipe', 'pipe'] },
  );

  child = launch();
  const readyLine = await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error('Tiempo agotado esperando FELIX_READY')), 20_000);
    const rl = createInterface({ input: child.stdout });
    rl.on('line', line => {
      if (line.startsWith('FELIX_READY=')) {
        clearTimeout(timer);
        rl.close();
        resolveReady(line);
      } else if (line.startsWith('FELIX_ERROR=')) {
        clearTimeout(timer);
        rl.close();
        rejectReady(new Error(line));
      }
    });
    child.once('exit', code => {
      clearTimeout(timer);
      rejectReady(new Error(`El proceso salió antes de FELIX_READY (código ${code})`));
    });
  });

  const origin = readyLine.slice('FELIX_READY='.length).trim();
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);

  const desktopFlag = await fetch(origin + '/desktop.js');
  assert.equal(desktopFlag.status, 200);
  assert.equal(await desktopFlag.text(), 'window.__FELIX_DESKTOP__ = true;');
  assert.equal((await fetch(origin + '/api/state')).status, 401);

  // Launching a second packaged instance on the same dataDir must fail fast with FELIX_ERROR.
  const duplicate = launch();
  const duplicateOut = await new Promise(resolveDup => {
    let output = '';
    duplicate.stdout.setEncoding('utf8');
    duplicate.stdout.on('data', chunk => { output += chunk; });
    duplicate.once('exit', code => resolveDup({ code, output }));
  });
  assert.notEqual(duplicateOut.code, 0);
  assert.match(duplicateOut.output, /FELIX_ERROR=.*(?:acceso exclusivo|ya está abierto)/);

  // Closing stdin triggers clean shutdown (exit code 0).
  const exited = new Promise(resolveExit => child.once('exit', code => resolveExit(code)));
  child.stdin.end();
  assert.equal(await exited, 0);
});

test('gateway macOS envía Referrer-Policy same-origin, autentica con Keychain, opera offline, sincroniza con PostgreSQL y permite logout sin body', { skip: !isMac, timeout: 60_000 }, async t => {
  const service = `com.repuestosfelix.pos.sync-${randomUUID().slice(0, 12)}`;
  const secrets = createMacosSecrets({ service, account: 'sync-key' });
  const directory = await mkdtemp(join(tmpdir(), 'felix-macos-sync-'));
  const remoteOrigin = 'https://pos-macos-sync.example';
  const password = 'clave-navegador-sintetica-12345';
  let network = 'online';
  let pool, auth, app;

  t.after(async () => {
    await app?.stop().catch(() => {});
    await auth?.close().catch(() => {});
    await pool?.end().catch(() => {});
    spawnSync('/usr/bin/security', ['delete-generic-password', '-s', service, '-a', 'sync-key'], { stdio: 'ignore' });
    await rm(directory, { recursive: true, force: true });
  });

  pool = await memoryPool();
  await migrateDatabase(pool);
  auth = await testAuthService();
  const hosting = hostingConfig({ ...auth.env, PUBLIC_ORIGIN: remoteOrigin });

  app = await startDesktop({
    directory,
    assetsDirectory: resolve('dist/operational'),
    remoteOptions: {
      origin: remoteOrigin,
      secrets,
      fetcher: async (url, options) => {
        if (network === 'offline') throw new TypeError('Sin conexión sintética');
        return handleRequest(new Request(url, {
          ...options,
          headers: { ...options.headers, 'X-Forwarded-Proto': 'https' },
        }), {
          pool,
          hosting,
          databaseLabel: 'Prueba sync macOS',
          readAsset: () => { throw new Error('Solo API'); },
        });
      },
    },
  });

  // WKWebView requiere Referrer-Policy: same-origin para enviar Origin real en POST/PUT/DELETE.
  const loginPage = await fetch(app.origin + '/login');
  assert.equal(loginPage.status, 200);
  assert.equal(loginPage.headers.get('referrer-policy'), 'same-origin');

  // Autenticación remota -> guarda cookie protegida en Keychain + bootstrap PostgreSQL.
  const loginRes = await fetch(app.origin + '/login', {
    method: 'POST',
    headers: { Origin: app.origin, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
    body: JSON.stringify({ username: 'felix', password, remember: true }),
  });
  assert.equal(loginRes.status, 200);
  const desktopCookie = loginRes.headers.get('set-cookie').split(';')[0];
  const protectedCookie = app.engine.ledger.get('remoteCookie');
  assert.match(protectedCookie, /^v1:/);
  assert.match(await secrets.unprotect(protectedCookie), /^__Host-felix-session=/);

  const stateRes = await fetch(app.origin + '/api/state', { headers: { Cookie: desktopCookie } });
  assert.equal(stateRes.status, 200);
  const { databaseId } = await stateRes.json();

  // Escribir offline en SQLite/PGlite local y verificar que queda pendiente.
  network = 'offline';
  const createRes = await fetch(app.origin + '/api/productos', {
    method: 'POST',
    headers: {
      Origin: app.origin,
      Cookie: desktopCookie,
      'Content-Type': 'application/json',
      'Idempotency-Key': randomUUID(),
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify({
      databaseId,
      codigo: 'MAC-SYNC-001',
      nombre: 'Filtro sincronizado desde macOS',
      costo: '150.00',
      precio1: '250.00',
      precio2: '230.00',
      precio3: '210.00',
      stock: '8',
    }),
  });
  assert.equal(createRes.status, 200);
  assert.equal(app.engine.status().pending, 1);

  // Reconectar y sincronizar -> debe reflejarse en PostgreSQL remoto con 0 pendientes.
  network = 'online';
  const syncRes = await fetch(app.origin + '/api/desktop/sync', {
    method: 'POST',
    headers: { Origin: app.origin, Cookie: desktopCookie, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-origin' },
    body: '{}',
  });
  assert.equal(syncRes.status, 200);
  const syncStatus = await syncRes.json();
  assert.equal(syncStatus.connection, 'online');
  assert.equal(syncStatus.pending, 0);

  const remoteSnapshot = await readSnapshot(pool, 'Verificación remota');
  assert.ok(
    remoteSnapshot.state.productos.some(item => item.codigo === 'MAC-SYNC-001' && item.nombre === 'Filtro sincronizado desde macOS'),
    'El producto creado offline en macOS debe sincronizarse en PostgreSQL remoto.',
  );

  // POST /logout sin body ni Content-Type (tal como lo llama pos-client.js) debe cerrar sesión con 200.
  const logoutRes = await fetch(app.origin + '/logout', {
    method: 'POST',
    headers: { Origin: app.origin, Cookie: desktopCookie, 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(logoutRes.status, 200);
  assert.equal((await fetch(app.origin + '/api/state', { headers: { Cookie: desktopCookie } })).status, 401);
});

test('mergeLatestManifest y mergeSha256Text unifican Windows + macOS Intel + Apple Silicon sin mezclar versiones', () => {
  const win = {
    version: '1.2.84',
    notes: 'Windows',
    pub_date: '2026-12-25T19:00:00Z',
    platforms: {
      'windows-x86_64': { signature: 'sig-win', url: 'https://example.com/win.exe' },
    },
  };
  const macArm = {
    version: '1.2.84',
    notes: 'macOS arm64',
    pub_date: '2026-12-25T19:05:00Z',
    platforms: {
      'darwin-aarch64': { signature: 'sig-arm', url: 'https://example.com/arm.app.tar.gz' },
    },
  };
  const macX64 = {
    version: '1.2.84',
    notes: 'macOS x64',
    pub_date: '2026-12-25T19:06:00Z',
    platforms: {
      'darwin-x86_64': { signature: 'sig-x64', url: 'https://example.com/x64.app.tar.gz' },
    },
  };
  const merged = mergeLatestManifest(mergeLatestManifest(win, macArm), macX64);
  assert.deepEqual(Object.keys(merged.platforms), ['darwin-aarch64', 'darwin-x86_64', 'windows-x86_64']);
  assert.equal(merged.platforms['windows-x86_64'].signature, 'sig-win');
  assert.equal(merged.platforms['darwin-aarch64'].signature, 'sig-arm');
  assert.equal(merged.platforms['darwin-x86_64'].signature, 'sig-x64');

  // Distinta versión reinicia platforms para nunca mezclar firmas de versiones anteriores.
  const nextVer = mergeLatestManifest(merged, {
    version: '1.2.85',
    pub_date: '2026-12-26T00:00:00Z',
    platforms: { 'windows-x86_64': { signature: 'sig-85', url: 'https://example.com/85.exe' } },
  });
  assert.deepEqual(Object.keys(nextVer.platforms), ['windows-x86_64']);

  const sha = mergeSha256Text(
    `${'a'.repeat(64)}  Repuestos-Felix-1.2.84-windows-x64-setup.exe\n`,
    `${'b'.repeat(64)}  Repuestos-Felix-1.2.84-macos-x64.dmg\n${'c'.repeat(64)}  Repuestos-Felix-1.2.84-macos-arm64.dmg\n`,
  );
  assert.match(sha, /Repuestos-Felix-1\.2\.84-macos-arm64\.dmg/);
  assert.match(sha, /Repuestos-Felix-1\.2\.84-macos-x64\.dmg/);
  assert.match(sha, /Repuestos-Felix-1\.2\.84-windows-x64-setup\.exe/);
});
