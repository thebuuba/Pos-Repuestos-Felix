import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmod, copyFile, lstat, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadClientProfile, resolveClientSlug } from './client-profile.mjs';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const destination = join(root, 'dist', 'macos-payload');
const manifestPath = join(destination, 'payload-manifest.json');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const slash = path => path.split(sep).join('/');

async function files(directory, prefix = '') {
  const result = [];
  for (const name of (await readdir(directory)).sort()) {
    const path = join(directory, name), info = await lstat(path), child = prefix ? prefix + '/' + name : name;
    if (info.isSymbolicLink()) throw new Error('El paquete no admite enlaces: ' + child);
    if (info.isDirectory()) result.push(...await files(path, child));
    else if (info.isFile()) result.push(child);
    else throw new Error('Recurso no admitido: ' + child);
  }
  return result;
}

function permitted(path) {
  if (path.split('/').some(name => name.startsWith('.')) || /\.(?:sqlite|sqlite3|db|pem|key|pfx|log)$/i.test(path)) return false;
  return path === 'runtime/node' || path === 'runtime/node-LICENSE.txt' || path === 'app/package.json' ||
    path === 'app/client-runtime.json' ||
    /^app\/src\/(?:[\w-]+\/)*[\w-]+\.js$/.test(path) ||
    /^app\/supabase\/migrations\/\d+_[\w-]+\.sql$/.test(path) ||
    /^app\/assets\/(?:[\w.-]+\/)*[\w.-]+\.(?:html|js|css|png|jpg|woff2|txt|webmanifest)$/.test(path) ||
    /^app\/node_modules\/@electric-sql\/pglite\/(?:package\.json|LICENSE|dist\/(?:[\w.-]+\/)*[\w.-]+\.(?:js|cjs|map|ts|cts|wasm|data|tar\.gz))$/.test(path);
}

function assertPortableMacosNode(nodeBinary) {
  const res = spawnSync('/usr/bin/otool', ['-L', nodeBinary], { encoding: 'utf8' });
  if (res.status !== 0) return;
  const externalLibs = res.stdout
    .split('\n')
    .slice(1)
    .map(line => line.trim().split(/\s+/)[0])
    .filter(Boolean)
    .filter(lib => !lib.startsWith('/System/Library/') && !lib.startsWith('/usr/lib/') && !lib.startsWith('@'));
  if (externalLibs.length > 0) {
    throw new Error(
      `El binario Node empaquetado depende de librerías locales no portables (${externalLibs.join(', ')}). Usa el instalador oficial de Node.js para macOS (no Homebrew dinámico).`,
    );
  }
}

export async function verifyMacosPayload() {
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const present = (await files(destination)).filter(path => path !== 'payload-manifest.json');
  const expected = manifest.files.map(file => file.path).sort();
  if (JSON.stringify(present.sort()) !== JSON.stringify(expected)) throw new Error('El contenido del paquete macOS no coincide con su manifiesto.');
  for (const record of manifest.files) {
    if (!permitted(record.path)) throw new Error('Archivo fuera de la lista autorizada: ' + record.path);
    const content = await readFile(join(destination, record.path));
    if (content.length !== record.bytes || digest(content) !== record.sha256) throw new Error('Recurso alterado: ' + record.path);
  }
  const nodeBinary = join(destination, 'runtime', 'node');
  const nodeInfo = await stat(nodeBinary);
  if ((nodeInfo.mode & 0o111) === 0) throw new Error('El binario runtime/node no tiene permiso de ejecución.');
  assertPortableMacosNode(nodeBinary);
  return manifest;
}

