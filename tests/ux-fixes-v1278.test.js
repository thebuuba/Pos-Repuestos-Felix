import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import pg from 'pg';
import { buildOperational } from '../scripts/build-operational.mjs';
import { migrateDatabase } from '../src/db/migrations.js';
import { hostingConfig } from '../src/hosting.js';
import { readSnapshot, writeOperation } from '../src/pos/store.js';
import { createApp } from '../src/server.js';
import { temporaryPostgres } from './postgres.js';

const EVIDENCE_DIR = process.env.V1278_EVIDENCE_DIR || '';

async function assertNoOverflow(page, label) {
  const overflow = await page.evaluate(() => Math.max(
    document.documentElement.scrollWidth, document.body.scrollWidth,
  ) - window.innerWidth);
  assert.ok(overflow <= 0, `Desbordamiento horizontal en ${label}: ${overflow}px`);
}

async function setTheme(page, dark) {
  if (await page.evaluate(() => document.documentElement.classList.contains('dark')) !== dark) {
    await page.getByRole('button', { name: 'Cambiar tema', exact: true }).click();
  }
  await page.waitForFunction(expected => document.documentElement.classList.contains('dark') === expected, dark);
}

test('E2E v1.2.78: caja con comas, búsqueda global activa, inventario limpio con códigos alineados, sidebar persistente, bug ventas, total grande a la derecha y versión en configuración', { timeout: 180_000 }, async (t) => {
  const assetsDir = await mkdtemp(path.join(tmpdir(), 'felix-ux-v1278-'));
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
            assert.ok(path.basename(absolute).startsWith('felix-ux-v1278-'));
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
  const initial = await readSnapshot(pool, 'Pruebas v1278');
  const actor = { id: randomUUID(), name: 'Pruebas v1278', role: 'dueno' };
  const write = (urlPath, payload) => writeOperation(pool, 'POST', urlPath,
    { databaseId: initial.databaseId, ...payload }, randomUUID(), 'Pruebas v1278', actor);

  const sampleProducts = [
    { codigo: '33404', nombre: 'BASE COVER MILLERO REVOLUCION Z3000', precio1: '350.00', precio2: '300.00', precio3: '250.00', costo: '200.00', stock: '12', stockMinimo: '5' },
    { codigo: '746007772012', nombre: 'FAROL DEL CG250 RACING LED TAURO', precio1: '1850.00', precio2: '1600.00', precio3: '1400.00', costo: '1100.00', stock: '2', stockMinimo: '5' },
    { codigo: 'A-10', nombre: 'ARANDELA 10 C/GRANDE', precio1: '15.00', precio2: '10.00', precio3: '8.00', costo: '5.00', stock: '0', stockMinimo: '5' },
    { codigo: 'A-2', nombre: 'ARANDELA 2 ESTANDAR', precio1: '10.00', precio2: '8.00', precio3: '6.00', costo: '4.00', stock: '25', stockMinimo: '5' },
    { codigo: 'C', nombre: 'COMPLATIVO PARA EL BUEN CUADRE', precio1: '100.00', precio2: '90.00', precio3: '80.00', costo: '50.00', stock: '10', stockMinimo: '2' },
  ];
  for (const prod of sampleProducts) {
    await write('/api/productos', { ...prod, categoria: 'Frenos', ubicacion: 'A-01', gravado: false });
  }

  server = await createApp(pool, {
    assetsDirectory: pathToFileURL(assetsDir + path.sep),
    hosting: hostingConfig({}),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  if (EVIDENCE_DIR) await mkdir(EVIDENCE_DIR, { recursive: true });

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: 'light',
    locale: 'es-DO',
    timezoneId: 'America/Santo_Domingo',
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(`${baseUrl}/ventas`, { waitUntil: 'networkidle' });
  await page.locator('[data-sale-search]').waitFor();

  // 1. SIDEBAR PERSISTENCE ON LARGE SCREEN (1440px)
  await page.waitForFunction(() => document.querySelector('.pos-layout')?.getAttribute('data-sidebar-expanded') === 'true');
  await page.getByRole('button', { name: 'Contraer menú lateral' }).click();
  await page.waitForFunction(() => document.querySelector('.pos-layout')?.getAttribute('data-sidebar-expanded') === 'false');
  const savedCollapsed = await page.evaluate(() => localStorage.getItem('felix-sidebar-collapsed'));
  assert.equal(savedCollapsed, '1', 'Debe guardar felix-sidebar-collapsed=1 en localStorage');
  await page.reload({ waitUntil: 'networkidle' });
  await page.locator('[data-sale-search]').waitFor();
  const expandedAfterReload = await page.locator('.pos-layout').getAttribute('data-sidebar-expanded');
  assert.equal(expandedAfterReload, 'false', 'La barra lateral debe mantenerse cerrada al recargar en pantalla grande');

  // 2. CAJA: NÚMEROS CON COMA (Fondo inicial y Movimiento) + BÚSQUEDA GLOBAL ACTIVA AL CAMBIAR DE PANEL
  await page.goto(`${baseUrl}/caja`, { waitUntil: 'networkidle' });
  await page.getByLabel('Fondo inicial').waitFor();
  const openingInput = page.getByLabel('Fondo inicial');
  assert.equal(await openingInput.inputValue(), '10,600', 'Fondo inicial debe mostrar coma de miles');
  await openingInput.fill('100.50');
  await page.getByText('Usa pesos enteros sin centavos.').waitFor();
  await openingInput.fill('12,500');
  assert.equal(await openingInput.inputValue(), '12,500', 'Fondo inicial debe aceptar y formatear números con coma');
  await page.getByRole('button', { name: 'Abrir caja', exact: true }).click();
  await page.getByText('Efectivo esperado en caja').waitFor();

  // Movimiento de caja con coma
  await page.getByRole('button', { name: 'Entrada / salida' }).click();
  const moveInput = page.locator('#cash-movement-amount');
  await moveInput.fill('1,500');
  assert.equal(await moveInput.inputValue(), '1,500', 'Movimiento de caja debe aceptar números con coma');
  await page.locator('#cash-movement-description').fill('Prueba coma');
  await page.getByRole('button', { name: /Registrar salida/i }).click();
  await page.getByText('Prueba coma').waitFor();
  await assertNoOverflow(page, 'caja 1440');

  // 3. BÚSQUEDA GLOBAL ACTIVA AL CAMBIAR A OTROS PANELES (excepto Ventas y Compras)
  const globalSearch = page.getByLabel('Buscar en el sistema');
  await page.locator('aside a[href="/clientes"]').click();
  await page.waitForURL('**/clientes');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Buscar en el sistema');
  // Asegurar que no abre el popover vacío automáticamente al navegar
  assert.equal(await page.locator('[role="listbox"][aria-label="Resultados de búsqueda"]').count(), 0);

  await page.locator('aside a[href="/inventario"]').click();
  await page.waitForURL('**/inventario');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Buscar en el sistema');

  // 4. INVENTARIO: SIN BAJO INVENTARIO, SIN UBICACIÓN NI CATEGORÍA, COLUMNA CÓDIGO ALINEADA Y ORDENABLE
  assert.equal(await page.getByText('Bajo inventario').count(), 0, 'No debe existir el panel Bajo inventario');
  assert.equal(await page.getByLabel('Filtrar por categoría').count(), 0, 'No debe existir filtro de categoría');
  assert.equal(await page.getByLabel('Filtrar por ubicación').count(), 0, 'No debe existir filtro de ubicación');
  const invHeaders = await page.locator('.inv-desktop-table thead th').allTextContents();
  assert.ok(invHeaders[0].includes('Código'), `La primera columna debe ser Código, se obtuvo: ${invHeaders[0]}`);
  assert.ok(!invHeaders.some((h) => /Categoría|Ubic\./i.test(h)), `No debe haber columnas Categoría ni Ubic.: ${invHeaders.join(', ')}`);

  // Verificar ordenamiento natural por Código (A-2 antes que A-10)
  await page.locator('.inv-desktop-table thead th button').filter({ hasText: 'Código' }).click();
  const sortedCodes = await page.locator('.inv-desktop-table tbody tr[data-product-row] .inv-product-code').allTextContents();
  const idxA2 = sortedCodes.indexOf('A-2');
  const idxA10 = sortedCodes.indexOf('A-10');
  assert.ok(idxA2 !== -1 && idxA10 !== -1 && idxA2 < idxA10, `A-2 debe ir antes que A-10: ${sortedCodes.join(', ')}`);

  // Verificar alineación vertical de nombres de producto en Inventario
  const nameLefts = await page.locator('.inv-desktop-table tbody tr[data-product-row] .inv-product-name').evaluateAll(
    (els) => els.map((el) => Math.round(el.getBoundingClientRect().left)),
  );
  assert.ok(nameLefts.length >= 4 && new Set(nameLefts).size === 1, `Todos los nombres deben alinearse verticalmente: ${nameLefts.join(', ')}`);

  // Verificar que ProductFormSheet no muestra Categoría ni Ubicación
  await page.getByRole('button', { name: 'Nuevo artículo' }).click();
  await page.getByRole('dialog').waitFor();
  assert.equal(await page.getByRole('dialog').getByLabel('Categoría').count(), 0, 'ProductFormSheet no debe mostrar Categoría');
  assert.equal(await page.getByRole('dialog').getByLabel('Ubicación').count(), 0, 'ProductFormSheet no debe mostrar Ubicación');
  await page.keyboard.press('Escape');
  await assertNoOverflow(page, 'inventario 1440');

  if (EVIDENCE_DIR) {
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'inventario-1440-light.png') });
  }

  // Inventario en 1920×1080 (pantalla 15-16" oscuro)
  await page.setViewportSize({ width: 1920, height: 1080 });
  await setTheme(page, true);
  await page.waitForTimeout(150);
  await assertNoOverflow(page, 'inventario 1920 dark');
  if (EVIDENCE_DIR) {
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'inventario-1920-dark.png') });
  }
  await setTheme(page, false);

  // Inventario en 1024px (pantalla pequeña escritorio) y 390px (móvil)
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.waitForTimeout(150);
  await assertNoOverflow(page, 'inventario 1024');
  if (EVIDENCE_DIR) {
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'inventario-1024-light.png') });
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(150);
  await assertNoOverflow(page, 'inventario 390');
  if (EVIDENCE_DIR) {
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'inventario-390-light.png') });
  }

  // 5. CONFIGURACIÓN: VERSIÓN VISIBLE EN WEB
  await page.setViewportSize({ width: 1366, height: 768 });
  await page.goto(`${baseUrl}/configuracion`, { waitUntil: 'networkidle' });
  const versionBadge = page.locator('[data-settings-version]');
  await versionBadge.waitFor();
  const versionText = await versionBadge.textContent();
  assert.match(versionText || '', /v\d+\.\d+\.\d+/, `Configuración debe mostrar la versión en web: ${versionText}`);
  await assertNoOverflow(page, 'configuracion 1366');
  if (EVIDENCE_DIR) {
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'configuracion-version-1366-light.png') });
  }

  // 6. VENTAS: BUG DE CÓDIGO INEXISTENTE ARREGLADO + TOTAL A LA DERECHA Y MÁS GRANDE + CÓDIGOS ALINEADOS
  await page.locator('aside nav a[href="/ventas"]').click();
  await page.waitForURL('**/ventas');
  await page.locator('[data-sale-search]').waitFor();
  await setTheme(page, true);

  // Agregar 3 artículos con códigos de distinta longitud
  const saleSearch = page.locator('[data-sale-search]');
  for (const code of ['33404', '746007772012', 'C']) {
    await saleSearch.fill(code);
    await page.locator('.sale-search-result').first().waitFor();
    await saleSearch.press('Enter');
  }
  await page.waitForFunction(() => document.querySelectorAll('.sale-cart tbody tr').length === 3);

  // Simular venta de código inexistente (error banner debajo, sin aplastar el buscador)
  await saleSearch.fill('l4572');
  await saleSearch.press('Enter');
  const errEl = page.locator('.sale-search-error');
  await errEl.waitFor();
  const layoutCheck = await page.evaluate(() => {
    const searchInput = document.querySelector('[data-sale-search]')?.getBoundingClientRect();
    const addBtn = document.querySelector('.sale-add-button')?.getBoundingClientRect();
    const errBox = document.querySelector('.sale-search-error')?.getBoundingClientRect();
    const totalEl = document.querySelector('[data-cart-header-total]');
    const totalBox = totalEl?.getBoundingClientRect();
    const titleBox = document.querySelector('.sale-cart-heading h2')?.getBoundingClientRect();
    const vaciarBox = Array.from(document.querySelectorAll('.sale-cart-heading button')).find((b) => b.textContent?.includes('Vaciar'))?.getBoundingClientRect();
    const totalFontSize = totalEl ? parseFloat(getComputedStyle(totalEl).fontSize) : 0;
    const cartNameLefts = Array.from(document.querySelectorAll('.sale-cart tbody .sale-cart-product-name')).map((el) => Math.round(el.getBoundingClientRect().left));
    return {
      searchWidth: searchInput?.width ?? 0,
      searchTop: searchInput?.top ?? 0,
      addTop: addBtn?.top ?? 0,
      errTop: errBox?.top ?? 0,
      totalLeft: totalBox?.left ?? 0,
      titleRight: titleBox?.right ?? 0,
      vaciarLeft: vaciarBox?.left ?? 0,
      totalFontSize,
      cartNameLefts,
    };
  });
  assert.ok(layoutCheck.searchWidth >= 200, `El buscador no debe colapsarse con error (width=${layoutCheck.searchWidth}px)`);
  assert.ok(Math.abs(layoutCheck.searchTop - layoutCheck.addTop) <= 8, 'Buscador y botón Agregar deben seguir alineados en la misma fila');
  assert.ok(layoutCheck.errTop > layoutCheck.searchTop + 20, 'El mensaje de error debe mostrarse debajo de la fila de búsqueda');
  assert.ok(layoutCheck.totalLeft > layoutCheck.titleRight + 150, 'Total debe estar a la derecha en la cabecera de Detalle de la factura');
  assert.ok(layoutCheck.totalFontSize >= 15, `Total debe ser más grande (>=15px), actual: ${layoutCheck.totalFontSize}px`);
  assert.equal(new Set(layoutCheck.cartNameLefts).size, 1, `Nombres en carrito deben alinearse verticalmente: ${layoutCheck.cartNameLefts.join(', ')}`);
  await assertNoOverflow(page, 'ventas 1366 dark con error');

  if (EVIDENCE_DIR) {
    await page.screenshot({ path: path.join(EVIDENCE_DIR, 'ventas-error-y-total-1366-dark.png') });
  }

  assert.deepEqual(pageErrors, [], `Errores de página inesperados: ${pageErrors.join('; ')}`);
});
