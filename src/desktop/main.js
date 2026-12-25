import { chmod, lstat, mkdir, open, readFile, realpath, stat, unlink } from 'node:fs/promises';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect as connectSocket, createServer as createPipeServer } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { DesktopLedger } from './ledger.js';
import { DesktopEngine } from './engine.js';
import { RemoteClient } from './credentials.js';
import { desktopServer } from './server.js';
import { HARDWARE_BRIDGE_PORT, startHardwareBridge } from './hardware-bridge.js';

const validUpdateStates = new Set(['available', 'downloading', 'installing', 'error', 'checking', 'up_to_date', 'check_error']);

export function parseHostUpdateLine(line) {
  if (typeof line !== 'string' || !line.startsWith('FELIX_UPDATE=')) return null;
  try {
    const raw = JSON.parse(line.slice('FELIX_UPDATE='.length));
    if (!raw || typeof raw !== 'object' || !validUpdateStates.has(raw.state)) return null;
    const version = typeof raw.version === 'string' ? raw.version.trim().slice(0, 40) : '';
    const error = typeof raw.error === 'string' && raw.error.trim() ? raw.error.trim().slice(0, 280) : null;
    return { state: raw.state, version, error };
  } catch {
    return null;
  }
}

const stageLabels = {
  args: 'parámetros de arranque',
  lock: 'acceso exclusivo',
  sqlite: 'base de datos local (SQLite)',
  rebuild: 'carga de datos locales',
  server: 'servidor local',
};

function sanitizeDiagnostic(value) {
  return String(value || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/(?:bearer|token|password|clave|secret|cookie|authorization)\s*[:=]\s*\S+/gi, '[oculto]')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 280);
}

export function formatStartupError(error, stage) {
  const label = stageLabels[stage || error?.startupStage] || 'inicio del POS';
  const code = typeof error?.code === 'string' && error.code ? ` [${error.code}]` : '';
  const causeCode = typeof error?.cause?.code === 'string' && error.cause.code ? ` [${error.cause.code}]` : '';
  const detail = sanitizeDiagnostic(error?.message || error?.name || 'Error inesperado.');
  if (stage === 'server' && (error?.code === 'EADDRINUSE' || error?.code === 'EACCES')) {
    return `Error en ${label}: el puerto guardado del POS no está disponible [${error.code}].`;
  }
  return `Error en ${label}: ${detail}${code || causeCode}`;
}

export function recordStartupError(directory, error, stage) {
  const message = formatStartupError(error, stage);
  if (!directory) return message;
  try {
    mkdirSync(directory, { recursive: true });
    const lines = [
      `Fecha: ${new Date().toISOString()}`,
      `Etapa: ${stage || error?.startupStage || 'desconocida'}`,
      `Diagnostico: ${message}`,
      `Tipo: ${sanitizeDiagnostic(error?.name || 'Error')}`,
    ];
    if (error?.cause?.code) lines.push(`CodigoSQL: ${sanitizeDiagnostic(error.cause.code)}`);
    if (error?.cause?.constraint) lines.push(`Restriccion: ${sanitizeDiagnostic(error.cause.constraint)}`);
    if (error?.cause?.table) lines.push(`Tabla: ${sanitizeDiagnostic(error.cause.table)}`);
    if (error?.cause?.column) lines.push(`Columna: ${sanitizeDiagnostic(error.cause.column)}`);
    writeFileSync(join(directory, 'startup-error.log'), lines.join('\n') + '\n', 'utf8');
  } catch { /* best-effort diagnostic log */ }
  return message;
}

const DEFAULT_CLIENT_RUNTIME = {
  slug: 'repuestos-felix',
  version: '',
  origin: 'https://repuestos-felix-pos.repuestosfelix1994.workers.dev',
  pipePrefix: 'repuestos-felix',
  brandName: 'Repuestos Félix',
  mandatoryUpdates: false,
  license: { enabled: false },
};

