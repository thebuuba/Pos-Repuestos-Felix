import { copyFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  DEFAULT_LICENSE_PAUSED_MESSAGE,
  fetchSignedLicenseToken,
  signLicensePayload,
  verifyLicenseToken,
} from '../src/license.js';
import { DEFAULT_CLIENT_SLUG } from './client-profile.mjs';

const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));
const TAURI_DIR = join(homedir(), '.tauri');
const MASTER_KEY_PATH = join(TAURI_DIR, 'license-master.key');
const MASTER_PUB_PATH = join(TAURI_DIR, 'license-master.key.pub');
const SERVER_CONFIG_PATH = join(ROOT, 'clients', '.license-server.json');
const LICENSE_WRANGLER_PATH = join(ROOT, 'license-server', 'wrangler.jsonc');
const ONEDRIVE_BACKUP_DIR = [
  join(homedir(), 'OneDrive', 'Documentos', 'Respaldo-Privado-POS'),
  join(homedir(), 'Library', 'CloudStorage', 'OneDrive-Personal', 'Documentos', 'Respaldo-Privado-POS'),
  join(homedir(), 'Library', 'CloudStorage', 'OneDrive-Personal', 'Documents', 'Respaldo-Privado-POS'),
].find(candidate => existsSync(candidate)) || join(homedir(), 'OneDrive', 'Documentos', 'Respaldo-Privado-POS');
const DEFAULT_ADMIN_ACCOUNT_ID = '386205735992323ba10df4a616176353';
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const INDEFINITE_DATE = '2099-12-31';
const isIndefiniteIso = iso => typeof iso === 'string' && iso.slice(0, 4) >= '2099';

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq > 0) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith('--')) {
          flags[token.slice(2)] = next;
          i++;
        } else {
          flags[token.slice(2)] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function assertTargetSlug(slug) {
  const clean = String(slug || '').trim().toLowerCase();
  if (!SLUG_RE.test(clean)) {
    throw new Error(`Slug inválido («${slug || ''}»). Ejemplo: gordo-r`);
  }
  if (clean === DEFAULT_CLIENT_SLUG) {
    throw new Error('Repuestos Félix está excluido permanentemente del sistema de licencias.');
  }
  return clean;
}

function runWrangler(args, { cwd = ROOT, capture = false } = {}) {
  const require = createRequire(import.meta.url);
  const wranglerBin = join(dirname(require.resolve('wrangler/package.json')), 'bin/wrangler.js');
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [wranglerBin, ...args], {
      cwd,
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    if (capture) {
      child.stdout.on('data', chunk => { stdout += chunk.toString(); });
      child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    }
    child.once('error', reject);
    child.once('exit', code => {
      if (code === 0) done({ stdout, stderr });
      else reject(new Error(stderr.trim() || stdout.trim() || `Wrangler terminó con código ${code}.`));
    });
  });
}

async function mirrorToPrivateBackup(srcPath, relativeTarget) {
  if (!existsSync(ONEDRIVE_BACKUP_DIR)) return;
  try {
    const dst = join(ONEDRIVE_BACKUP_DIR, relativeTarget);
    await mkdir(dirname(dst), { recursive: true });
    await copyFile(srcPath, dst);
  } catch { /* best-effort mirror */ }
}

