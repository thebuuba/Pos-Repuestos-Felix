import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import { loadClientProfile, resolveClientSlug } from './client-profile.mjs';

const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq > 0) flags[token.slice(2, eq).toLowerCase()] = token.slice(eq + 1);
      else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        flags[token.slice(2).toLowerCase()] = argv[++i];
      } else flags[token.slice(2).toLowerCase()] = true;
    } else if (token.startsWith('-') && token.length > 2) {
      // Compatibilidad con flags estilo PowerShell (-Client, -Usuario, -Rol)
      const key = token.slice(1).toLowerCase();
      if (argv[i + 1] && !argv[i + 1].startsWith('-')) flags[key] = argv[++i];
      else flags[key] = true;
    }
  }
  return flags;
}

function promptSecret(question) {
  return new Promise((resolvePromise) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const origWrite = rl._writeToOutput;
    let muted = false;
    rl._writeToOutput = function write(str) {
      if (muted && str !== '\r\n' && str !== '\n' && str !== '\r') return;
      origWrite.call(this, str);
    };
    rl.question(question, (answer) => {
      muted = false;
      process.stdout.write('\n');
      rl.close();
      resolvePromise(answer);
    });
    muted = true;
  });
}

async function readSecretKey(envFilePath) {
  if (!existsSync(envFilePath)) return '';
  const raw = await readFile(envFilePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\s*SUPABASE_SECRET_KEY\s*=\s*(.+?)\s*$/.exec(line);
    if (!match) continue;
    const candidate = match[1].trim().replace(/^['"]|['"]$/g, '');
    if (candidate && !candidate.includes('REEMPLAZAR')) return candidate;
  }
  return '';
}

async function main() {
  const argv = process.argv.slice(2);
  const flags = parseFlags(argv);
  if (flags.help || flags.h) {
    console.log('Uso: pnpm usuarios:crear -- --usuario <nombre> [--rol dueno|cajero] [--client <slug>]');
    return;
  }
  const slug = resolveClientSlug(argv, flags.client || null);
  const profile = await loadClientProfile(slug);
  const usuario = String(flags.usuario || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{1,39}$/.test(usuario) || usuario.endsWith('.') || usuario.includes('..')) {
    throw new Error('Indica --usuario válido (2–40 letras sin tildes, números, puntos, guiones o guion bajo).');
  }
  const rol = String(flags.rol || 'dueno').trim().toLowerCase();
  if (!['dueno', 'cajero'].includes(rol)) {
    throw new Error('El parámetro --rol debe ser dueno o cajero.');
  }
  const expectedRef = profile.worker.supabaseProjectRef;
  if (!expectedRef || expectedRef.includes('REEMPLAZAR')) {
    throw new Error(`Configura worker.supabaseProjectRef real en clients/${slug}/profile.json.`);
  }
  const envFilePath = resolve(ROOT, profile.worker.envFile);
  const secretKey = await readSecretKey(envFilePath);
  if (!secretKey) {
    throw new Error(`Falta SUPABASE_SECRET_KEY en ${envFilePath}.`);
  }

  let plain = typeof flags.clave === 'string' ? flags.clave : '';
  if (!plain) {
    plain = await promptSecret(`Contraseña para ${usuario} (al menos 6 caracteres): `);
    const confirm = await promptSecret('Repite la contraseña: ');
    if (plain !== confirm) throw new Error('Las contraseñas no coinciden.');
  }
  const chars = [...plain].length;
  const bytes = Buffer.byteLength(plain, 'utf8');
  if (chars < 6 || bytes > 72) {
    throw new Error('Usa al menos 6 caracteres y hasta 72 bytes.');
  }

  const headers = {
    apikey: secretKey,
    'Content-Type': 'application/json; charset=utf-8',
  };
  if (!secretKey.startsWith('sb_secret_')) {
    headers.Authorization = `Bearer ${secretKey}`;
  }
  const response = await fetch(`https://${expectedRef}.supabase.co/auth/v1/admin/users`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      email: `${usuario}@usuarios.repuestosfelix.invalid`,
      password: plain,
      email_confirm: true,
      user_metadata: { nombre_usuario: usuario },
      app_metadata: { acceso_pos: true, rol },
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(`Supabase no confirmó el alta (HTTP ${response.status}): ${result?.msg || result?.message || 'Revisa Usuarios.'}`);
  }
  if (result?.email !== `${usuario}@usuarios.repuestosfelix.invalid` || result?.app_metadata?.acceso_pos !== true) {
    throw new Error('Revisa la cuenta en Supabase. La respuesta no confirmó su acceso al POS.');
  }
  console.log(`Usuario creado en Supabase (${profile.brand.name}): ${usuario} [${rol}]`);
}

main().catch(err => {
  console.error(err.message || err);
  process.exitCode = 1;
});
