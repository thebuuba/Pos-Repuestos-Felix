import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_CLIENT_SLUG = 'repuestos-felix';
const ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;

export function resolveClientSlug(argv = process.argv.slice(2), explicit = null) {
  if (explicit && typeof explicit === 'string') return explicit.trim().toLowerCase();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--client' && argv[i + 1]) return argv[i + 1].trim().toLowerCase();
    if (arg.startsWith('--client=')) return arg.slice('--client='.length).trim().toLowerCase();
  }
  if (process.env.POS_CLIENT && process.env.POS_CLIENT.trim()) {
    return process.env.POS_CLIENT.trim().toLowerCase();
  }
  return DEFAULT_CLIENT_SLUG;
}

export function expandHomePath(filePath) {
  if (!filePath || typeof filePath !== 'string') return '';
  if (filePath === '~') return homedir();
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return path.join(homedir(), filePath.slice(2));
  }
  return path.isAbsolute(filePath) ? filePath : path.resolve(ROOT, filePath);
}

export function splitBrandLogo(name) {
  const clean = String(name || '').trim();
  if (!clean) return { logoPrefix: 'POS', logoAccent: '' };
  const parts = clean.split(/\s+/);
  if (parts.length === 1) return { logoPrefix: '', logoAccent: parts[0] };
  return {
    logoPrefix: parts.slice(0, -1).join(' ') + ' ',
    logoAccent: parts[parts.length - 1],
  };
}

export function validateClientProfile(raw, slug) {
  if (!SLUG_RE.test(slug)) {
    throw new Error(`Slug de cliente inválido («${slug}»). Usa letras minúsculas, números y guiones (2–48 caracteres).`);
  }
  if (!raw || typeof raw !== 'object') {
    throw new Error(`El perfil del cliente «${slug}» está vacío o mal formado.`);
  }
  const brand = raw.brand || {};
  const worker = raw.worker || {};
  const windows = raw.windows || {};
  const name = String(brand.name || '').trim();
  if (!name) throw new Error(`Falta brand.name en clients/${slug}/profile.json.`);
  const shortName = String(brand.shortName || `${name} POS`).trim();
  const inferred = splitBrandLogo(name);
  const logoPrefix = brand.logoPrefix !== undefined ? String(brand.logoPrefix) : inferred.logoPrefix;
  const logoAccent = brand.logoAccent !== undefined ? String(brand.logoAccent) : inferred.logoAccent;
  const phone = String(brand.phone || '').trim();
  const description = String(brand.description || `Ventas, inventario, compras, caja y cuentas de ${name}.`).trim();
  const themeColor = /^#[0-9a-f]{6}$/i.test(String(brand.themeColor || '').trim())
    ? String(brand.themeColor).trim()
    : '#c3131f';

  const productName = String(windows.productName || name).trim();
  const windowTitle = String(windows.windowTitle || name).trim();
  const identifier = String(windows.identifier || `com.${slug.replace(/[^a-z0-9]/g, '')}.pos`).trim();
  if (!/^[a-z0-9.-]+$/i.test(identifier)) {
    throw new Error(`windows.identifier inválido en clients/${slug}/profile.json: ${identifier}`);
  }
  const startMenuFolder = String(windows.startMenuFolder || productName).trim();
  const dataFolder = String(windows.dataFolder || productName.replace(/[^a-zA-Z0-9_-]/g, '')).trim();
  if (!/^[a-zA-Z0-9_-]{2,64}$/.test(dataFolder)) {
    throw new Error(`windows.dataFolder debe usar solo letras, números, guiones o guion bajo: ${dataFolder}`);
  }
  const pipePrefix = String(windows.pipePrefix || slug).trim().toLowerCase();
  if (!/^[a-z0-9-]{2,48}$/.test(pipePrefix)) {
    throw new Error(`windows.pipePrefix inválido: ${pipePrefix}`);
  }
  const installerPrefix = String(windows.installerPrefix || productName.replace(/\s+/g, '-').replace(/[^a-zA-Z0-9._-]/g, '')).trim();

  const isDefault = slug === DEFAULT_CLIENT_SLUG;
  const rawLicense = raw.license && typeof raw.license === 'object' ? raw.license : {};
  // Repuestos Félix nunca activa bloqueo por licencia.
  const licenseEnabled = !isDefault && rawLicense.enabled === true;
  const license = licenseEnabled
    ? {
        enabled: true,
        slug,
        endpoint: String(rawLicense.endpoint || '').trim(),
        publicKey: String(rawLicense.publicKey || '').trim(),
      }
    : { enabled: false, slug, endpoint: '', publicKey: '' };

  return {
    slug,
    isDefault,
    clientDir: path.join(ROOT, 'clients', slug),
    brand: {
      name,
      shortName,
      logoPrefix,
      logoAccent,
      phone,
      description,
      themeColor,
    },
    worker: {
      name: String(worker.name || `${slug}-pos`).trim(),
      accountId: String(worker.accountId || '').trim(),
      hyperdriveId: String(worker.hyperdriveId || '').trim(),
      publicOrigin: String(worker.publicOrigin || '').trim(),
      databaseLabel: String(worker.databaseLabel || `Supabase - ${name}`).trim(),
      supabaseProjectRef: String(worker.supabaseProjectRef || '').trim(),
      envFile: String(worker.envFile || (slug === DEFAULT_CLIENT_SLUG ? '.env.supabase' : `clients/${slug}/.env.supabase`)).trim(),
      supabaseProfile: String(worker.supabaseProfile || slug).trim(),
    },
    windows: {
      productName,
      windowTitle,
      identifier,
      startMenuFolder,
      dataFolder,
      pipePrefix,
      installerPrefix,
      shortDescription: String(windows.shortDescription || `Punto de venta ${name}`).trim(),
      signingKeyPath: String(windows.signingKeyPath || `~/.tauri/${slug}.key`).trim(),
      signingPassPath: String(windows.signingPassPath || `~/.tauri/${slug}.pass`).trim(),
      updaterPubkey: String(windows.updaterPubkey || '').trim(),
      githubRepo: String(windows.githubRepo || '').trim(),
      releaseTagPrefix: String(windows.releaseTagPrefix || 'v').trim(),
      mandatoryUpdates: !isDefault && (windows.mandatoryUpdates === true || licenseEnabled),
    },
    license,
  };
}

export async function loadClientProfile(slugOrOptions = null) {
  const slug = typeof slugOrOptions === 'string'
    ? resolveClientSlug([], slugOrOptions)
    : resolveClientSlug(process.argv.slice(2), slugOrOptions?.client ?? null);
  const profilePath = path.join(ROOT, 'clients', slug, 'profile.json');
  if (!existsSync(profilePath)) {
    throw new Error(`No existe el perfil del taller «${slug}» en ${profilePath}. Créalo con: pnpm cliente:nuevo --slug ${slug} --name "Nombre del Taller"`);
  }
  const raw = JSON.parse(await readFile(profilePath, 'utf8'));
  return validateClientProfile(raw, slug);
}

export function clientIconPath(profile, filename) {
  const custom = path.join(profile.clientDir, 'icons', filename);
  return existsSync(custom) ? custom : null;
}
