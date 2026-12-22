import { readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { buildOperational } from './build-operational.mjs';
import { loadClientProfile } from './client-profile.mjs';
import { authConfig } from '../src/supabase-auth.js';

export function validateDeploymentConfig(config) {
  if (!/^[a-f0-9]{32}$/i.test(config.account_id || '')) throw new Error('Configura account_id con la cuenta Cloudflare verificada.');
  const database = config.hyperdrive?.find(binding => binding.binding === 'HYPERDRIVE');
  if (!/^[a-f0-9]{32}$/i.test(database?.id || '') || /^0+$/.test(database.id)) throw new Error('Configura el ID real de Hyperdrive antes de publicar.');
  const origin = new URL(config.vars?.PUBLIC_ORIGIN || 'http://sin-configurar');
  if (origin.protocol !== 'https:' || origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) throw new Error('Configura PUBLIC_ORIGIN con la dirección HTTPS final.');
}

async function main() {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const profile = await loadClientProfile();
  const baseConfig = JSON.parse(await readFile(join(root, 'wrangler.jsonc'), 'utf8'));

  const assetsOutDir = profile.isDefault
    ? join(root, 'dist/operational')
    : join(root, 'dist/clients', profile.slug, 'operational');

  const config = profile.isDefault
    ? baseConfig
    : {
        ...baseConfig,
        name: profile.worker.name,
        account_id: profile.worker.accountId,
        main: resolve(root, baseConfig.main),
        assets: { ...baseConfig.assets, directory: assetsOutDir },
        vars: {
          DATABASE_LABEL: profile.worker.databaseLabel,
          PUBLIC_ORIGIN: profile.worker.publicOrigin,
          ...(profile.license?.enabled && profile.license.endpoint && profile.license.publicKey
            ? {
                LICENSE_ENABLED: 'true',
                LICENSE_SLUG: profile.slug,
                LICENSE_ENDPOINT: profile.license.endpoint,
                LICENSE_PUBLIC_KEY: profile.license.publicKey,
              }
            : {}),
        },
        hyperdrive: [{ binding: 'HYPERDRIVE', id: profile.worker.hyperdriveId }],
      };

  validateDeploymentConfig(config);

  const envFilePath = resolve(root, profile.worker.envFile);
  if (!existsSync(envFilePath)) {
    throw new Error(`Falta el archivo de variables del taller: ${envFilePath}`);
  }
  process.loadEnvFile(envFilePath);
  // Cargar token opcional de Cloudflare por cliente (clients/<slug>/.env.cloudflare, ignorado en Git)
  const cfEnvPath = join(root, 'clients', profile.slug, '.env.cloudflare');
  if (!process.env.CLOUDFLARE_API_TOKEN && existsSync(cfEnvPath)) {
    process.loadEnvFile(cfEnvPath);
  }
  const auth = authConfig(process.env);
  const projectRefPath = join(root, 'supabase/.temp/project-ref');
  const projectRef = profile.isDefault && existsSync(projectRefPath)
    ? (await readFile(projectRefPath, 'utf8')).trim()
    : profile.worker.supabaseProjectRef;
  if (!projectRef || projectRef.includes('REEMPLAZAR')) {
    throw new Error(`Configura worker.supabaseProjectRef real en clients/${profile.slug}/profile.json.`);
  }
  if (auth.url !== 'https://' + projectRef + '.supabase.co') {
    throw new Error(`El proyecto de Auth (${auth.url}) debe coincidir con el proyecto Supabase del taller (${projectRef}).`);
  }

  const assets = await buildOperational(assetsOutDir, { profile });
  const directory = join(root, 'supabase/.temp');
  await mkdir(directory, { recursive: true });
  const runId = randomUUID();
  const secretFile = join(directory, `worker-secrets-${runId}.json`);
  const tempWranglerConfig = profile.isDefault ? null : join(directory, `wrangler-${profile.slug}-${runId}.json`);
  try {
    await writeFile(secretFile, JSON.stringify({
      SUPABASE_URL: auth.url,
      SUPABASE_PUBLISHABLE_KEY: auth.key,
      POS_SESSION_SECRET: process.env.POS_SESSION_SECRET,
      ...(auth.adminKey && { SUPABASE_SECRET_KEY: auth.adminKey }),
    }), { mode: 0o600, flag: 'wx' });
    if (tempWranglerConfig) {
      await writeFile(tempWranglerConfig, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    }
    const require = createRequire(import.meta.url);
    const executable = join(dirname(require.resolve('wrangler/package.json')), 'bin/wrangler.js');
    const wranglerArgs = [
      executable,
      'deploy',
      ...(tempWranglerConfig ? ['--config', tempWranglerConfig] : []),
      '--assets', assets,
      '--secrets-file', secretFile,
    ];
    await new Promise((done, reject) => {
      const child = spawn(process.execPath, wranglerArgs, { cwd: root, stdio: 'inherit', windowsHide: true });
      child.once('error', reject);
      child.once('exit', code => code === 0 ? done() : reject(new Error('El despliegue no terminó correctamente.')));
    });
  } finally {
    await unlink(secretFile).catch(() => {});
    if (tempWranglerConfig) await unlink(tempWranglerConfig).catch(() => {});
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
