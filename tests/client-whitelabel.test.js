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

  // Personalizar el color del sistema (paleta + color libre), verificar claro/oscuro y persistencia al recargar
  await page.getByRole('radio', { name: /Azul taller/i }).click();
  await page.getByRole('button', { name: 'Guardar color', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.style.getPropertyValue('--primary').includes('224'));
  // Esperar que terminen las transiciones CSS (150ms) antes de verificar color computado y capturas
  await page.waitForTimeout(300);
  const savedPrimaryLight = await page.evaluate(() => document.documentElement.style.getPropertyValue('--primary').trim());
  assert.match(savedPrimaryLight, /^224\s/, `Debe aplicar HSL azul en modo claro, obtenido: ${savedPrimaryLight}`);
  const lightRgb = await page.evaluate(() => {
    const activeLink = document.querySelector('#pos-desktop-sidebar a[aria-current="page"]');
    return activeLink ? getComputedStyle(activeLink).backgroundColor : '';
  });
  const lightMatch = lightRgb.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
  assert.ok(lightMatch && Number(lightMatch[3]) > Number(lightMatch[1]), `Sidebar activo en modo claro debe ser azulado, obtenido: ${lightRgb}`);

  if (process.env.THEME_COLOR_EVIDENCE_DIR) {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(process.env.THEME_COLOR_EVIDENCE_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.THEME_COLOR_EVIDENCE_DIR, 'color-azul-light.png') });
  }

  // Cambiar a modo oscuro y verificar adaptación de luminancia del color elegido
  await page.getByRole('button', { name: 'Cambiar tema', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
  await page.waitForTimeout(300);
  const savedPrimaryDark = await page.evaluate(() => document.documentElement.style.getPropertyValue('--primary').trim());
  assert.match(savedPrimaryDark, /^224\s/, `Debe conservar el matiz azul adaptado en modo oscuro: ${savedPrimaryDark}`);
  const darkRgb = await page.evaluate(() => {
    const activeLink = document.querySelector('#pos-desktop-sidebar a[aria-current="page"]');
    return activeLink ? getComputedStyle(activeLink).backgroundColor : '';
  });
  const darkMatch = darkRgb.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
  assert.ok(darkMatch && Number(darkMatch[3]) > Number(darkMatch[1]) && Number(darkMatch[3]) < 120, `Sidebar activo en modo oscuro debe ser azul oscuro, obtenido: ${darkRgb}`);

  if (process.env.THEME_COLOR_EVIDENCE_DIR) {
    await page.screenshot({ path: path.join(process.env.THEME_COLOR_EVIDENCE_DIR, 'color-azul-dark.png') });
  }

  // Recargar y comprobar que persiste desde la base de datos (sin parpadeo)
  await page.reload({ waitUntil: 'networkidle' });
  await page.locator('#theme-accent-hex').waitFor();
  assert.equal(await page.locator('#theme-accent-hex').inputValue(), '#1D4ED8');
  const afterReloadPrimary = await page.evaluate(() => document.documentElement.style.getPropertyValue('--primary').trim());
  assert.match(afterReloadPrimary, /^224\s/);

  if (process.env.THEME_COLOR_EVIDENCE_DIR) {
    await page.goto(`${origin}/ventas`, { waitUntil: 'networkidle' });
    await page.locator('[data-sale-search]').waitFor();
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(process.env.THEME_COLOR_EVIDENCE_DIR, 'ventas-azul-dark.png') });
    await page.goto(`${origin}/configuracion`, { waitUntil: 'networkidle' });
    await page.locator('#theme-accent-hex').waitFor();
  }

  // Probar color libre por código hex (#059669 verde esmeralda)
  await page.locator('#theme-accent-hex').fill('#059669');
  await page.getByRole('button', { name: 'Guardar color', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.style.getPropertyValue('--primary').includes('161'));

  // Restaurar rojo clásico original
  await page.getByRole('button', { name: 'Restaurar rojo original', exact: true }).click();
  await page.waitForFunction(() => document.documentElement.style.getPropertyValue('--primary').trim() === '');
});
