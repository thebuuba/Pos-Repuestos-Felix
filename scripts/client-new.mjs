import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { splitBrandLogo, validateClientProfile } from './client-profile.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq > 0) {
      args[token.slice(2, eq)] = token.slice(eq + 1);
    } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
      args[token.slice(2)] = argv[++i];
    } else {
      args[token.slice(2)] = 'true';
    }
  }
  return args;
}

function toAsciiSlugPart(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim();
}

function toPascal(text) {
  return toAsciiSlugPart(text)
    .split(/\s+/)
    .filter(Boolean)
    .map(w => w[0].toUpperCase() + w.slice(1).toLowerCase())
    .join('');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const slug = String(args.slug || '').trim().toLowerCase();
  const name = String(args.name || '').trim();
  if (!slug || !name) {
    console.error('Uso: pnpm cliente:nuevo -- --slug taller-ejemplo --name "Taller Ejemplo" [--short "Ejemplo POS"] [--phone "809-000-0000"] [--repo "usuario/repo-taller"]');
    process.exitCode = 1;
    return;
  }
  if (slug === 'repuestos-felix' || slug === '_template') {
    throw new Error(`El slug «${slug}» está reservado.`);
  }
  const dir = path.join(ROOT, 'clients', slug);
  const profilePath = path.join(dir, 'profile.json');
  if (existsSync(profilePath) && args.force !== 'true') {
    throw new Error(`Ya existe ${profilePath}. Usa --force si deseas sobrescribirlo.`);
  }

  const shortName = String(args.short || `${name} POS`).trim();
  const phone = String(args.phone || '').trim();
  const { logoPrefix, logoAccent } = splitBrandLogo(name);
  const asciiName = toAsciiSlugPart(name) || slug;
  const pascal = toPascal(name) || slug.replace(/[^a-z0-9]/gi, '');
  const identifier = `com.${slug.replace(/[^a-z0-9]/g, '')}.pos`;
  const installerPrefix = asciiName.replace(/\s+/g, '-');

  const rawProfile = {
    slug,
    brand: {
      name,
      shortName,
      logoPrefix: args['logo-prefix'] ?? logoPrefix,
      logoAccent: args['logo-accent'] ?? logoAccent,
      phone,
      description: `Ventas, inventario, compras, caja y cuentas de ${name}.`,
      themeColor: args.color || '#c3131f',
    },
    worker: {
      name: `${slug}-pos`,
      accountId: args['account-id'] || 'REEMPLAZAR_ACCOUNT_ID_32_HEX',
      hyperdriveId: args['hyperdrive-id'] || 'REEMPLAZAR_HYPERDRIVE_ID_32_HEX',
      publicOrigin: args.origin || `https://${slug}-pos.REEMPLAZAR.workers.dev`,
      databaseLabel: `Supabase - ${asciiName}`,
      supabaseProjectRef: args['project-ref'] || 'REEMPLAZAR_PROJECT_REF',
      envFile: `clients/${slug}/.env.supabase`,
      supabaseProfile: slug,
    },
    windows: {
      productName: asciiName,
      windowTitle: name,
      identifier,
      startMenuFolder: asciiName,
      dataFolder: pascal,
      pipePrefix: slug,
      installerPrefix,
      shortDescription: `Punto de venta ${name}`,
      signingKeyPath: `~/.tauri/${slug}.key`,
      signingPassPath: `~/.tauri/${slug}.pass`,
      updaterPubkey: args.pubkey || 'REEMPLAZAR_CON_TAURI_SIGNER_PUBKEY',
      githubRepo: args.repo || `REEMPLAZAR_ORG/pos-${slug}`,
      releaseTagPrefix: 'v',
    },
  };

  validateClientProfile(rawProfile, slug);
  await mkdir(path.join(dir, 'icons'), { recursive: true });
  await writeFile(profilePath, JSON.stringify(rawProfile, null, 2) + '\n', 'utf8');

  const envPath = path.join(dir, '.env.supabase');
  if (!existsSync(envPath)) {
    const sessionSecret = randomBytes(32).toString('hex');
    const envTemplate = [
      `# Credenciales privadas de ${name} (ignorado por Git)`,
      `SUPABASE_URL=https://${rawProfile.worker.supabaseProjectRef}.supabase.co`,
      'SUPABASE_PUBLISHABLE_KEY=sb_publishable_REEMPLAZAR',
      'SUPABASE_SECRET_KEY=sb_secret_REEMPLAZAR',
      `POS_SESSION_SECRET=${sessionSecret}`,
      `DATABASE_URL=postgresql://pos_app:REEMPLAZAR@db.${rawProfile.worker.supabaseProjectRef}.supabase.co:5432/postgres?sslmode=require`,
      `MIGRATION_DATABASE_URL=postgresql://postgres:REEMPLAZAR@db.${rawProfile.worker.supabaseProjectRef}.supabase.co:5432/postgres?sslmode=require`,
      '',
    ].join('\n');
    await writeFile(envPath, envTemplate, 'utf8');
  }

  console.log(`Perfil creado para «${name}»:`);
  console.log(`  Perfil:      ${profilePath}`);
  console.log(`  Variables:   ${envPath}`);
  console.log(`  Íconos opt.: ${path.join(dir, 'icons')} (opcional: icon.ico, icon-192.png, icon-512.png, maskable-512.png, apple-touch-icon.png)`);
  console.log('');
  console.log('Siguientes pasos:');
  console.log(`  1. Completa Supabase + Hyperdrive en clients/${slug}/profile.json y clients/${slug}/.env.supabase`);
  console.log(`  2. Migra y personaliza su base limpia: pnpm cliente:migrar -- --client ${slug}`);
  console.log(`  3. Crea su usuario dueño:              pnpm usuarios:crear -Client ${slug} -Usuario dueno -Rol dueno`);
  console.log(`  4. Despliega su Worker web/PWA:        pnpm deploy:worker -- --client ${slug}`);
  console.log(`  5. Compila su instalador Windows:      pnpm build:windows -Client ${slug}`);
  console.log(`  6. Publica su release Windows:         pnpm release:windows -Client ${slug}`);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