export function loadClientRuntime() {
  try {
    const configPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'client-runtime.json');
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      const slug = typeof parsed.slug === 'string' && parsed.slug ? parsed.slug : DEFAULT_CLIENT_RUNTIME.slug;
      const rawLicense = parsed.license && typeof parsed.license === 'object' ? parsed.license : { enabled: false };
      return {
        slug,
        version: typeof parsed.version === 'string' ? parsed.version.trim() : '',
        origin: typeof parsed.origin === 'string' && parsed.origin ? parsed.origin : DEFAULT_CLIENT_RUNTIME.origin,
        pipePrefix: typeof parsed.pipePrefix === 'string' && /^[a-z0-9-]{2,48}$/.test(parsed.pipePrefix)
          ? parsed.pipePrefix
          : DEFAULT_CLIENT_RUNTIME.pipePrefix,
        brandName: typeof parsed.brandName === 'string' && parsed.brandName ? parsed.brandName : DEFAULT_CLIENT_RUNTIME.brandName,
        mandatoryUpdates: slug === 'repuestos-felix' ? false : Boolean(parsed.mandatoryUpdates),
        license: slug === 'repuestos-felix' ? { enabled: false } : rawLicense,
      };
    }
  } catch { /* Development and test runs default to Repuestos Félix runtime settings. */ }
  return { ...DEFAULT_CLIENT_RUNTIME };
}

const activeUnixLocks = new Set();

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function probeUnixSocket(sockPath, timeoutMs = 1500) {
  return new Promise(resolve => {
    let settled = false;
    const finish = alive => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(alive);
    };
    const socket = connectSocket(sockPath);
    const timer = setTimeout(() => finish(true), timeoutMs);
    timer.unref?.();
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function ensurePrivateLockDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  let info = await lstat(dir);
  if (!info.isDirectory() || info.isSymbolicLink() || (uid !== null && info.uid !== uid)) {
    throw new Error('No se pudo asegurar la carpeta privada de bloqueo en macOS.');
  }
  if ((info.mode & 0o077) !== 0) {
    await chmod(dir, 0o700);
    info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink() || (uid !== null && info.uid !== uid) || (info.mode & 0o077) !== 0) {
      throw new Error('No se pudo asegurar la carpeta privada de bloqueo en macOS.');
    }
  }
}

async function acquireGuardFile(guardPath) {
  const token = `${process.pid}:${randomUUID()}`;
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const handle = await open(guardPath, 'wx', 0o600);
      try {
        await handle.writeFile(`${token}\n`, 'utf8');
      } finally {
        await handle.close();
      }
      return async () => {
        const current = await readFile(guardPath, 'utf8').catch(() => '');
        if (current.trim() === token) {
          await unlink(guardPath).catch(() => {});
        }
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const [content, info] = await Promise.all([
          readFile(guardPath, 'utf8').catch(() => ''),
          lstat(guardPath),
        ]);
        const rawPid = content.trim().split(':')[0];
        const ownerPid = /^\d+$/.test(rawPid) ? Number.parseInt(rawPid, 10) : NaN;
        const hasValidPid = Number.isSafeInteger(ownerPid) && ownerPid > 0;
        const staleDeadPid = hasValidPid && !isPidAlive(ownerPid);
        // Never steal a guard whose PID is still alive; only expire an empty/unwritten guard after 5 s.
        const staleUnwritten = !hasValidPid && Date.now() - info.mtimeMs > 5000;
        if (staleDeadPid || staleUnwritten) {
          await unlink(guardPath).catch(() => {});
          continue;
        }
      } catch {
        continue;
      }
      await new Promise(done => setTimeout(done, 50));
    }
  }
  throw new Error('El POS ya está abierto en este equipo o no se pudo reservar su acceso.');
}

