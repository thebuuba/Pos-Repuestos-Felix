import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import pg from 'pg';
import {
  buildPaymentReceiptEscPos,
  buildSaleReceiptEscPos,
  buildTestTicketEscPos,
  encodeEscPosText,
  escposDrawerBytes,
  resolveEscPosColumns,
} from '../frontend/src/lib/escpos-printer.js';
import {
  buildRawBtIntentUrl,
  bytesToBase64,
  findUsbPrinterEndpoint,
  normalizeWebPrinterConfig,
} from '../frontend/src/data/web-printer.js';
import { buildOperational } from '../scripts/build-operational.mjs';
import { migrateDatabase } from '../src/db/migrations.js';
import {
  isAllowedBridgeOrigin,
  PRODUCTION_WEB_ORIGIN,
  startHardwareBridge,
} from '../src/desktop/hardware-bridge.js';
import { handleRequest } from '../src/http/app.js';
import { hostingConfig } from '../src/hosting.js';
import { createApp } from '../src/server.js';
import { temporaryPostgres } from './postgres.js';

test('ESC/POS: pulsos RJ11, Base64/RawBT, CP850/ASCII y construcción de tickets', () => {
  assert.deepEqual([...escposDrawerBytes('pin2')], [0x1b, 0x70, 0x00, 0x19, 0xfa]);
  assert.deepEqual([...escposDrawerBytes('pin5')], [0x1b, 0x70, 0x01, 0x19, 0xfa]);
  assert.deepEqual(
    [...escposDrawerBytes('both')],
    [0x1b, 0x70, 0x00, 0x19, 0xfa, 0x1b, 0x70, 0x01, 0x19, 0xfa],
  );
  assert.equal(bytesToBase64(escposDrawerBytes('pin2')), 'G3AAGfo=');
  assert.equal(buildRawBtIntentUrl(escposDrawerBytes('both')), 'rawbt:base64,G3AAGfobcAEZ+g==');

  // CP850 codifica ñ (0xA4), é (0x82), ¡ (0xAD); modo ASCII quita tildes limpiamente.
  const cp850 = encodeEscPosText('¡Félix Piña!', 'cp850');
  assert.ok(cp850.includes(0xad), 'CP850 debe incluir ¡');
  assert.ok(cp850.includes(0x82), 'CP850 debe incluir é');
  assert.ok(cp850.includes(0xa4), 'CP850 debe incluir ñ');
  const ascii = Buffer.from(encodeEscPosText('¡Félix Piña — 100 · ok!', 'ascii')).toString('ascii');
  assert.equal(ascii, '?Felix Pina - 100 - ok!');

  assert.equal(resolveEscPosColumns('Térmica 58 mm', 48), 32);
  assert.equal(resolveEscPosColumns('Térmica 80 mm', 42), 42);
  assert.equal(resolveEscPosColumns('Térmica 80 mm', 48), 48);

  const saleBytes = buildSaleReceiptEscPos({
    sale: {
      invoiceNumber: 'F-000123',
      dateOnly: '2026-12-05',
      customerName: 'Cliente Contado',
      comprobante: 'B02',
      conditionLabel: 'Contado',
      received: 500,
      lines: [
        { quantity: 2, unitPrice: 120, subtotal: 240, product: { name: 'BUJIA NGK ORIGINAL' } },
      ],
      totals: { subtotal: 203.39, itbis: 36.61, discount: 0, total: 240 },
    },
    business: { name: 'Repuestos Félix', rnc: '130-00000-1', address: 'Santo Domingo', phone: '809-555-0000' },
    footer: '¡Gracias por su compra!',
    printFormat: 'Térmica 80 mm',
    charset: 'ascii',
    cut: true,
    openDrawer: true,
    drawerPin: 'pin2',
  });
  assert.equal(saleBytes[0], 0x1b);
  assert.equal(saleBytes[1], 0x40);
  const saleText = Buffer.from(saleBytes).toString('latin1');
  assert.match(saleText, /REPUESTOS FELIX/);
  assert.match(saleText, /F-000123/);
  assert.match(saleText, /BUJIA NGK ORIGINAL/);
  assert.match(saleText, /Devuelta/);
  assert.deepEqual([...saleBytes.slice(-5)], [0x1b, 0x70, 0x00, 0x19, 0xfa]);

  const payBytes = buildPaymentReceiptEscPos({
    receipt: {
      verb: 'Cobrar',
      paymentId: 42,
      document: 'F-000100',
      date: '2026-12-05T15:00:00Z',
      partyLabel: 'Cliente',
      partyName: 'Taller El Maestro',
      method: 'efectivo',
      docAmount: 1000,
      previousBalance: 600,
      amount: 400,
      remainingAfter: 200,
    },
    business: { name: 'Repuestos Félix' },
    charset: 'ascii',
  });
  const payText = Buffer.from(payBytes).toString('latin1');
  assert.match(payText, /RECIBO DE ABONO/);
  assert.match(payText, /AB-000042/);
  assert.match(payText, /MONTO ABONADO/);

  const testBytes = buildTestTicketEscPos({ business: { name: 'Repuestos Félix' }, charset: 'ascii' });
  assert.match(Buffer.from(testBytes).toString('latin1'), /PRUEBA TERMICA WEB/);
});