async function ensureMasterKeys() {
  if (existsSync(MASTER_KEY_PATH) && existsSync(MASTER_PUB_PATH)) {
    return {
      created: false,
      privateKey: (await readFile(MASTER_KEY_PATH, 'utf8')).trim(),
      publicKey: (await readFile(MASTER_PUB_PATH, 'utf8')).trim(),
    };
  }
  await mkdir(TAURI_DIR, { recursive: true });
  const pair = await globalThis.crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pkcs8 = Buffer.from(await globalThis.crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64');
  const spki = Buffer.from(await globalThis.crypto.subtle.exportKey('spki', pair.publicKey)).toString('base64');
  await writeFile(MASTER_KEY_PATH, pkcs8 + '\n', { mode: 0o600 });
  await writeFile(MASTER_PUB_PATH, spki + '\n', 'utf8');
  await mirrorToPrivateBackup(MASTER_KEY_PATH, join('tauri-llaves', 'license-master.key'));
  await mirrorToPrivateBackup(MASTER_PUB_PATH, join('tauri-llaves', 'license-master.key.pub'));
  return { created: true, privateKey: pkcs8, publicKey: spki };
}

async function readServerConfig() {
  if (!existsSync(SERVER_CONFIG_PATH)) {
    throw new Error('Falta configurar el servidor central de licencias. Ejecuta primero: pnpm licencia deploy-server');
  }
  return JSON.parse(await readFile(SERVER_CONFIG_PATH, 'utf8'));
}

async function cmdInit() {
  const keys = await ensureMasterKeys();
  console.log(keys.created ? 'Llave maestra Ed25519 creada.' : 'La llave maestra Ed25519 ya existía y se conserva intacta.');
  console.log(`Privada: ${MASTER_KEY_PATH}`);
  console.log(`Pública: ${MASTER_PUB_PATH}`);
  if (existsSync(ONEDRIVE_BACKUP_DIR)) {
    await mirrorToPrivateBackup(MASTER_KEY_PATH, join('tauri-llaves', 'license-master.key'));
    await mirrorToPrivateBackup(MASTER_PUB_PATH, join('tauri-llaves', 'license-master.key.pub'));
    console.log(`Respaldo actualizado en: ${join(ONEDRIVE_BACKUP_DIR, 'tauri-llaves')}`);
  }
}

async function cmdDeployServer(flags) {
  await ensureMasterKeys();
  const accountId = String(flags.account || DEFAULT_ADMIN_ACCOUNT_ID).trim();
  const workerName = String(flags.name || 'pos-licencias').trim();
  const kvTitle = String(flags['kv-title'] || 'POS_LICENSES').trim();
  if (!/^[a-f0-9]{32}$/i.test(accountId)) {
    throw new Error(`Account ID de Cloudflare inválido: ${accountId}`);
  }

  let kvNamespaceId = typeof flags['kv-id'] === 'string' ? flags['kv-id'].trim() : '';
  if (!kvNamespaceId && existsSync(SERVER_CONFIG_PATH)) {
    const existing = JSON.parse(await readFile(SERVER_CONFIG_PATH, 'utf8'));
    if (existing.accountId === accountId && existing.kvNamespaceId) {
      kvNamespaceId = existing.kvNamespaceId;
    }
  }
  if (!kvNamespaceId) {
    // Listar namespaces KV existentes para evitar duplicados
    const listed = await runWrangler(['kv', 'namespace', 'list'], { cwd: ROOT, capture: true }).catch(() => ({ stdout: '[]' }));
    let namespaces = [];
    try {
      const jsonMatch = listed.stdout.match(/\[[\s\S]*\]/);
      if (jsonMatch) namespaces = JSON.parse(jsonMatch[0]);
    } catch { namespaces = []; }
    const found = namespaces.find(item => item?.title === kvTitle || item?.title?.endsWith(`-${kvTitle}`));
    if (found?.id) {
      kvNamespaceId = found.id;
    } else {
      const created = await runWrangler(['kv', 'namespace', 'create', kvTitle], { cwd: ROOT, capture: true });
      const idMatch = created.stdout.match(/"id"\s*:\s*"([a-f0-9]{32})"/i) || created.stdout.match(/id\s*=\s*"([a-f0-9]{32})"/i);
      if (!idMatch) throw new Error(`No se pudo leer el ID del KV creado:\n${created.stdout}`);
      kvNamespaceId = idMatch[1];
    }
  }

  const wranglerConfig = {
    $schema: '../node_modules/wrangler/config-schema.json',
    name: workerName,
    account_id: accountId,
    main: 'worker.js',
    compatibility_date: '2026-04-01',
    workers_dev: true,
    kv_namespaces: [
      {
        binding: 'LICENSES',
        id: kvNamespaceId,
      },
    ],
  };
  await writeFile(LICENSE_WRANGLER_PATH, JSON.stringify(wranglerConfig, null, 2) + '\n', 'utf8');

  const deployed = await runWrangler(['deploy', '--config', LICENSE_WRANGLER_PATH], { cwd: join(ROOT, 'license-server'), capture: true });
  process.stdout.write(deployed.stdout);
  const urlMatch = deployed.stdout.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i);
  if (!urlMatch) {
    throw new Error('No se detectó la URL pública del Worker de licencias tras el despliegue.');
  }
  const baseUrl = urlMatch[0].replace(/\/+$/, '');
  const saved = {
    accountId,
    workerName,
    kvNamespaceId,
    baseUrl,
    updatedAt: new Date().toISOString(),
  };
  await mkdir(dirname(SERVER_CONFIG_PATH), { recursive: true });
  await writeFile(SERVER_CONFIG_PATH, JSON.stringify(saved, null, 2) + '\n', 'utf8');
  await mirrorToPrivateBackup(SERVER_CONFIG_PATH, 'license-server.json');
  console.log(`\nServidor central de licencias activo: ${baseUrl}`);
  console.log(`Configuración guardada en: ${SERVER_CONFIG_PATH}`);
}