async function lockDirectory(directory, pipePrefix = DEFAULT_CLIENT_RUNTIME.pipePrefix) {
  await mkdir(directory, { recursive: true });
  // The OS owns exclusivity and releases it even after an abrupt process exit.
  // A stale PID file cannot safely be deleted by competing startup processes.
  if (process.platform === 'win32') {
    const key = createHash('sha256').update((await realpath(directory)).toLowerCase()).digest('hex');
    const pipe = createPipeServer(socket => socket.destroy());
    await new Promise((done, reject) => {
      pipe.once('error', () => reject(new Error('El POS ya está abierto en este equipo o no se pudo reservar su acceso.')));
      pipe.listen(`\\\\.\\pipe\\${pipePrefix}-${key}`, done);
    });
    return () => new Promise(done => pipe.close(done));
  }
  if (process.platform === 'darwin') {
    const realDir = await realpath(directory);
    const key = createHash('sha256').update(`${pipePrefix}\0${realDir}`).digest('hex').slice(0, 24);
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
    const sockName = `rf-${key}.sock`;
    // macOS sockaddr_un.sun_path is capped at 104 bytes (UTF-8); keep sockets in a private 0700 per-UID directory.
    const primaryDir = join(tmpdir(), `rf-${uid}`);
    const fallbackDir = join('/tmp', `rf-${uid}`);
    const baseDir = Buffer.byteLength(join(primaryDir, sockName), 'utf8') <= 96 ? primaryDir : fallbackDir;
    if (Buffer.byteLength(join(baseDir, sockName), 'utf8') > 96) {
      throw new Error('La ruta temporal de bloqueo en macOS excede el límite permitido.');
    }
    await ensurePrivateLockDir(baseDir);
    const sockPath = join(baseDir, sockName);
    const guardPath = join(baseDir, `rf-${key}.guard`);
    if (activeUnixLocks.has(sockPath)) {
      throw new Error('El POS ya está abierto en este equipo o no se pudo reservar su acceso.');
    }
    const releaseGuard = await acquireGuardFile(guardPath);
    try {
      if (activeUnixLocks.has(sockPath)) {
        throw new Error('El POS ya está abierto en este equipo o no se pudo reservar su acceso.');
      }
      const exists = await lstat(sockPath).then(() => true, () => false);
      if (exists) {
        if (await probeUnixSocket(sockPath)) {
          throw new Error('El POS ya está abierto en este equipo o no se pudo reservar su acceso.');
        }
        await unlink(sockPath).catch(() => {});
      }
      const pipe = createPipeServer(socket => socket.destroy());
      await new Promise((done, reject) => {
        pipe.once('error', () => reject(new Error('El POS ya está abierto en este equipo o no se pudo reservar su acceso.')));
        pipe.listen(sockPath, done);
      });
      let sockStat;
      try {
        await chmod(sockPath, 0o600);
        sockStat = await lstat(sockPath);
        if ((sockStat.mode & 0o077) !== 0) {
          throw new Error('Permisos inseguros en el socket de bloqueo.');
        }
      } catch (permErr) {
        pipe.closeAllConnections?.();
        await new Promise(done => pipe.close(done));
        await unlink(sockPath).catch(() => {});
        throw permErr;
      }
      activeUnixLocks.add(sockPath);
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        activeUnixLocks.delete(sockPath);
        const releaseShutdownGuard = await acquireGuardFile(guardPath).catch(() => null);
        try {
          pipe.closeAllConnections?.();
          await new Promise(done => pipe.close(done));
          const current = await lstat(sockPath).catch(() => null);
          if (current && current.dev === sockStat.dev && current.ino === sockStat.ino) {
            await unlink(sockPath).catch(() => {});
          }
        } finally {
          await releaseShutdownGuard?.();
        }
      };
    } finally {
      await releaseGuard();
    }
  }
  throw new Error('Esta aplicación de escritorio requiere Windows o macOS.');
}