test('WebUSB/Serial/RawBT y CSP: endpoints, normalización, Permissions-Policy y connect-src loopback', async () => {
  const endpoint = findUsbPrinterEndpoint({
    configuration: {
      configurationValue: 1,
      interfaces: [
        {
          interfaceNumber: 0,
          alternates: [
            { interfaceClass: 0xff, alternateSetting: 0, endpoints: [{ direction: 'out', type: 'bulk', endpointNumber: 3 }] },
          ],
        },
        {
          interfaceNumber: 1,
          alternates: [
            { interfaceClass: 7, alternateSetting: 0, endpoints: [{ direction: 'out', type: 'bulk', endpointNumber: 2 }] },
          ],
        },
      ],
    },
  });
  assert.deepEqual(endpoint, {
    configurationValue: 1,
    interfaceNumber: 1,
    alternateSetting: 0,
    endpointNumber: 2,
  });

  const bad = normalizeWebPrinterConfig({ transport: 'usb', usb: null, baudRate: 123, cols80: 99, pin: 'x', rawbtWsUrl: 'ws://evil.example:40213/' });
  assert.equal(bad.transport, 'none');
  assert.equal(bad.baudRate, 9600);
  assert.equal(bad.cols80, 42);
  assert.equal(bad.pin, 'both');
  assert.equal(bad.rawbtWsUrl, 'ws://127.0.0.1:40213/');

  const rawbtCfg = normalizeWebPrinterConfig({ transport: 'rawbt-intent' });
  assert.equal(rawbtCfg.transport, 'rawbt-intent');

  const hosting = hostingConfig({ PUBLIC_ORIGIN: 'https://pos.example', APP_USERNAME: 'felix', APP_PASSWORD: 'clave-de-pruebas-12345' });
  const res = await handleRequest(
    new Request('https://pos.example/pwa-shell.html', { headers: { 'X-Forwarded-Proto': 'https' } }),
    { pool: { connect() { throw new Error('no db'); } }, hosting, readAsset: () => '<html></html>' },
  );
  const policy = res.headers.get('permissions-policy') || '';
  assert.match(policy, /camera=\(self\)/);
  assert.match(policy, /usb=\(self\)/);
  assert.match(policy, /serial=\(self\)/);
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /connect-src 'self' http:\/\/127\.0\.0\.1:19421 ws:\/\/127\.0\.0\.1:40213 ws:\/\/localhost:40213/);
});

