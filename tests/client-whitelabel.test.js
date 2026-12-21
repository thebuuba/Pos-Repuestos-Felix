import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import pg from 'pg';
import { buildOperational } from '../scripts/build-operational.mjs';
import { loadClientProfile, validateClientProfile } from '../scripts/client-profile.mjs';
import { migrateDatabase } from '../src/db/migrations.js';
import { hostingConfig } from '../src/hosting.js';
import { createApp } from '../src/server.js';
import { temporaryPostgres } from './postgres.js';

test('Perfil por defecto mantiene Repuestos Félix intacto y otro taller compila sin rastros de Félix', { timeout: 120_000 }, async (t) => {
  const defaultProfile = await loadClientProfile('repuestos-felix');
  assert.equal(defaultProfile.isDefault, true);
  assert.equal(defaultProfile.brand.name, 'Repuestos Félix');
  assert.equal(defaultProfile.brand.logoPrefix, 'Rep.');
  assert.equal(defaultProfile.brand.logoAccent, 'Felix');
  assert.equal(defaultProfile.windows.dataFolder, 'RepuestosFelix');

  const customProfile = validateClientProfile({
    slug: 'taller-progreso',
    brand: {
      name: 'Taller El Progreso',
      shortName: 'El Progreso POS',
      logoPrefix: 'Taller ',
      logoAccent: 'Progreso',
      phone: '809-555-0199',
      description: 'Ventas, inventario, compras, caja y cuentas de Taller El Progreso.',
      themeColor: '#c3131f',
    },
    worker: {
      name: 'taller-progreso-pos',
      accountId: '0123456789abcdef0123456789abcdef',
      hyperdriveId: 'fedcba9876543210fedcba9876543210',
      publicOrigin: 'https://taller-progreso-pos.example.workers.dev',
      databaseLabel: 'Supabase - Taller El Progreso',
      supabaseProjectRef: 'abcdefghijklmnopqrst',
    },
    windows: {
      productName: 'Taller El Progreso',
      windowTitle: 'Taller El Progreso',
      identifier: 'com.tallerelprogreso.pos',
      startMenuFolder: 'Taller El Progreso',
      dataFolder: 'TallerElProgreso',
      pipePrefix: 'taller-progreso',
      installerPrefix: 'Taller-El-Progreso',
    },
  }, 'taller-progreso');

  const assetsDir = await mkdtemp(path.join(tmpdir(), 'felix-whitelabel-'));
  let db, admin, pool, server, browser;
  t.after(async () => {
    try { await browser?.close(); } finally {
      try {
        if (server?.listening) await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      } finally {
        try { await Promise.all([pool?.end(), admin?.end()]); } finally {
          try { await db?.stop(); } finally {
            await rm(assetsDir, { recursive: true, force: true });
          }
        }
      }
    }
  });

  await buildOperational(assetsDir, { profile: customProfile });

  // Verificar artefactos estáticos compilados para el taller nuevo
  const indexHtml = await readFile(path.join(assetsDir, 'index.html'), 'utf8');
  const loginHtml = await readFile(path.join(assetsDir, 'login.html'), 'utf8');
  const manifest = JSON.parse(await readFile(path.join(assetsDir, 'manifest.webmanifest'), 'utf8'));

  assert.equal(existsSync(path.join(assetsDir, 'assets', 'brand', 'repuestos-felix.jpg')), false, 'No debe incluir la foto de Repuestos Félix');
  assert.match(indexHtml, /<title>Taller El Progreso<\/title>/);
  assert.match(indexHtml, /<h1>El Progreso POS<\/h1>/);
  assert.doesNotMatch(indexHtml, /Repuestos Félix|Félix POS|829-782-3872/i);
  assert.match(loginHtml, /Iniciar sesión · Taller El Progreso/);
  assert.match(loginHtml, /Accede al sistema de Taller El Progreso\./);
  assert.match(loginHtml, /809-555-0199/);
  assert.doesNotMatch(loginHtml, /Repuestos Félix|Félix POS|REP\.<em>FELIX<\/em>|829-782-3872/i);
  assert.equal(manifest.name, 'Taller El Progreso');
  assert.equal(manifest.short_name, 'El Progreso POS');
  assert.doesNotMatch(manifest.description, /Félix|Felix/i);

  // Levantar POS con base de datos desechable inicializada con el nombre del nuevo taller
  db = await temporaryPostgres();
  admin = new pg.Pool({ connectionString: db.connectionString });
  await migrateDatabase(admin);
  await admin.query(`UPDATE configuracion SET empresa = $1, tel = $2 WHERE id = 1`, ['TALLER EL PROGRESO', '809-555-0199']);
  pool = new pg.Pool({ connectionString: db.connectionString, options: '-c role=pos_app' });

  server = await createApp(pool, {
    assetsDirectory: pathToFileURL(assetsDir + path.sep),
    hosting: hostingConfig({}),
    databaseLabel: 'Supabase - Taller El Progreso',
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
    locale: 'es-DO',
    timezoneId: 'America/Santo_Domingo',
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();

  await page.goto(`${origin}/ventas`, { waitUntil: 'networkidle' });
  await page.locator('[data-sale-search]').waitFor();

  assert.equal(await page.title(), 'TALLER EL PROGRESO');
  const sidebarText = await page.locator('#pos-desktop-sidebar').innerText();
  assert.match(sidebarText, /TALLER\s*PROGRESO/i);
  assert.match(sidebarText, /809-555-0199/);
  assert.match(sidebarText, /El Progreso POS/);
  assert.doesNotMatch(sidebarText, /Félix|Felix|829-782-3872/i);

  // Cambiar nombre y teléfono en vivo desde Configuración -> Negocio y verificar que la marca se actualiza al instante
  await page.goto(`${origin}/configuracion`, { waitUntil: 'networkidle' });
  await page.locator('#business-name').waitFor();
  await page.locator('#business-name').fill('AUTO REPUESTOS NORTE');
  await page.locator('#business-phone').fill('809-555-7777');
  await page.getByRole('button', { name: 'Guardar cambios', exact: true }).click();
  await page.waitForFunction(() => document.title === 'AUTO REPUESTOS NORTE');
  const updatedSidebar = await page.locator('#pos-desktop-sidebar').innerText();
  assert.match(updatedSidebar, /AUTO REPUESTOS\s*NORTE/i);
  assert.match(updatedSidebar, /809-555-7777/);
  assert.doesNotMatch(updatedSidebar, /Félix|Felix/i);
});