function parseExpiresAt(hasta) {
  if (!hasta || hasta === true || hasta === 'indefinido' || hasta === 'indefinite') {
    return `${INDEFINITE_DATE}T23:59:59-04:00`;
  }
  if (typeof hasta !== 'string' || !DATE_RE.test(hasta.trim())) {
    throw new Error('Fecha inválida. Usa --hasta YYYY-MM-DD (o omítelo para activar indefinidamente).');
  }
  const iso = `${hasta.trim()}T23:59:59-04:00`;
  if (!Number.isFinite(Date.parse(iso))) {
    throw new Error(`Fecha inválida: ${hasta}`);
  }
  return iso;
}

async function uploadSignedToken(serverConfig, slug, signedToken) {
  const tempDir = join(ROOT, 'supabase', '.temp');
  await mkdir(tempDir, { recursive: true });
  const tempFile = join(tempDir, `license-${slug}-${randomUUID()}.json`);
  try {
    await writeFile(tempFile, JSON.stringify(signedToken, null, 2) + '\n', { mode: 0o600 });
    await runWrangler([
      'kv', 'key', 'put',
      `license:${slug}`,
      '--namespace-id', serverConfig.kvNamespaceId,
      '--path', tempFile,
      '--remote',
    ], { cwd: join(ROOT, 'license-server') });
  } finally {
    await unlink(tempFile).catch(() => {});
  }
}

async function syncClientProfileLicense(slug, serverConfig, publicKey, forceConfigure) {
  const profilePath = join(ROOT, 'clients', slug, 'profile.json');
  if (!existsSync(profilePath)) return false;
  const profile = JSON.parse(await readFile(profilePath, 'utf8'));
  const endpoint = `${serverConfig.baseUrl}/v1/license/${slug}`;
  if (!forceConfigure && profile.license?.enabled === true && profile.license?.endpoint === endpoint && profile.license?.publicKey === publicKey) {
    return false;
  }
  if (!forceConfigure && profile.license?.enabled !== true) {
    return false;
  }
  profile.license = {
    enabled: true,
    endpoint,
    publicKey,
  };
  await writeFile(profilePath, JSON.stringify(profile, null, 2) + '\n', 'utf8');
  await mirrorToPrivateBackup(profilePath, join('clientes', slug, 'profile.json'));
  return true;
}