test('Puente Windows local (127.0.0.1): seguridad de origen, PNA preflight, listado, gaveta RJ11 e impresión RAW', async (t) => {
  assert.equal(isAllowedBridgeOrigin(PRODUCTION_WEB_ORIGIN), true);
  assert.equal(isAllowedBridgeOrigin('http://127.0.0.1:41234'), true);
  assert.equal(isAllowedBridgeOrigin('https://sitio-ajeno.example'), false);
  assert.equal(isAllowedBridgeOrigin(''), false);

  const calls = [];
  const bridge = await startHardwareBridge({
    port: 0,
    getSavedConfig: () => ({ printer: 'EPSON TM-T20III', pin: 'pin2', autoOpenOnCash: true }),
    host: {
      async listPrinters() {
        return { printers: ['EPSON TM-T20III', 'Xprinter XP-80C'], defaultPrinter: 'EPSON TM-T20III' };
      },
      async openDrawer(args) {
        calls.push({ op: 'drawer', args });
        return { ok: true, printer: args.printer || 'EPSON TM-T20III' };
      },
      async printRaw(args) {
        calls.push({ op: 'raw', args });
        return { ok: true, printer: args.printer || 'EPSON TM-T20III' };
      },
    },
  });
  assert.ok(bridge, 'El puente de hardware debe iniciar en puerto loopback');
  t.after(() => bridge.stop());

  const base = `http://127.0.0.1:${bridge.port}`;

  // Origen ajeno bloqueado con 403
  const evil = await fetch(`${base}/hardware/status`, { headers: { Origin: 'https://ajeno.example' } });
  assert.equal(evil.status, 403);

  // Preflight OPTIONS con Access-Control-Allow-Private-Network: true para origen oficial
  const pre = await fetch(`${base}/hardware/raw`, {
    method: 'OPTIONS',
    headers: { Origin: PRODUCTION_WEB_ORIGIN, 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), PRODUCTION_WEB_ORIGIN);
  assert.equal(pre.headers.get('access-control-allow-private-network'), 'true');

  // GET /hardware/status devuelve impresoras y config
  const st = await fetch(`${base}/hardware/status`, { headers: { Origin: PRODUCTION_WEB_ORIGIN } });
  assert.equal(st.status, 200);
  const stBody = await st.json();
  assert.equal(stBody.ok, true);
  assert.deepEqual(stBody.printers, ['EPSON TM-T20III', 'Xprinter XP-80C']);

  // POST /hardware/drawer dispara openDrawer con pin guardado/enviado
  const dr = await fetch(`${base}/hardware/drawer`, {
    method: 'POST',
    headers: { Origin: PRODUCTION_WEB_ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ printer: 'Xprinter XP-80C', pin: 'both' }),
  });
  assert.equal(dr.status, 200);
  assert.deepEqual(calls[0], { op: 'drawer', args: { printer: 'Xprinter XP-80C', pin: 'both' } });

  // POST /hardware/raw rechaza Base64 inválido y acepta ESC/POS válido
  const badRaw = await fetch(`${base}/hardware/raw`, {
    method: 'POST',
    headers: { Origin: PRODUCTION_WEB_ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ dataBase64: 'no-es-base64!!!' }),
  });
  assert.equal(badRaw.status, 400);

  const okRaw = await fetch(`${base}/hardware/raw`, {
    method: 'POST',
    headers: { Origin: PRODUCTION_WEB_ORIGIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ dataBase64: bytesToBase64(escposDrawerBytes('pin2')), docName: 'Prueba' }),
  });
  assert.equal(okRaw.status, 200);
  assert.equal(calls[1].op, 'raw');
  assert.equal(calls[1].args.printer, 'EPSON TM-T20III');
  assert.equal(calls[1].args.dataBase64, 'G3AAGfo=');
});

