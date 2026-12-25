import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadClientProfile, resolveClientSlug } from './client-profile.mjs';
import { buildMacosPayload, verifyMacosPayload } from './build-macos.mjs';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));

function expandHome(rawPath) {
  if (!rawPath) return '';
  if (rawPath.startsWith('~/')) return join(homedir(), rawPath.slice(2));
  return rawPath;
}

function runOrThrow(command, args, env) {
  const res = spawnSync(command, args, {
    cwd: root,
    env,
    stdio: 'inherit',
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`El comando falló (${command} ${args.join(' ')}): código ${res.status}`);
  }
}

async function fileExists(path) {
  return stat(path).then(info => info.isFile(), () => false);
}

async function sha256File(path) {
  const bytes = await readFile(path);
  return createHash('sha256').update(bytes).digest('hex');
}

async function main() {
  if (process.platform !== 'darwin') {
    throw new Error('scripts/macos-build.mjs debe ejecutarse en macOS.');
  }

  const args = process.argv.slice(2);
  const skipFrontend = args.includes('--skip-frontend');
  const slug = resolveClientSlug(args);
  const targetIdx = args.indexOf('--target');
  const expectedTarget = process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin';
  const rustTarget = targetIdx >= 0 && args[targetIdx + 1] ? args[targetIdx + 1].trim() : expectedTarget;
  if (rustTarget !== expectedTarget) {
    throw new Error(
      `El target Rust (${rustTarget}) debe coincidir con la arquitectura del Node empaquetado (${process.arch} -> ${expectedTarget}).`,
    );
  }

  const archLabel = process.arch === 'arm64' ? 'arm64' : 'x64';
  const updaterPlatformKey = process.arch === 'arm64' ? 'darwin-aarch64' : 'darwin-x86_64';
  const profile = await loadClientProfile(slug);
  const tauriBase = JSON.parse(await readFile(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));
  const tauriMacosBase = JSON.parse(await readFile(join(root, 'src-tauri', 'tauri.macos.conf.json'), 'utf8'));

  const env = { ...process.env };
  const cargoDir = join(homedir(), '.cargo', 'bin');
  if (!String(env.PATH || '').split(':').includes(cargoDir)) {
    env.PATH = `${cargoDir}:${env.PATH || ''}`;
  }
  const cargoCheck = spawnSync('cargo', ['--version'], { env, stdio: 'ignore' });
  if (cargoCheck.status !== 0) {
    throw new Error('Instala Rust/Cargo (rustup) antes de compilar la app de macOS.');
  }

  env.POS_WINDOW_TITLE = profile.windows.windowTitle;
  env.POS_DATA_FOLDER = profile.windows.dataFolder;

  if (!env.TAURI_SIGNING_PRIVATE_KEY) {
    const defaultKey = expandHome(profile.windows.signingKeyPath);
    const defaultPass = expandHome(profile.windows.signingPassPath);
    if (defaultKey && await fileExists(defaultKey)) {
      env.TAURI_SIGNING_PRIVATE_KEY = (await readFile(defaultKey, 'utf8')).trim();
      if (!env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD) {
        env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = defaultPass && await fileExists(defaultPass)
          ? (await readFile(defaultPass, 'utf8')).trim()
          : '';
      }
    }
  }
  const hasUpdaterSigningKey = Boolean(env.TAURI_SIGNING_PRIVATE_KEY);

  const assetsDir = profile.isDefault
    ? join(root, 'dist', 'operational')
    : join(root, 'dist', 'clients', slug, 'operational');

  if (!skipFrontend) {
    runOrThrow(process.execPath, ['scripts/build-operational.mjs', '--client', slug, '--outdir', assetsDir], env);
  }
  await buildMacosPayload({ profile, assetsDir });

  const override = {
    ...tauriMacosBase,
    bundle: {
      ...tauriMacosBase.bundle,
      createUpdaterArtifacts: hasUpdaterSigningKey,
    },
  };

  if (!profile.isDefault) {
    if (!profile.windows.githubRepo || profile.windows.githubRepo.includes('REEMPLAZAR')) {
      throw new Error(`Configura windows.githubRepo real en clients/${slug}/profile.json antes de compilar macOS.`);
    }
    if (!profile.windows.updaterPubkey || profile.windows.updaterPubkey.includes('REEMPLAZAR')) {
      throw new Error(`Configura windows.updaterPubkey real en clients/${slug}/profile.json antes de compilar macOS.`);
    }
    const customIcns = join(root, 'clients', slug, 'icons', 'icon.icns');
    const customPng = join(root, 'clients', slug, 'icons', 'icon.png');
    override.productName = profile.windows.productName;
    override.identifier = profile.windows.identifier;
    override.build = { frontendDist: assetsDir };
    override.bundle.shortDescription = profile.windows.shortDescription;
    if (await fileExists(customIcns)) {
      override.bundle.icon = [customIcns, (await fileExists(customPng)) ? customPng : 'icons/icon.png'];
    }
    override.plugins = {
      updater: {
        pubkey: profile.windows.updaterPubkey,
        endpoints: [`https://github.com/${profile.windows.githubRepo}/releases/latest/download/latest.json`],
      },
    };
  }

  await mkdir(join(root, 'dist'), { recursive: true });
  const overridePath = join(root, 'dist', `tauri-macos-override-${slug}.json`);
  await writeFile(overridePath, JSON.stringify(override, null, 2) + '\n', 'utf8');

  try {
    runOrThrow(
      'pnpm',
      ['exec', 'tauri', 'build', '--target', rustTarget, '--bundles', 'app,dmg', '--config', overridePath],
      env,
    );
  } finally {
    await rm(overridePath, { force: true }).catch(() => {});
  }

  await verifyMacosPayload();

  const version = String(tauriBase.version || '').trim();
  const productName = profile.windows.productName;
  const bundleRoot = join(root, 'src-tauri', 'target', rustTarget, 'release', 'bundle');
  const appDir = join(bundleRoot, 'macos', `${productName}.app`);
  const dmgDir = join(bundleRoot, 'dmg');
  const dmgCandidates = (await readdir(dmgDir)).filter(name => name.endsWith('.dmg'));
  if (!dmgCandidates.length) {
    throw new Error(`No se encontró ningún archivo .dmg en ${dmgDir}.`);
  }
  const builtDmg = join(dmgDir, dmgCandidates[0]);

  const releaseDirectory = profile.isDefault
    ? join(root, 'dist', 'releases', 'macos')
    : join(root, 'dist', 'releases', slug, 'macos');
  await mkdir(releaseDirectory, { recursive: true });

  const deliveryDmgName = `${profile.windows.installerPrefix}-${version}-macos-${archLabel}.dmg`;
  const deliveryDmg = join(releaseDirectory, deliveryDmgName);
  await copyFile(builtDmg, deliveryDmg);
  const dmgHash = await sha256File(deliveryDmg);

  const shaLines = [`${dmgHash}  ${deliveryDmgName}`];

  const builtTar = join(bundleRoot, 'macos', `${productName}.app.tar.gz`);
  const builtSig = `${builtTar}.sig`;
  if (await fileExists(builtTar) && await fileExists(builtSig)) {
    const deliveryTarName = `${profile.windows.installerPrefix}-${version}-macos-${archLabel}.app.tar.gz`;
    const deliveryTar = join(releaseDirectory, deliveryTarName);
    const deliverySig = `${deliveryTar}.sig`;
    await copyFile(builtTar, deliveryTar);
    await copyFile(builtSig, deliverySig);
    const tarHash = await sha256File(deliveryTar);
    shaLines.push(`${tarHash}  ${deliveryTarName}`);

    const sigContent = (await readFile(deliverySig, 'utf8')).trim();
    const tag = `${profile.windows.releaseTagPrefix}${version}`;
    const updaterFragment = {
      version,
      notes: `Actualización automática de ${profile.brand.name} para macOS (${archLabel}).`,
      pub_date: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      platforms: {
        [updaterPlatformKey]: {
          signature: sigContent,
          url: `https://github.com/${profile.windows.githubRepo}/releases/download/${tag}/${deliveryTarName}`,
        },
      },
    };
    const updaterPath = join(releaseDirectory, `updater-macos-${archLabel}.json`);
    await writeFile(updaterPath, JSON.stringify(updaterFragment, null, 2) + '\n', 'utf8');
    console.log(`Manifiesto updater macOS: ${updaterPath}`);
  }

  await writeFile(join(releaseDirectory, `SHA256-${archLabel}.txt`), shaLines.join('\n') + '\n', 'utf8');
  console.log(`Cliente: ${slug} (${profile.brand.name})`);
  console.log(`Arquitectura: macOS ${archLabel} (${rustTarget})`);
  console.log(`Aplicación .app: ${appDir}`);
  console.log(`Instalador .dmg: ${deliveryDmg}`);
  console.log(`SHA-256 (.dmg): ${dmgHash}`);
  if (!hasUpdaterSigningKey) {
    console.log('Nota: compilado localmente sin llave TAURI_SIGNING_PRIVATE_KEY (firma ad-hoc de macOS).');
  }
}

main().catch(err => {
  console.error(err?.message || err);
  process.exit(1);
});
