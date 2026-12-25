import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { expandHomePath, loadClientProfile, resolveClientSlug } from './client-profile.mjs';
import { mergeLatestManifest, mergeSha256Text } from './release-manifest.mjs';

const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));
const WORKFLOW_FILE = 'release-windows.yml';
const SOURCE_REPO = 'thebuuba/Pos-Repuestos-Felix';

function runCommand(cmd, args, { cwd = ROOT, capture = false, input = null } = {}) {
  return new Promise((done, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: [input !== null ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    if (capture) {
      child.stdout.on('data', chunk => { stdout += chunk.toString(); });
      child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    }
    if (input !== null) {
      child.stdin.write(input);
      child.stdin.end();
    }
    child.once('error', reject);
    child.once('exit', code => {
      if (code === 0) done({ stdout, stderr });
      else reject(new Error(stderr.trim() || stdout.trim() || `${cmd} terminó con código ${code}.`));
    });
  });
}

function getFlag(argv, name) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${name}` && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith(`--${name}=`)) return argv[i].slice(name.length + 3);
  }
  return '';
}

async function syncSecretsToGitHub() {
  const clientsDir = join(ROOT, 'clients');
  const entries = await readdir(clientsDir, { withFileTypes: true });
  const bundle = {};

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('_')) continue;
    const slug = entry.name;
    const profilePath = join(clientsDir, slug, 'profile.json');
    if (!existsSync(profilePath)) continue;
    const profile = await loadClientProfile(slug);
    const keyPath = expandHomePath(profile.windows.signingKeyPath);
    const passPath = expandHomePath(profile.windows.signingPassPath);
    if (!keyPath || !existsSync(keyPath)) {
      console.warn(`Omitiendo «${slug}»: no existe la llave de firma en ${keyPath}.`);
      continue;
    }
    const signingKey = (await readFile(keyPath, 'utf8')).trim();
    const signingPass = passPath && existsSync(passPath) ? (await readFile(passPath, 'utf8')).trim() : '';
    const rawProfile = JSON.parse(await readFile(profilePath, 'utf8'));
    bundle[slug] = {
      signingKey,
      ...(signingPass ? { signingPass } : {}),
      ...(slug === 'repuestos-felix' ? {} : { profile: rawProfile }),
    };
  }

  const slugs = Object.keys(bundle).sort();
  if (!slugs.length) {
    throw new Error('No se encontraron clientes con llaves de firma en ~/.tauri para sincronizar.');
  }

  await runCommand('gh', ['secret', 'set', 'WINDOWS_CLIENTS_BUNDLE', '--repo', SOURCE_REPO], {
    input: JSON.stringify(bundle),
  });
  console.log(`Secreto cifrado WINDOWS_CLIENTS_BUNDLE actualizado en ${SOURCE_REPO} para: ${slugs.join(', ')}`);
}

async function currentGitBranch() {
  const res = await runCommand('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { capture: true });
  return res.stdout.trim();
}

async function waitForNewRun(branch, startedAfterMs) {
  for (let attempt = 0; attempt < 25; attempt++) {
    const res = await runCommand(
      'gh',
      [
        'run', 'list',
        '--repo', SOURCE_REPO,
        '--workflow', WORKFLOW_FILE,
        '--branch', branch,
        '--event', 'workflow_dispatch',
        '--limit', '5',
        '--json', 'databaseId,createdAt,status',
      ],
      { capture: true },
    );
    const runs = JSON.parse(res.stdout || '[]');
    const found = runs.find(r => Date.parse(r.createdAt) >= startedAfterMs - 15_000);
    if (found?.databaseId) return String(found.databaseId);
    await new Promise(r => setTimeout(r, 2500));
  }
  throw new Error('No se detectó la ejecución iniciada en GitHub Actions.');
}

async function publishReleaseFromDir(profile, releaseDir, notes) {
  const tauriConf = JSON.parse(await readFile(join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8'));
  const version = tauriConf.version;
  const tag = `${profile.windows.releaseTagPrefix}${version}`;
  const repo = profile.windows.githubRepo;
  if (!repo || repo.includes('REEMPLAZAR')) {
    throw new Error(`Configura windows.githubRepo real en clients/${profile.slug}/profile.json.`);
  }
  const installer = join(releaseDir, `${profile.windows.installerPrefix}-${version}-windows-x64-setup.exe`);
  const sig = `${installer}.sig`;
  const latest = join(releaseDir, 'latest.json');
  const sha = join(releaseDir, 'SHA256.txt');
  for (const filePath of [installer, sig, latest, sha]) {
    if (!existsSync(filePath)) {
      throw new Error(`Falta el artefacto descargado: ${filePath}`);
    }
  }
  const releaseNotes = notes || `${profile.brand.name} ${tag} para Windows (compilado y firmado en nube).`;
  let exists = false;
  try {
    await runCommand('gh', ['release', 'view', tag, '--repo', repo], { capture: true });
    exists = true;
  } catch {
    exists = false;
  }
  if (exists) {
    // Preservar plataformas existentes (ej. darwin-x86_64 / darwin-aarch64) en latest.json y SHA256.txt del mismo tag.
    const mergeDir = join(releaseDir, '_merge_existing');
    await rm(mergeDir, { recursive: true, force: true });
    await mkdir(mergeDir, { recursive: true });
    try {
      await runCommand('gh', ['release', 'download', tag, '--repo', repo, '--pattern', 'latest.json', '--dir', mergeDir], { capture: true }).catch(() => {});
      await runCommand('gh', ['release', 'download', tag, '--repo', repo, '--pattern', 'SHA256.txt', '--dir', mergeDir], { capture: true }).catch(() => {});
      const existingLatestPath = join(mergeDir, 'latest.json');
      if (existsSync(existingLatestPath)) {
        const existingLatest = JSON.parse(await readFile(existingLatestPath, 'utf8'));
        const incomingLatest = JSON.parse(await readFile(latest, 'utf8'));
        const merged = mergeLatestManifest(existingLatest, incomingLatest);
        await writeFile(latest, JSON.stringify(merged, null, 2) + '\n', 'utf8');
      }
      const existingShaPath = join(mergeDir, 'SHA256.txt');
      if (existsSync(existingShaPath)) {
        const mergedSha = mergeSha256Text(await readFile(existingShaPath, 'utf8'), await readFile(sha, 'utf8'));
        await writeFile(sha, mergedSha, 'utf8');
      }
    } finally {
      await rm(mergeDir, { recursive: true, force: true }).catch(() => {});
    }
    await runCommand('gh', ['release', 'upload', tag, installer, sig, latest, sha, '--repo', repo, '--clobber']);
  } else {
    await runCommand('gh', [
      'release', 'create', tag, installer, sig, latest, sha,
      '--repo', repo,
      '--title', `${profile.brand.name} ${tag}`,
      '--notes', releaseNotes,
      '--latest',
    ]);
  }
  console.log(`Release Windows publicado en GitHub (${repo}): ${tag}`);
}

async function buildAndReleaseInCloud(argv) {
  const slug = resolveClientSlug(argv);
  const profile = await loadClientProfile(slug);
  const branch = getFlag(argv, 'ref') || await currentGitBranch();
  const notes = getFlag(argv, 'notes');
  const noPublish = argv.includes('--no-publish');

  const startedAt = Date.now();
  console.log(`Iniciando compilación Windows x64 en GitHub Actions (${branch}) para «${slug}»…`);
  await runCommand('gh', [
    'workflow', 'run', WORKFLOW_FILE,
    '--repo', SOURCE_REPO,
    '--ref', branch,
    '-f', `client=${slug}`,
  ]);

  const runId = await waitForNewRun(branch, startedAt);
  console.log(`Ejecución iniciada: #${runId} (siguiendo progreso hasta finalizar)…`);
  await runCommand('gh', ['run', 'watch', runId, '--repo', SOURCE_REPO, '--exit-status']);

  const downloadDir = profile.isDefault
    ? join(ROOT, 'dist', 'releases')
    : join(ROOT, 'dist', 'releases', slug);
  const tempDownload = join(ROOT, 'dist', 'releases', `_cloud_${runId}`);
  await rm(tempDownload, { recursive: true, force: true });
  await mkdir(tempDownload, { recursive: true });
  await runCommand('gh', [
    'run', 'download', runId,
    '--repo', SOURCE_REPO,
    '--name', `windows-release-${slug}`,
    '--dir', tempDownload,
  ]);

  // Localizar carpeta donde quedaron los archivos (.exe, .sig, latest.json, SHA256.txt)
  let sourceDir = tempDownload;
  const nestedClient = join(tempDownload, slug);
  if (existsSync(nestedClient) && (await stat(nestedClient)).isDirectory()) {
    sourceDir = nestedClient;
  }

  await mkdir(downloadDir, { recursive: true });
  const { copyFile } = await import('node:fs/promises');
  for (const name of await readdir(sourceDir)) {
    const src = join(sourceDir, name);
    if ((await stat(src)).isFile()) {
      await copyFile(src, join(downloadDir, name));
    }
  }
  await rm(tempDownload, { recursive: true, force: true });
  console.log(`Artefactos firmados descargados en: ${downloadDir}`);

  if (!noPublish) {
    await publishReleaseFromDir(profile, downloadDir, notes);
  }
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`Uso (funciona en Mac, Linux y Windows):
  pnpm release:windows:sync-secrets
  pnpm release:windows:nube -- --client repuestos-felix [--notes "..."] [--ref rama]
  pnpm release:windows:nube -- --client gordo-r [--notes "..."] [--ref rama]`);
    return;
  }
  if (argv.includes('--sync-secrets')) {
    await syncSecretsToGitHub();
    return;
  }
  await buildAndReleaseInCloud(argv);
}

main().catch(err => {
  console.error(err.message || err);
  process.exitCode = 1;
});
