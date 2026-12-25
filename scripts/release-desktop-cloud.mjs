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
  throw new Error('No se detectó la ejecución iniciada en GitHub Actions.');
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

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`Compila y publica Windows x64 + macOS (Intel x64 y Apple Silicon arm64) en un solo release con latest.json unificado:
  pnpm release:escritorio:nube -- --client repuestos-felix [--notes "..."] [--ref rama] [--no-publish]`);
    return;
  }

  const slug = resolveClientSlug(argv);
  const profile = await loadClientProfile(slug);
  const branch = getFlag(argv, 'ref') || await currentGitBranch();
  const notes = getFlag(argv, 'notes');
  const noPublish = argv.includes('--no-publish');

  const tauriConf = JSON.parse(await readFile(join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8'));
  const version = String(tauriConf.version || '').trim();
  const tag = `${profile.windows.releaseTagPrefix}${version}`;
  const repo = profile.windows.githubRepo;
  if (!repo || repo.includes('REEMPLAZAR')) {
    throw new Error(`Configura windows.githubRepo real en clients/${slug}/profile.json.`);
  }

  const startedAt = Date.now();
  console.log(`Iniciando compilación unificada Windows + macOS (Intel y Apple Silicon) en GitHub Actions (${branch}) para «${slug}»…`);
  await runCommand('gh', [
    'workflow', 'run', WORKFLOW_FILE,
    '--repo', SOURCE_REPO,
    '--ref', branch,
    '-f', `client=${slug}`,
    '-f', 'platform=all',
  ]);

  const runId = await waitForNewRun(branch, startedAt);
  console.log(`Ejecución unificada iniciada: #${runId} (siguiendo progreso hasta finalizar)…`);
  await runCommand('gh', ['run', 'watch', runId, '--repo', SOURCE_REPO, '--exit-status']);

  const winDownloadDir = profile.isDefault ? join(ROOT, 'dist', 'releases') : join(ROOT, 'dist', 'releases', slug);
  const macDownloadDir = profile.isDefault ? join(ROOT, 'dist', 'releases', 'macos') : join(ROOT, 'dist', 'releases', slug, 'macos');
  const tempRoot = join(ROOT, 'dist', 'releases', `_cloud_all_${runId}`);
  await rm(tempRoot, { recursive: true, force: true });
  await mkdir(winDownloadDir, { recursive: true });
  await mkdir(macDownloadDir, { recursive: true });

  const artifactSpecs = [
    { name: `windows-release-${slug}`, target: winDownloadDir },
    { name: `macos-release-${slug}-x64`, target: macDownloadDir },
    { name: `macos-release-${slug}-arm64`, target: macDownloadDir },
  ];

  for (const spec of artifactSpecs) {
    const tmp = join(tempRoot, spec.name);
    await mkdir(tmp, { recursive: true });
    await runCommand('gh', ['run', 'download', runId, '--repo', SOURCE_REPO, '--name', spec.name, '--dir', tmp]);
    for (const filePath of await collectFiles(tmp)) {
      await copyFile(filePath, join(spec.target, basename(filePath)));
    }
  }

  const winExe = join(winDownloadDir, `${profile.windows.installerPrefix}-${version}-windows-x64-setup.exe`);
  const winSig = `${winExe}.sig`;
  const winLatestPath = join(winDownloadDir, 'latest.json');
  const winShaPath = join(winDownloadDir, 'SHA256.txt');

  let unifiedLatest = JSON.parse(await readFile(winLatestPath, 'utf8'));
  let unifiedSha = await readFile(winShaPath, 'utf8');
  const uploadFiles = [winExe, winSig];

  for (const arch of ['x64', 'arm64']) {
    const dmg = join(macDownloadDir, `${profile.windows.installerPrefix}-${version}-macos-${arch}.dmg`);
    const tar = join(macDownloadDir, `${profile.windows.installerPrefix}-${version}-macos-${arch}.app.tar.gz`);
    const sig = `${tar}.sig`;
    const updaterFragPath = join(macDownloadDir, `updater-macos-${arch}.json`);
    const shaFragPath = join(macDownloadDir, `SHA256-${arch}.txt`);
    for (const reqFile of [dmg, tar, sig, updaterFragPath, shaFragPath]) {
      if (!existsSync(reqFile)) throw new Error(`Falta artefacto macOS (${arch}): ${reqFile}`);
    }
    uploadFiles.push(dmg, tar, sig);
    unifiedLatest = mergeLatestManifest(unifiedLatest, JSON.parse(await readFile(updaterFragPath, 'utf8')));
    unifiedSha = mergeSha256Text(unifiedSha, await readFile(shaFragPath, 'utf8'));
  }

  unifiedLatest.notes = notes || `Actualización automática de ${profile.brand.name} ${tag} para Windows y macOS.`;
  const unifiedLatestPath = join(winDownloadDir, 'latest.json');
  const unifiedShaPath = join(winDownloadDir, 'SHA256.txt');
  await writeFile(unifiedLatestPath, JSON.stringify(unifiedLatest, null, 2) + '\n', 'utf8');
  await writeFile(unifiedShaPath, unifiedSha, 'utf8');
  uploadFiles.push(unifiedLatestPath, unifiedShaPath);
  await rm(tempRoot, { recursive: true, force: true });

  console.log(`Artefactos unificados listos (${Object.keys(unifiedLatest.platforms).join(', ')})`);

  if (!noPublish) {
    let exists = false;
    try {
      await runCommand('gh', ['release', 'view', tag, '--repo', repo], { capture: true });
      exists = true;
    } catch {
      exists = false;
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
    console.log(`Release unificado publicado en GitHub (${repo}): ${tag}`);
  }
}

main().catch(err => {
  console.error(err?.message || err);
  process.exitCode = 1;
});