export async function buildMacosPayload(options = {}) {
  if (process.platform !== 'darwin' || !['x64', 'arm64'].includes(process.arch)) {
    throw new Error('Compila el paquete de macOS desde un equipo macOS (Intel x64 o Apple Silicon arm64).');
  }
  const requiredNode = (options.requiredNode ?? process.env.MACOS_REQUIRED_NODE ?? '').trim();
  if (requiredNode && process.versions.node !== requiredNode) {
    throw new Error(`Esta compilación requiere Node ${requiredNode} para un runtime reproducible (actual: ${process.versions.node}).`);
  }
  const majorNode = Number.parseInt(process.versions.node.split('.')[0], 10);
  if (!Number.isFinite(majorNode) || majorNode < 22) {
    throw new Error(`macOS requiere Node 22 o superior con SQLite nativo (actual: ${process.versions.node}).`);
  }
  const profile = options.profile || await loadClientProfile(options.client ?? resolveClientSlug());
  const assetsDir = options.assetsDir ? resolve(root, options.assetsDir) : join(root, 'dist', 'operational');
  if (!profile.worker.publicOrigin || profile.worker.publicOrigin.includes('REEMPLAZAR')) {
    throw new Error(`Configura worker.publicOrigin real en clients/${profile.slug}/profile.json antes de empaquetar macOS.`);
  }
  const required = [
    join(root, 'src/desktop/main.js'),
    join(assetsDir, 'index.html'),
    join(assetsDir, 'app.js'),
    join(assetsDir, 'styles.css'),
    join(root, 'src-tauri/licenses/node-LICENSE.txt'),
  ];
  for (const filePath of required) if (!(await stat(filePath)).isFile()) throw new Error('Falta el recurso ' + filePath);
  if (relative(root, destination) !== join('dist', 'macos-payload')) throw new Error('Carpeta de salida fuera del proyecto.');
  await rm(destination, { recursive: true, force: true });
  await mkdir(destination, { recursive: true });
  const copy = async (source, target) => {
    if (!permitted(target)) throw new Error('Archivo fuera de la lista autorizada: ' + target);
    const output = join(destination, target);
    await mkdir(dirname(output), { recursive: true });
    await copyFile(source, output);
    return output;
  };
  for (const file of await files(join(root, 'src'))) {
    if (file.endsWith('.js')) await copy(join(root, 'src', file), 'app/src/' + file);
  }
  for (const file of await files(join(root, 'supabase', 'migrations'))) {
    if (/^\d+_[\w-]+\.sql$/.test(file)) await copy(join(root, 'supabase', 'migrations', file), 'app/supabase/migrations/' + file);
  }
  for (const file of await files(assetsDir)) await copy(join(assetsDir, file), 'app/assets/' + file);
  const dependency = await realpath(join(root, 'node_modules', '@electric-sql', 'pglite'));
  const packageInfo = JSON.parse(await readFile(join(dependency, 'package.json'), 'utf8'));
  if (packageInfo.name !== '@electric-sql/pglite' || packageInfo.version !== '0.5.17') throw new Error('Versión PGlite distinta de la verificada.');
  for (const file of ['package.json', 'LICENSE', ...(await files(join(dependency, 'dist'))).map(file => 'dist/' + file)]) {
    await copy(join(dependency, file), 'app/node_modules/@electric-sql/pglite/' + file);
  }
  const nodeOut = await copy(process.execPath, 'runtime/node');
  await chmod(nodeOut, 0o755);
  await copy(join(root, 'src-tauri', 'licenses', 'node-LICENSE.txt'), 'runtime/node-LICENSE.txt');
  const tauriConf = JSON.parse(await readFile(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));
  const appVersion = String(tauriConf.version || '').trim();
  await writeFile(join(destination, 'app', 'package.json'), JSON.stringify({ name: `${profile.slug}-macos-runtime`, private: true, type: 'module' }, null, 2) + '\n');
  await writeFile(
    join(destination, 'app', 'client-runtime.json'),
    JSON.stringify({
      slug: profile.slug,
      version: appVersion,
      origin: profile.worker.publicOrigin,
      pipePrefix: profile.windows.pipePrefix,
      brandName: profile.brand.name,
      mandatoryUpdates: !profile.isDefault && Boolean(profile.windows.mandatoryUpdates),
      license: !profile.isDefault && profile.license?.enabled && profile.license.endpoint && profile.license.publicKey
        ? {
            enabled: true,
            slug: profile.slug,
            endpoint: profile.license.endpoint,
            publicKey: profile.license.publicKey,
          }
        : { enabled: false },
    }, null, 2) + '\n',
  );
  const records = [];
  for (const path of await files(destination)) {
    const content = await readFile(join(destination, path));
    records.push({ path: slash(path), bytes: content.length, sha256: digest(content) });
  }
  await writeFile(manifestPath, JSON.stringify({
    format: 'repuestos-felix-macos-payload-v1',
    client: profile.slug,
    node: process.versions.node,
    pglite: packageInfo.version,
    architecture: process.arch,
    files: records,
  }, null, 2) + '\n');
  return verifyMacosPayload();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const verifyOnly = args.includes('--verify');
  const slug = resolveClientSlug(args);
  const assetsIdx = args.indexOf('--assets-dir');
  const assetsDir = assetsIdx >= 0 ? args[assetsIdx + 1] : undefined;
  const result = verifyOnly ? await verifyMacosPayload() : await buildMacosPayload({ client: slug, assetsDir });
  console.log(`Paquete macOS verificado (${result.client || slug}, ${result.architecture}): ${result.files.length} archivos; ${(result.files.reduce((total, file) => total + file.bytes, 0) / 1048576).toFixed(1)} MiB.`);
}