async function cmdSetLicense(slugArg, status, flags) {
  const slug = assertTargetSlug(slugArg);
  const keys = await ensureMasterKeys();
  const serverConfig = await readServerConfig();
  const expiresAt = status === 'active'
    ? parseExpiresAt(flags.hasta)
    : (typeof flags.hasta === 'string' && DATE_RE.test(flags.hasta.trim())
        ? parseExpiresAt(flags.hasta)
        : new Date().toISOString());
  const graceDays = flags.gracia !== undefined ? Number(flags.gracia) : 5;
  if (!Number.isInteger(graceDays) || graceDays < 0 || graceDays > 90) {
    throw new Error('Los días de gracia (--gracia) deben ser un entero entre 0 y 90.');
  }
  const supportMessage = typeof flags.mensaje === 'string' && flags.mensaje.trim()
    ? flags.mensaje.trim()
    : DEFAULT_LICENSE_PAUSED_MESSAGE;
  const supportContact = typeof flags.contacto === 'string' ? flags.contacto.trim() : '';

  const signed = await signLicensePayload({
    v: 1,
    slug,
    status,
    expiresAt,
    graceDays,
    issuedAt: new Date().toISOString(),
    supportMessage,
    supportContact,
  }, keys.privateKey);

  await uploadSignedToken(serverConfig, slug, signed);
  const updatedProfile = await syncClientProfileLicense(slug, serverConfig, keys.publicKey, Boolean(flags.configurar));

  console.log(`\nLicencia actualizada para «${slug}»:`);
  console.log(`  Estado:   ${status === 'active' ? 'ACTIVA' : 'PAUSADA / SUSPENDIDA'}`);
  if (status === 'active') {
    console.log(`  Vence:    ${isIndefiniteIso(expiresAt) ? 'Sin vencimiento (indefinido)' : `${expiresAt} (gracia offline: ${graceDays} días)`}`);
  }
  console.log(`  Endpoint: ${serverConfig.baseUrl}/v1/license/${slug}`);
  if (updatedProfile) {
    console.log(`  Perfil:   clients/${slug}/profile.json actualizado (recuerda re-desplegar su Worker y Windows si aún no tenía licencia habilitada).`);
  }
}

async function cmdInspect(slugArg) {
  const slug = assertTargetSlug(slugArg);
  const keys = await ensureMasterKeys();
  const serverConfig = await readServerConfig();
  const endpoint = `${serverConfig.baseUrl}/v1/license/${slug}`;
  const token = await fetchSignedLicenseToken(endpoint);
  const verifiedOnline = await verifyLicenseToken(token, {
    enabled: true,
    slug,
    endpoint,
    publicKey: keys.publicKey,
  }, { mode: 'online' });
  const verifiedOffline = await verifyLicenseToken(token, {
    enabled: true,
    slug,
    endpoint,
    publicKey: keys.publicKey,
  }, { mode: 'offline' });

  console.log(`Taller:          ${slug}`);
  console.log(`Firma Ed25519:   ${verifiedOnline.validSignature ? 'VÁLIDA' : 'INVÁLIDA'}`);
  console.log(`Estado payload:  ${token?.payload?.status || 'desconocido'}`);
  console.log(`Vence:           ${isIndefiniteIso(token?.payload?.expiresAt) ? 'Sin vencimiento (indefinido)' : (token?.payload?.expiresAt || '-')}`);
  console.log(`Gracia offline:  ${token?.payload?.graceDays ?? '-'} días`);
  console.log(`Emitida:         ${token?.payload?.issuedAt || '-'}`);
  console.log(`Web permitida:   ${verifiedOnline.allowed ? 'SÍ' : `NO (${verifiedOnline.reason})`}`);
  console.log(`Win offline:     ${verifiedOffline.allowed ? 'SÍ' : `NO (${verifiedOffline.reason})`}`);
  if (token?.payload?.supportContact) {
    console.log(`Contacto:        ${token.payload.supportContact}`);
  }
}