export async function startDesktop({ directory, assetsDirectory, remoteOptions, host, serverOptions } = {}) {
  const clientRuntime = loadClientRuntime();
  let stage = 'lock';
  let release;
  let engine, server;
  try {
    release = await lockDirectory(directory, clientRuntime.pipePrefix);
    stage = 'sqlite';
    const ledger = new DesktopLedger(directory);
    engine = new DesktopEngine(ledger);
    stage = 'rebuild';
    try {
      await engine.rebuild();
    } catch (rebuildError) {
      let recovered = false;
      // Lossless repair for previously inverted movimientos_inventario IDs from prior versions.
      if (ledger.repairInventoryMovementOrder()) {
        try {
          await engine.rebuild();
          recovered = true;
        } catch { /* fall through to safe cache reset when pending === 0 */ }
      }
      if (!recovered && ledger.clearCachedProjection()) {
        // Safe only when pending === 0 and no reconciliation is open: drop corrupt cache and re-sync on launch.
        engine.lastError = 'Se restableció la caché local dañada; conectando para descargar datos actualizados.';
        recovered = true;
      }
      if (!recovered) throw rebuildError;
    }
    stage = 'server';
    const remote = new RemoteClient(ledger, { origin: clientRuntime.origin, appVersion: clientRuntime.version, ...remoteOptions });
    let hardwareBridge = null;
    const serverHost = host
      ? {
          ...host,
          bridgeStatus: () => ({
            active: Boolean(hardwareBridge?.port),
            port: hardwareBridge?.port || HARDWARE_BRIDGE_PORT,
          }),
        }
      : null;
    server = desktopServer(engine, remote, assetsDirectory, serverHost, {
      license: clientRuntime.license,
      mandatoryUpdates: clientRuntime.mandatoryUpdates,
      ...serverOptions,
    });
    const port = ledger.get('port');
    if (port !== null && (!Number.isSafeInteger(port) || port < 1 || port > 65535)) throw new Error('El puerto guardado del POS necesita revisión.');
    // IndexedDB is scoped to the origin. Keep the first assigned port so an
    // uncertain browser request can still replay its UUID after restarting.
    // On first launch, prefer a non-ephemeral local port (39120-39899) to avoid
    // Windows Hyper-V/WinNAT dynamic port exclusions in 49152-65535.
    const listenOn = targetPort => new Promise((done, reject) => {
      const onError = err => { server.off('listening', onListening); reject(err); };
      const onListening = () => { server.off('error', onError); done(); };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(targetPort, '127.0.0.1');
    });
    if (port !== null) {
      await listenOn(port);
    } else {
      const basePort = 39120 + (createHash('sha256').update(String(directory || '')).digest().readUInt16BE(0) % 700);
      let bound = false;
      for (let offset = 0; offset < 25 && !bound; offset++) {
        try { await listenOn(basePort + offset); bound = true; }
        catch (err) { if (err?.code !== 'EADDRINUSE' && err?.code !== 'EACCES') throw err; }
      }
      if (!bound) await listenOn(0);
    }
    ledger.set('port', server.address().port);
    hardwareBridge = await startHardwareBridge({
      host,
      getSavedConfig: () => ledger.get('cashDrawer') || {},
    }).catch(() => null);
    let stopping;
    return { engine, server, hardwareBridge, remote, origin: 'http://127.0.0.1:' + server.address().port,
      stop() { return stopping ||= (async () => { remote.abortAll?.(); if (hardwareBridge) await hardwareBridge.stop().catch(() => {}); server.closeAllConnections(); await new Promise(done => server.close(done)); await engine.close(); await release(); })(); } };
  } catch (error) {
    if (error && typeof error === 'object' && !error.startupStage) error.startupStage = stage;
    server?.close();
    await engine?.close().catch(() => {});
    await release?.().catch(() => {});
    throw error;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    if (!['--data-dir', '--assets'].includes(args[index]) || !args[index + 1]) {
      throw Object.assign(new Error('Opciones de inicio inválidas.'), { startupStage: 'args' });
    }
    options[args[index]] = resolve(args[index + 1]);
  }
  if (!options['--data-dir'] || !options['--assets']) {
    throw Object.assign(new Error('Faltan las carpetas de datos y de la interfaz.'), { startupStage: 'args' });
  }
  try {
    let updateState = null;
    const hostPending = new Map();
    const callHost = (line, timeoutMs = 5000) => new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        hostPending.delete(id);
        reject(new Error('El servicio de escritorio tardó demasiado en responder.'));
      }, timeoutMs);
      timer.unref?.();
      hostPending.set(id, {
        resolve: payload => { clearTimeout(timer); resolve(payload); },
        reject: err => { clearTimeout(timer); reject(err); },
      });
      console.log(line(id));
    });
    const host = {
      updateStatus: () => updateState ? { ...updateState } : null,
      checkUpdate: (silent = false) => {
        if (updateState && ['downloading', 'installing'].includes(updateState.state)) {
          return { ...updateState };
        }
        if (!silent && (!updateState || !['available', 'error'].includes(updateState.state))) {
          updateState = { state: 'checking', version: updateState?.version || '', error: null };
        }
        console.log(silent ? 'FELIX_CHECK_UPDATE_SILENT' : 'FELIX_CHECK_UPDATE');
        return updateState ? { ...updateState } : { state: 'checking', version: '', error: null };
      },
      applyUpdate: () => {
        if (!updateState || !['available', 'error'].includes(updateState.state)) return null;
        updateState = { ...updateState, state: 'downloading', error: null };
        console.log('FELIX_APPLY_UPDATE');
        return { ...updateState };
      },
      listPrinters: async () => {
        const res = await callHost(id => `FELIX_PRINTERS_LIST=${id}`);
        return {
          printers: Array.isArray(res?.printers) ? res.printers : [],
          defaultPrinter: typeof res?.defaultPrinter === 'string' ? res.defaultPrinter : null,
        };
      },
      openDrawer: async ({ printer = '', pin = 'both' } = {}) => {
        const res = await callHost(id => `FELIX_OPEN_DRAWER=${JSON.stringify({ id, printer, pin })}`);
        if (!res?.ok) {
          throw Object.assign(new Error(res?.error || 'No se pudo abrir la gaveta registradora.'), { status: 400 });
        }
        return { ok: true, printer: res.printer || printer || '' };
      },
      printRaw: async ({ printer = '', dataBase64 = '', docName = 'Ticket POS Web' } = {}) => {
        const res = await callHost(
          id => `FELIX_PRINT_RAW=${JSON.stringify({ id, printer, dataBase64, docName })}`,
          10000,
        );
        if (!res?.ok) {
          throw Object.assign(new Error(res?.error || 'No se pudo imprimir en la impresora del equipo.'), { status: 400 });
        }
        return { ok: true, printer: res.printer || printer || '' };
      },
    };
    const app = await startDesktop({ directory: options['--data-dir'], assetsDirectory: options['--assets'], host });
    console.log('FELIX_READY=' + app.origin);
    const stop = () => app.stop().then(() => process.exit(0), () => process.exit(1));
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', line => {
      if (line.startsWith('FELIX_HOST_RESULT=')) {
        try {
          const parsed = JSON.parse(line.slice('FELIX_HOST_RESULT='.length));
          const pending = parsed?.id ? hostPending.get(parsed.id) : null;
          if (pending) {
            hostPending.delete(parsed.id);
            pending.resolve(parsed);
          }
        } catch { /* ignore malformed host line */ }
        return;
      }
      const next = parseHostUpdateLine(line);
      if (next) updateState = next;
    });
    rl.once('close', stop);
  } catch (error) {
    const diagnostic = recordStartupError(options['--data-dir'], error, error?.startupStage);
    console.log('FELIX_ERROR=' + diagnostic);
    console.error(diagnostic);
    process.exitCode = 1;
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => {
  const diagnostic = formatStartupError(error, error?.startupStage || 'args');
  console.log('FELIX_ERROR=' + diagnostic);
  console.error(diagnostic);
  process.exitCode = 1;
});
