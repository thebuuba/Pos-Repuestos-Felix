import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import pg from 'pg';
import { buildOperational } from '../scripts/build-operational.mjs';
import { migrateDatabase } from '../src/db/migrations.js';
import { createApp } from '../src/server.js';
import { hostingConfig } from '../src/hosting.js';
import { temporaryPostgres } from './postgres.js';

const EVIDENCE_DIR = process.env.V1276_EVIDENCE_DIR || '';

async function assertNoOverflow(page, label) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, `Desbordamiento horizontal en ${label}: ${overflow}px`);
}

test('la versión real es visible y el modal de clientes guarda y recupera la dirección en escritorio y móvil', { timeout: 180_000 }, async (t) => {
  const { version } = JSON.parse(await readFile(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
  assert.equal(typeof version, 'string');
  assert.ok(version.length > 0, 'La configuración de Tauri contiene una versión');

  const assetsDir = await mkdtemp(path.join(tmpdir(), 'felix-version-customer-modal-'));
  let db, admin, pool, server, browser;
  t.after(async () => {
    try {
      await browser?.close();
    } finally {
      try {
        if (server?.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      } finally {
        try {
          await Promise.all([pool?.end(), admin?.end()]);
        } finally {
          try {
            await db?.stop();
          } finally {
            const absolute = path.resolve(assetsDir);
            assert.equal(path.dirname(absolute), path.resolve(tmpdir()));
            assert.ok(path.basename(absolute).startsWith('felix-version-customer-modal-'));
            await rm(absolute, { recursive: true, force: true });
          }
        }
      }
    }
  });

  await buildOperational(assetsDir);
  db = await temporaryPostgres();
  admin = new pg.Pool({ connectionString: db.connectionString });
  await migrateDatabase(admin);
  pool = new pg.Pool({ connectionString: db.connectionString, options: '-c role=pos_app' });
  server = await createApp(pool, {
    assetsDirectory: pathToFileURL(assetsDir + path.sep),
    hosting: hostingConfig({}),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ channel: 'msedge', headless: true });

  if (EVIDENCE_DIR) await mkdir(EVIDENCE_DIR, { recursive: true });
  const shot = async (page, name) => {
    if (EVIDENCE_DIR) await page.screenshot({ path: path.join(EVIDENCE_DIR, name), fullPage: false, animations: 'disabled' });
  };
  const consoleErrors = [];
  const pageErrors = [];
  const trackErrors = (page, label) => {
    page.on('console', message => {
      if (message.type() === 'error') consoleErrors.push(`${label}: ${message.text()}`);
    });
    page.on('pageerror', error => pageErrors.push(`${label}: ${error.message}`));
  };

  const desktop = await browser.newContext({
    viewport: { width: 1440, height: 1000 }, colorScheme: 'light',
    locale: 'es-DO', timezoneId: 'America/Santo_Domingo', reducedMotion: 'reduce',
  });
  const page = await desktop.newPage();
  trackErrors(page, 'Escritorio');
  await page.goto(`${origin}/ventas`);
  await page.locator('main h1').waitFor();
  await page.waitForFunction(() => !document.documentElement.classList.contains('dark'));
  const sidebarVersion = page.locator('#pos-desktop-sidebar [data-app-version]');
  await sidebarVersion.waitFor();
  assert.equal(await sidebarVersion.isVisible(), true);
  assert.ok((await sidebarVersion.innerText()).includes(`v${version}`));
  await shot(page, 'sidebar-version-1440-light.png');

  await page.goto(`${origin}/clientes`);
  await page.getByRole('button', { name: 'Nuevo cliente', exact: true }).click();
  const modal = page.getByRole('dialog', { name: 'Nuevo cliente', exact: true });
  await modal.waitFor();
  assert.equal(await modal.isVisible(), true);
  assert.equal(await modal.getAttribute('data-sheet'), null, 'El modal no es un panel lateral');
  assert.equal(await modal.locator('[data-sheet="true"]').count(), 0);
  // Esperar el fin de las animaciones antes de medir o arrastrar.
  await modal.evaluate(async element => {
    await Promise.all(element.getAnimations().map(animation => animation.finished));
  });
  const box = await modal.boundingBox();
  assert.ok(box, 'El modal tiene dimensiones visibles');
  assert.ok(Math.abs((box.x + box.width / 2) - 720) < 60, 'El modal está centrado horizontalmente');
  const header = await modal.locator('.pos-dialog-drag-header').boundingBox();
  assert.ok(header, 'La cabecera del modal está visible');
  const start = { x: header.x + header.width / 2, y: header.y + header.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 80, start.y + 60, { steps: 10 });
  await page.mouse.up();
  await page.waitForFunction(({ x, y }) => {
    const rect = document.querySelector('[role="dialog"]').getBoundingClientRect();
    return Math.abs(rect.x - x - 80) < 5 && Math.abs(rect.y - y - 60) < 5;
  }, { x: box.x, y: box.y });
  const moved = await modal.boundingBox();
  assert.ok(moved);
  assert.ok(Math.abs(moved.x - box.x - 80) < 5, 'El arrastre desplaza el modal 80px horizontalmente');
  assert.ok(Math.abs(moved.y - box.y - 60) < 5, 'El arrastre desplaza el modal 60px verticalmente');

  const name = 'Cliente Modal Dirección';
  const address = 'Calle Principal #123, Santiago';
  const addressInput = modal.getByLabel(/Dirección/i);
  assert.equal(await addressInput.isVisible(), true);
  await modal.getByLabel(/Nombre/i).fill(name);
  await modal.getByLabel(/Teléfono/i).fill('809-555-7788');
  await addressInput.fill(address);
  await shot(page, 'clientes-modal-1440-light.png');
  await modal.getByRole('button', { name: 'Crear cliente', exact: true }).click();
  await modal.waitFor({ state: 'hidden' });
  const response = await page.request.get(`${origin}/api/state`);
  assert.equal(response.status(), 200);
  const snapshot = await response.json();
  const customer = snapshot.state.clientes.find(item => item.nombre === name);
  assert.ok(customer, 'El cliente se guardó en la base desechable');
  assert.equal(customer.direccion, address);
  // Recargar evita que la comprobación de edición dependa solo del estado local.
  await page.reload();
  const row = page.getByRole('row').filter({ hasText: name });
  await row.getByText(address, { exact: true }).waitFor();
  assert.equal(await row.getByText(address, { exact: true }).isVisible(), true);
  await row.getByRole('button', { name: 'Editar', exact: true }).click();
  const editModal = page.getByRole('dialog', { name: 'Editar cliente', exact: true });
  await editModal.waitFor();
  assert.equal(await editModal.getByLabel(/Dirección/i).inputValue(), address);
  await editModal.getByRole('button', { name: 'Cancelar', exact: true }).click();
  await editModal.waitFor({ state: 'hidden' });

  const mobile = await browser.newContext({
    viewport: { width: 390, height: 844 }, colorScheme: 'dark', isMobile: true, hasTouch: true,
    locale: 'es-DO', timezoneId: 'America/Santo_Domingo', reducedMotion: 'reduce',
  });
  const phone = await mobile.newPage();
  trackErrors(phone, 'Móvil');
  await phone.goto(`${origin}/clientes`);
  await phone.locator('main h1').waitFor();
  if (!await phone.evaluate(() => document.documentElement.classList.contains('dark'))) {
    await phone.getByRole('button', { name: 'Cambiar tema', exact: true }).click();
  }
  await phone.waitForFunction(() => document.documentElement.classList.contains('dark'));
  await assertNoOverflow(phone, '/clientes móvil con modal cerrado');
  await phone.getByRole('button', { name: 'Nuevo cliente', exact: true }).click();
  const phoneModal = phone.getByRole('dialog', { name: 'Nuevo cliente', exact: true });
  await phoneModal.waitFor();
  assert.equal(await phoneModal.getByLabel(/Dirección/i).isVisible(), true);
  await assertNoOverflow(phone, '/clientes móvil con modal abierto');
  await shot(phone, 'clientes-modal-390-dark.png');
  await phoneModal.getByRole('button', { name: 'Cancelar', exact: true }).click();
  await phoneModal.waitFor({ state: 'hidden' });
  await assertNoOverflow(phone, '/clientes móvil después de cerrar el modal');
  await phone.getByRole('navigation', { name: 'Navegación rápida' }).getByRole('button', { name: 'Más', exact: true }).click();
  const more = phone.getByRole('dialog', { name: 'Más opciones', exact: true });
  await more.waitFor();
  const mobileVersion = more.locator('[data-app-version]');
  await mobileVersion.waitFor();
  assert.equal(await mobileVersion.isVisible(), true);
  assert.ok((await mobileVersion.innerText()).includes(`v${version}`));
  await shot(phone, 'mas-version-390-dark.png');

  await desktop.close();
  await mobile.close();
  assert.deepEqual(consoleErrors, [], 'No hay errores de consola');
  assert.deepEqual(pageErrors, [], 'No hay errores de página');
});