async function cmdConfigureAdmin(passwordArg) {
  const keys = await ensureMasterKeys();
  const serverConfig = await readServerConfig();
  if (!existsSync(LICENSE_WRANGLER_PATH)) {
    throw new Error('Falta license-server/wrangler.jsonc. Ejecuta primero: pnpm licencia deploy-server');
  }
  let adminPassword = typeof passwordArg === 'string' && passwordArg.trim() ? passwordArg.trim() : '';
  const generated = !adminPassword;
  if (!adminPassword) {
    const raw = randomBytes(9).toString('hex').toUpperCase();
    adminPassword = `POS-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
  }
  if (adminPassword.length < 8) {
    throw new Error('La contraseña de administrador debe tener al menos 8 caracteres.');
  }
  const sessionSecret = randomBytes(32).toString('base64url');
  const tempDir = join(ROOT, 'supabase', '.temp');
  await mkdir(tempDir, { recursive: true });
  const secretFile = join(tempDir, `license-admin-secrets-${randomUUID()}.json`);
  try {
    await writeFile(secretFile, JSON.stringify({
      ADMIN_PASSWORD: adminPassword,
      ADMIN_SESSION_SECRET: sessionSecret,
      LICENSE_PRIVATE_KEY: keys.privateKey,
    }), { mode: 0o600, flag: 'wx' });
    await runWrangler(['secret', 'bulk', secretFile, '--config', LICENSE_WRANGLER_PATH], {
      cwd: join(ROOT, 'license-server'),
    });
  } finally {
    await unlink(secretFile).catch(() => {});
  }
  if (existsSync(ONEDRIVE_BACKUP_DIR)) {
    const notePath = join(ONEDRIVE_BACKUP_DIR, 'panel-licencias-admin.txt');
    const content = [
      'PANEL PRIVADO DE LICENCIAS (NO COMPARTIR NI SUBIR A GIT)',
      `URL: ${serverConfig.baseUrl}/admin`,
      `Contraseña de administrador: ${adminPassword}`,
      `Actualizado: ${new Date().toISOString()}`,
    ].join('\n') + '\n';
    await writeFile(notePath, content, 'utf8');
  }
  console.log(`\nPanel /admin configurado en: ${serverConfig.baseUrl}/admin`);
  if (generated) {
    console.log('Contraseña de administrador generada y guardada en tu respaldo privado.');
  } else {
    console.log('Contraseña de administrador actualizada.');
  }
  if (existsSync(ONEDRIVE_BACKUP_DIR)) {
    console.log(`Archivo privado: ${join(ONEDRIVE_BACKUP_DIR, 'panel-licencias-admin.txt')}`);
  }
}

function usage() {
  console.log(`Uso:
  pnpm licencia init
  pnpm licencia deploy-server [--account <id>]
  pnpm licencia admin-clave [nueva-clave]
  pnpm licencia activar <slug> [--hasta YYYY-MM-DD] [--gracia 5] [--contacto "..."] [--mensaje "..."] [--configurar]
  pnpm licencia reanudar <slug>
  pnpm licencia suspender <slug> [--mensaje "..."] [--contacto "..."]
  pnpm licencia ver <slug>

Nota: Repuestos Félix está excluido permanentemente de las licencias.`);
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = (positionals[0] || '').toLowerCase();
  if (!cmd || cmd === 'help' || flags.help) {
    usage();
    return;
  }
  if (cmd === 'init') return cmdInit();
  if (cmd === 'deploy-server') return cmdDeployServer(flags);
  if (cmd === 'admin-clave' || cmd === 'admin') return cmdConfigureAdmin(positionals[1]);
  if (cmd === 'activar' || cmd === 'reanudar' || cmd === 'set') return cmdSetLicense(positionals[1], 'active', flags);
  if (cmd === 'suspender' || cmd === 'pausar') return cmdSetLicense(positionals[1], 'suspended', flags);
  if (cmd === 'ver' || cmd === 'status') return cmdInspect(positionals[1]);
  throw new Error(`Subcomando desconocido: ${cmd}`);
}

main().catch(err => {
  console.error(err.message || err);
  process.exitCode = 1;
});
