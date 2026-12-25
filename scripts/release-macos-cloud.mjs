import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { loadClientProfile, resolveClientSlug } from './client-profile.mjs';
import { mergeLatestManifest, mergeSha256Text } from './release-manifest.mjs';

const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));
const WORKFLOW_FILE = 'release-windows.yml';
const SOURCE_REPO = 'thebuuba/Pos-Repuestos-Felix';

function runCommand(cmd, args, { cwd = ROOT, capture = false } = {}) {
  return new Promise((done, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: ['inherit', capture ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit'],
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
  throw new Error('No se detectó la ejecución macOS iniciada en GitHub Actions.');
}

async function collectFiles(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...await collectFiles(full));
    else if (entry.isFile()) found.push(full);
  }
  return found;
}

export async function publishMacosArtifactsToRelease(profile, macosDir, notes = '') {
  const tauriConf = JSON.parse(await readFile(join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8'));
  const version = String(tauriConf.version || '').trim();
  const tag = `${profile.windows.releaseTagPrefix}${version}`;
  const repo = profile.windows.githubRepo;
  if (!repo || repo.includes('REEMPLAZAR')) {
    throw new Error(`Configura windows.githubRepo real en clients/${profile.slug}/profile.json.`);
  }

  const allFiles = (await readdir(macosDir)).filter(name => !name.startsWith('_'));
  const uploadFiles = [];
  let mergedManifest = null;
  let mergedSha = '';

  for (const name of allFiles) {
    const full = join(macosDir, name);
    if (!(await stat(full)).isFile()) continue;
    if (name.endsWith('.dmg') || name.endsWith('.app.tar.gz') || name.endsWith('.app.tar.gz.sig')) {
      if (name.includes(`-${version}-macos-`)) uploadFiles.push(full);
    } else if (/^updater-macos-(?:x64|arm64)\.json$/.test(name)) {
      const frag = JSON.parse(await readFile(full, 'utf8'));
      if (String(frag.version || '').trim() === version) {
        mergedManifest = mergeLatestManifest(mergedManifest, frag);
      }
    } else if (/^SHA256-(?:x64|arm64)\.txt$/.test(name)) {
      mergedSha = mergeSha256Text(mergedSha, await readFile(full, 'utf8'));
    }
  }

  if (!uploadFiles.length) {
    throw new Error(`No se encontraron artefactos macOS v${version} en ${macosDir}.`);
  }

  let exists = false;
  try {
    await runCommand('gh', ['release', 'view', tag, '--repo', repo], { capture: true });
    exists = true;
  } catch {
    exists = false;
  }

  const mergeDir = join(macosDir, '_merge_release');
  await rm(mergeDir, { recursive: true, force: true });
  await mkdir(mergeDir, { recursive: true });
  try {
    if (exists) {
      await runCommand('gh', ['release', 'download', tag, '--repo', repo, '--pattern', 'latest.json', '--dir', mergeDir], { capture: true }).catch(() => {});
      await runCommand('gh', ['release', 'download', tag, '--repo', repo, '--pattern', 'SHA256.txt', '--dir', mergeDir], { capture: true }).catch(() => {});
      const existingLatestPath = join(mergeDir, 'latest.json');
      if (existsSync(existingLatestPath) && mergedManifest) {
        const existingLatest = JSON.parse(await readFile(existingLatestPath, 'utf8'));
        mergedManifest = mergeLatestManifest(existingLatest, mergedManifest);
      }
      const existingShaPath = join(mergeDir, 'SHA256.txt');
      if (existsSync(existingShaPath)) {
        mergedSha = mergeSha256Text(await readFile(existingShaPath, 'utf8'), mergedSha);
      }
    }

    if (mergedManifest) {
      const latestPath = join(mergeDir, 'latest.json');
      await writeFile(latestPath, JSON.stringify(mergedManifest, null, 2) + '\n', 'utf8');
      uploadFiles.push(latestPath);
    }
    if (mergedSha) {
      const shaPath = join(mergeDir, 'SHA256.txt');
      await writeFile(shaPath, mergedSha, 'utf8');
      uploadFiles.push(shaPath);
    }

    const releaseNotes = notes || `${profile.brand.name} ${tag} para Windows y macOS (compilado y firmado en nube).`;
    if (exists) {
      await runCommand('gh', ['release', 'upload', tag, ...uploadFiles, '--repo', repo, '--clobber']);
    } else {
      await runCommand('gh', [
        'release', 'create', tag, ...uploadFiles,
        '--repo', repo,
        '--title', `${profile.brand.name} ${tag}`,
        '--notes', releaseNotes,
        '--latest',
      ]);
    }
    console.log(`Release macOS publicado en GitHub (${repo}): ${tag}`);
    if (mergedManifest) {
      console.log(`Plataformas en latest.json: ${Object.keys(mergedManifest.platforms).join(', ')}`);
    }
  } finally {
    await rm(mergeDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`Uso:
  pnpm release:macos:nube -- --client repuestos-felix [--arch both|x64|arm64] [--notes "..."] [--ref rama] [--no-publish]`);
    return;
  }

  const slug = resolveClientSlug(argv);
  const arch = getFlag(argv, 'arch') || 'both';
  if (!['both', 'x64', 'arm64'].includes(arch)) {
    throw new Error(`Arquitectura macOS inválida: ${arch} (usa both, x64 o arm64).`);
  }
  const profile = await loadClientProfile(slug);
  const branch = getFlag(argv, 'ref') || await currentGitBranch();
  const notes = getFlag(argv, 'notes');
  const noPublish = argv.includes('--no-publish');

  const platformInput = arch === 'both' ? 'macos-both' : `macos-${arch}`;
  const startedAt = Date.now();
  console.log(`Iniciando compilación macOS (${arch}) en GitHub Actions (${branch}) para «${slug}»…`);
  await runCommand('gh', [
    'workflow', 'run', WORKFLOW_FILE,
    '--repo', SOURCE_REPO,
    '--ref', branch,
    '-f', `client=${slug}`,
    '-f', `platform=${platformInput}`,
  ]);

  const runId = await waitForNewRun(branch, startedAt);
  console.log(`Ejecución macOS iniciada: #${runId} (siguiendo progreso hasta finalizar)…`);
  await runCommand('gh', ['run', 'watch', runId, '--repo', SOURCE_REPO, '--exit-status']);

  const downloadDir = profile.isDefault
    ? join(ROOT, 'dist', 'releases', 'macos')
    : join(ROOT, 'dist', 'releases', slug, 'macos');
  const tempDownload = join(ROOT, 'dist', 'releases', `_cloud_macos_${runId}`);
  await rm(tempDownload, { recursive: true, force: true });
  await mkdir(tempDownload, { recursive: true });

  const arches = arch === 'both' ? ['arm64', 'x64'] : [arch];
  await mkdir(downloadDir, { recursive: true });
  for (const item of arches) {
    const archTemp = join(tempDownload, item);
    await mkdir(archTemp, { recursive: true });
    await runCommand('gh', [
      'run', 'download', runId,
      '--repo', SOURCE_REPO,
      '--name', `macos-release-${slug}-${item}`,
      '--dir', archTemp,
    ]);
    for (const filePath of await collectFiles(archTemp)) {
      const name = basename(filePath);
      await copyFile(filePath, join(downloadDir, name));
    }
  }
  await rm(tempDownload, { recursive: true, force: true });
  console.log(`Artefactos macOS descargados en: ${downloadDir}`);

  if (!noPublish) {
    await publishMacosArtifactsToRelease(profile, downloadDir, notes);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error(err.message || err);
    process.exitCode = 1;
  });
}