test('E2E v1.2.59: RawBT (App + WS), Puente Windows, WebUSB y correcciones de impresión web', { timeout: 120_000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'felix-web-print-v1259-'));
  const database = await temporaryPostgres();
  let server, pool, browser, bridge;
  t.after(async () => {
    await browser?.close();
    await bridge?.stop();
    if (server) await new Promise((resolve) => server.close(resolve));
    await pool?.end();
    await database.stop();
    await rm(directory, { recursive: true, force: true });
  });

  const admin = new pg.Pool({ connectionString: database.connectionString });
  try { await migrateDatabase(admin); } finally { await admin.end(); }
  await buildOperational(directory);

  const bridgeCalls = [];
  // Usar puerto efímero (0) en pruebas para no colisionar con la app real de Repuestos Félix si está abierta en 19421.
  bridge = await startHardwareBridge({
    port: 0,
    getSavedConfig: () => ({ printer: 'EPSON TM-T20III', pin: 'both', autoOpenOnCash: true }),
    host: {
      async listPrinters() {
        return { printers: ['EPSON TM-T20III', 'Xprinter XP-80C'], defaultPrinter: 'EPSON TM-T20III' };
      },
      async openDrawer(args) {
        bridgeCalls.push({ op: 'drawer', args });
        return { ok: true, printer: args.printer || 'EPSON TM-T20III' };
      },
      async printRaw(args) {
        bridgeCalls.push({ op: 'raw', args });
        return { ok: true, printer: args.printer || 'EPSON TM-T20III' };
      },
    },
  });

  pool = new pg.Pool({ connectionString: database.connectionString, options: '-c role=pos_app' });
  const rawServer = await createApp(pool, { assetsDirectory: pathToFileURL(directory + path.sep) });
  // Agregar el puerto efímero del puente al CSP real del servidor HTTP (sin usar context.route,
  // que cambia IPAddressSpace a público en Chromium y bloquea loopback en modo headless).
  const bridgeUrl = `http://127.0.0.1:${bridge.port}`;
  const rawHandler = rawServer.listeners('request')[0];
  rawServer.removeAllListeners('request');
  rawServer.on('request', (req, res) => {
    const origWriteHead = res.writeHead.bind(res);
    res.writeHead = (statusCode, statusMessage, headers) => {
      const hdrs = typeof statusMessage === 'object' ? statusMessage : headers;
      if (hdrs && typeof hdrs === 'object') {
        for (const k of Object.keys(hdrs)) {
          if (k.toLowerCase() === 'content-security-policy' && typeof hdrs[k] === 'string') {
            hdrs[k] = hdrs[k].replace('http://127.0.0.1:19421', `http://127.0.0.1:19421 ${bridgeUrl}`);
          }
        }
      }
      return typeof statusMessage === 'object'
        ? origWriteHead(statusCode, hdrs)
        : origWriteHead(statusCode, statusMessage, hdrs);
    };
    return rawHandler(req, res);
  });
  server = rawServer;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { databaseId } = await (await fetch(origin + '/api/state')).json();
  const post = async (resource, data) => {
    const res = await fetch(origin + '/api/' + resource, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ databaseId, ...data }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()).result.id;
  };

  const prodId = await post('productos', {
    codigo: '33204',
    referencia: 'Z3000',
    nombre: 'TRANSMISION CG150 ORIGINAL',
    stock: 25,
    costo: 100,
    precio1: 250,
    precio2: 200,
    precio3: 200,
    gravado: true,
  });
  const supId = await post('suplidores', { nombre: 'SUPLIDOR PRUEBA', rnc: '130000001', tel: '8095550001', diasCredito: 30 });
  await post('compras', {
    suplidorId: supId,
    numero: 'FAC-901',
    condicion: 'Credito',
    items: [{
      productoId: prodId,
      versionProducto: 1,
      codigo: '33204',
      nombre: 'TRANSMISION CG150 ORIGINAL',
      cantidad: 5,
      costo: 100,
      precio1: 250,
      precio2: 200,
      precio3: 200,
    }],
  });

  const shotsDir = path.join(process.cwd(), 'dist', 'verification', 'web-print-v1259');
  await mkdir(shotsDir, { recursive: true });

  browser = await chromium.launch({ channel: 'msedge', headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'es-DO' });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });

  await page.addInitScript((injectedBridgeUrl) => {
    window.__FELIX_HARDWARE_BRIDGE_URL__ = injectedBridgeUrl;
    window.__rawbtLinks = [];
    window.__rawbtWsSends = [];
    const origAnchorClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.getAttribute('data-felix-rawbt-link') === 'true') {
        window.__rawbtLinks.push(this.getAttribute('href'));
        return;
      }
      return origAnchorClick.apply(this, arguments);
    };
    const OrigWS = window.WebSocket;
    window.WebSocket = class MockRawBtWS {
      constructor(url) {
        if (!String(url).includes(':40213')) return new OrigWS(url);
        this.url = url;
        this.binaryType = 'blob';
        setTimeout(() => this.onopen?.(), 15);
      }
      send(data) {
        const bytes = Array.from(new Uint8Array(data));
        window.__rawbtWsSends.push({ url: this.url, bytes });
      }
      close() {}
    };

    const readTransfers = () => {
      try { return JSON.parse(sessionStorage.getItem('__mock_usb_transfers') || '[]'); } catch { return []; }
    };
    const pushTransfer = (entry) => {
      const list = readTransfers();
      list.push(entry);
      try { sessionStorage.setItem('__mock_usb_transfers', JSON.stringify(list)); } catch { /* noop */ }
      window.__usbTransfers = list;
    };
    window.__usbTransfers = readTransfers();
    window.__windowPrintCalls = 0;
    window.__printClassSeen = false;
    window.print = () => {
      window.__windowPrintCalls += 1;
      window.__printClassSeen = document.documentElement.classList.contains('pos-printing-receipt');
    };
    const isPaired = () => {
      try { return sessionStorage.getItem('__mock_usb_paired') === '1'; } catch { return false; }
    };
    const setPaired = (v) => {
      try { sessionStorage.setItem('__mock_usb_paired', v ? '1' : '0'); } catch { /* noop */ }
    };
    const fakeDevice = {
      vendorId: 0x04b8,
      productId: 0x0e15,
      serialNumber: 'XPRINTER-80-01',
      manufacturerName: 'Xprinter',
      productName: 'XP-80C Thermal',
      opened: false,
      configuration: {
        configurationValue: 1,
        interfaces: [
          {
            interfaceNumber: 0,
            alternates: [
              {
                interfaceClass: 7,
                alternateSetting: 0,
                endpoints: [{ direction: 'out', type: 'bulk', endpointNumber: 1 }],
              },
            ],
          },
        ],
      },
      configurations: [],
      async open() { this.opened = true; },
      async close() { this.opened = false; },
      async selectConfiguration() {},
      async claimInterface() {},
      async releaseInterface() {},
      async selectAlternateInterface() {},
      async forget() { setPaired(false); },
      async transferOut(ep, data) {
        const bytes = Array.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
        pushTransfer({ ep, bytes });
        return { status: 'ok', bytesWritten: bytes.length };
      },
    };
    const usbMock = {
      async requestDevice() {
        setPaired(true);
        return fakeDevice;
      },
      async getDevices() {
        return isPaired() ? [fakeDevice] : [];
      },
    };
    Object.defineProperty(navigator, 'usb', { value: usbMock, configurable: true });
  }, bridgeUrl);

  // 1. Configuración -> Facturación: probar organización, RawBT App, RawBT WS, Puente Windows y WebUSB
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + '/configuracion?tab=facturacion');
  await page.getByText('Reglas del negocio').waitFor();
  await page.getByText('Hardware e impresión de este equipo').waitFor();
  await page.getByText('Impresora térmica y gaveta RJ11 (Web / PWA / Chromebook)').waitFor();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(shotsDir, 'settings-facturacion-organized-1440-light.png') });

  // Arreglo #3: ThermalTicketSettings reacciona a #billing-printer (58mm / Carta / 80mm)
  await page.locator('#billing-printer').click();
  await page.getByRole('option', { name: 'Térmica 58 mm' }).click();
  await page.getByText(/para tu impresora Térmica 58 mm/).waitFor();
  await page.locator('#billing-printer').click();
  await page.getByRole('option', { name: 'Carta (8.5 x 11)' }).click();
  assert.equal(await page.getByText(/Ajuste del ticket térmico/).count(), 0);
  await page.locator('#billing-printer').click();
  await page.getByRole('option', { name: 'Térmica 80 mm' }).click();
  await page.getByText(/para tu impresora Térmica 80 mm/).waitFor();

  // 1A. Probar RawBT (Chromebook / Android) via rawbt:base64,...
  await page.getByRole('button', { name: 'RawBT (Chromebook / Android)' }).click();
  await page.getByText('Conectada y lista').waitFor();
  await page.getByRole('button', { name: 'Probar gaveta (F12)' }).click();
  await page.getByRole('button', { name: 'Imprimir ticket de prueba' }).click();
  const rawbtLinks = await page.evaluate(() => window.__rawbtLinks);
  assert.equal(rawbtLinks.length, 2);
  assert.equal(rawbtLinks[0], 'rawbt:base64,G3AAGfobcAEZ+g==');
  assert.ok(rawbtLinks[1].startsWith('rawbt:base64,'));
  const rawbtTicketBytes = Buffer.from(rawbtLinks[1].slice('rawbt:base64,'.length), 'base64');
  assert.equal(rawbtTicketBytes[0], 0x1b, 'Ticket ESC/POS debe iniciar con ESC');
  assert.equal(rawbtTicketBytes[1], 0x40, 'Ticket ESC/POS debe iniciar con ESC @');
  assert.match(rawbtTicketBytes.toString('latin1'), /PRUEBA TERMICA WEB/);

  // 1B. Probar RawBT WebSocket (127.0.0.1:40213)
  await page.getByRole('button', { name: 'RawBT WebSocket (40213)' }).click();
  await page.getByRole('button', { name: 'Probar gaveta (F12)' }).click();
  await page.waitForTimeout(150);
  const wsSends = await page.evaluate(() => window.__rawbtWsSends);
  assert.equal(wsSends.length, 1);
  assert.deepEqual(wsSends[0].bytes, [0x1b, 0x70, 0x00, 0x19, 0xfa, 0x1b, 0x70, 0x01, 0x19, 0xfa]);

  // 1C. Probar Puente Windows (local) contra el servidor HTTP loopback real
  await page.getByRole('button', { name: 'Puente Windows (local)' }).click();
  try {
    await page.getByText('Puente Windows conectado').waitFor();
  } catch (err) {
    const alertText = await page.locator('[role="alert"]').allTextContents().catch(() => []);
    throw new Error(`${err.message} | alerts=${JSON.stringify(alertText)} | console=${JSON.stringify(consoleErrors)}`);
  }
  await page.locator('#web-bridge-printer').waitFor();
  await page.mouse.move(0, 0);
  await page.locator('#web-bridge-printer').scrollIntoViewIfNeeded();
  await page.waitForTimeout(260);
  await page.screenshot({ path: path.join(shotsDir, 'settings-windows-bridge-light.png') });
  await page.getByRole('button', { name: 'Probar gaveta (F12)' }).click();
  await page.getByRole('button', { name: 'Imprimir ticket de prueba' }).click();
  await page.waitForTimeout(200);
  assert.equal(bridgeCalls.length, 2);
  assert.equal(bridgeCalls[0].op, 'drawer');
  assert.equal(bridgeCalls[1].op, 'raw');
  assert.ok(Buffer.from(bridgeCalls[1].args.dataBase64, 'base64').toString('latin1').includes('PRUEBA TERMICA WEB'));

  // Verificar vista oscura y móvil 390px sin desbordamiento horizontal
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.mouse.move(0, 0);
  await page.locator('#web-drawer-pin').scrollIntoViewIfNeeded();
  await page.waitForTimeout(260);
  await page.screenshot({ path: path.join(shotsDir, 'settings-web-printer-dark.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(160);
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(mobileOverflow <= 1, `Configuración web no debe desbordar en 390px (overflow=${mobileOverflow}px)`);
  await page.locator('#web-drawer-pin').scrollIntoViewIfNeeded();
  await page.waitForTimeout(120);
  await page.screenshot({ path: path.join(shotsDir, 'settings-web-printer-mobile-dark.png') });
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForTimeout(100);

  // 1D. Probar WebUSB directo + flujo operativo completo en /caja y /ventas
  await page.getByRole('button', { name: 'Conectar impresora USB' }).click();
  await page.getByText('Xprinter XP-80C Thermal').first().waitFor();
  await page.getByRole('button', { name: 'Probar gaveta (F12)' }).click();
  await page.waitForTimeout(120);
  assert.equal(await page.evaluate(() => window.__usbTransfers.length), 1);

  // 2. /caja en Web: abrir turno + botón "Abrir gaveta"
  await page.goto(origin + '/caja');
  await page.getByRole('button', { name: 'Abrir caja', exact: true }).click();
  await page.getByText(/Caja 01 abierta por/).waitFor();
  const drawerBtn = page.getByRole('button', { name: 'Abrir gaveta' });
  await drawerBtn.waitFor();
  await drawerBtn.click();
  await page.getByText('Gaveta abierta').waitFor();
  assert.equal(await page.evaluate(() => window.__usbTransfers.length), 2);

  // 3. /ventas en Web: F12 + venta en efectivo con auto-apertura + impresión ESC/POS directa + respaldo PDF
  await page.goto(origin + '/ventas');
  const search = page.locator('[data-sale-search]');
  await search.waitFor();
  await page.keyboard.press('F12');
  await page.waitForTimeout(200);
  assert.equal(await page.evaluate(() => window.__usbTransfers.length), 3);

  await search.fill('33204');
  await search.press('Enter');
  await page.locator('.sale-cart tbody tr').first().waitFor();
  await page.getByRole('button', { name: 'Exacto', exact: true }).click();
  await page.getByRole('button', { name: /Registrar venta/i }).click();
  await page.getByRole('heading', { name: 'Venta registrada' }).waitFor();
  await page.waitForTimeout(250);
  assert.equal(await page.evaluate(() => window.__usbTransfers.length), 4, 'Cobro en efectivo web debe abrir gaveta automáticamente');

  await page.getByRole('button', { name: 'Imprimir', exact: true }).click();
  await page.getByText('Ticket enviado a la impresora térmica').waitFor();
  assert.equal(await page.evaluate(() => window.__usbTransfers.length), 5);
  assert.equal(await page.evaluate(() => window.__windowPrintCalls), 0);

  await page.getByRole('button', { name: 'Imprimir navegador / PDF' }).click();
  assert.equal(await page.evaluate(() => window.__windowPrintCalls), 1);
  assert.equal(await page.evaluate(() => window.__printClassSeen), true);

  // 4. Modo oscuro + @media print: fondo blanco y overflow visible
  await page.evaluate(() => document.documentElement.classList.add('dark'));
  await page.emulateMedia({ media: 'print' });
  await page.waitForTimeout(100);
  const darkPrintState = await page.evaluate(() => ({
    htmlBg: getComputedStyle(document.documentElement).backgroundColor,
    bodyBg: getComputedStyle(document.body).backgroundColor,
    bodyOverflow: getComputedStyle(document.body).overflow,
    dlgBg: getComputedStyle(document.querySelector('.pos-receipt-dialog')).backgroundColor,
  }));
  assert.equal(darkPrintState.htmlBg, 'rgb(255, 255, 255)');
  assert.equal(darkPrintState.bodyBg, 'rgb(255, 255, 255)');
  assert.equal(darkPrintState.bodyOverflow, 'visible');
  assert.equal(darkPrintState.dlgBg, 'rgb(255, 255, 255)');
  await page.emulateMedia({ media: 'screen' });
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  await page.keyboard.press('Escape');

  // 5. Factura de compra @media print: print:hidden oculta iconos de etiqueta
  await page.goto(origin + '/compras');
  await page.getByRole('table').getByText('FAC-901').first().click();
  await page.getByRole('heading', { name: /Factura de compra/i }).waitFor();
  await page.emulateMedia({ media: 'print' });
  await page.waitForTimeout(100);
  const barcodeColDisplays = await page.evaluate(() =>
    [...document.querySelectorAll('.pos-receipt-document .print\\:hidden')].map((el) => getComputedStyle(el).display),
  );
  assert.ok(barcodeColDisplays.length >= 2);
  assert.ok(barcodeColDisplays.every((d) => d === 'none'));
  await page.emulateMedia({ media: 'screen' });
  await page.keyboard.press('Escape');

  // 6. Etiquetas Code 128: iframe real persistente hasta afterprint
  await page.goto(origin + '/inventario');
  await page.getByRole('table').getByText('TRANSMISION CG150 ORIGINAL').waitFor();
  await page.getByRole('table').getByRole('button', { name: /código de barras|etiqueta/i }).first().click();
  await page.getByRole('heading', { name: /Imprimir códigos de barras/i }).waitFor();
  await page.evaluate(() => {
    const origAppend = document.body.appendChild.bind(document.body);
    document.body.appendChild = (node) => {
      const res = origAppend(node);
      if (node && node.tagName === 'IFRAME' && node.contentWindow) {
        node.contentWindow.print = () => { window.__barcodePrintTriggered = true; };
      }
      return res;
    };
  });
  await page.getByRole('button', { name: /Imprimir.*etiqueta/i }).click();
  await page.waitForTimeout(1200);
  const frameStats = await page.evaluate(() => {
    const f = document.getElementById('felix-barcode-print-frame');
    if (!f) return { exists: false };
    const r = f.getBoundingClientRect();
    return { exists: true, printed: Boolean(window.__barcodePrintTriggered), width: Math.round(r.width), height: Math.round(r.height) };
  });
  assert.equal(frameStats.exists, true);
  assert.equal(frameStats.printed, true);
  assert.ok(frameStats.width > 400 && frameStats.height > 400);
  await page.evaluate(() => {
    document.getElementById('felix-barcode-print-frame')?.contentWindow?.dispatchEvent(new Event('afterprint'));
  });
  assert.equal(await page.evaluate(() => Boolean(document.getElementById('felix-barcode-print-frame'))), false);

  // 7. Modo escritorio Windows: indicador en vivo del Puente Web/PWA en Configuración -> Facturación
  const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'es-DO', serviceWorkers: 'block' });
  t.after(() => desktopCtx.close());
  const desktopPage = await desktopCtx.newPage();
  desktopPage.on('pageerror', (err) => pageErrors.push(err.message));
  await desktopPage.addInitScript(() => {
    window.__FELIX_DESKTOP__ = true;
  });
  await desktopCtx.route('**/api/desktop/printers', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        available: true,
        printers: ['EPSON TM-T20III', 'Xprinter XP-80C'],
        defaultPrinter: 'EPSON TM-T20III',
        config: { printer: 'EPSON TM-T20III', pin: 'both', autoOpenOnCash: true },
        bridge: { active: true, port: 19421 },
      }),
    });
  });
  await desktopPage.goto(origin + '/configuracion?tab=facturacion');
  await desktopPage.getByText('Puente Web / PWA activo · 127.0.0.1:19421').waitFor();
  await desktopPage.locator('#drawer-printer').scrollIntoViewIfNeeded();
  await desktopPage.waitForTimeout(200);
  await desktopPage.screenshot({ path: path.join(shotsDir, 'settings-windows-desktop-bridge-light.png') });

  assert.deepEqual(pageErrors, [], `errores inesperados en página: ${pageErrors.join('; ')}`);
});
