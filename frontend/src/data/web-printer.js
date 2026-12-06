// Transporte unificado ESC/POS desde navegador para TODAS las computadoras en la web:
// - RawBT App / Intent (`rawbt:base64,...`) -> Chromebook (ChromeOS) y Android
// - RawBT WebSocket (`ws://127.0.0.1:40213/`) -> RawBT silencioso en ChromeOS / PC
// - Puente Windows local (`http://127.0.0.1:19421`) -> Chrome / Edge en Windows usando el spooler vía app local
// - WebUSB y Web Serial -> conexión USB / COM directa sin software adicional
import { escposDrawerBytes } from '../lib/escpos-printer.js';

const STORAGE_KEY = 'felix-web-printer-v1';
const USB_PRINTER_CLASS = 7;
export const DEFAULT_RAWBT_WS_URL = 'ws://127.0.0.1:40213/';
export const DEFAULT_WINDOWS_BRIDGE_URL = 'http://127.0.0.1:19421';

const VALID_TRANSPORTS = ['none', 'rawbt-intent', 'rawbt-ws', 'windows-bridge', 'usb', 'serial'];
const ALLOWED_RAWBT_WS = new Set(['ws://127.0.0.1:40213/', 'ws://localhost:40213/']);

export const DEFAULT_WEB_PRINTER_CONFIG = Object.freeze({
  transport: 'none', // 'none' | 'rawbt-intent' | 'rawbt-ws' | 'windows-bridge' | 'usb' | 'serial'
  usb: null, // { vendorId, productId, serialNumber, productName, manufacturerName }
  serial: null, // { usbVendorId, usbProductId, label }
  rawbtWsUrl: DEFAULT_RAWBT_WS_URL,
  bridgePrinter: '',
  baudRate: 9600,
  pin: 'both', // 'both' | 'pin2' | 'pin5'
  autoOpenOnCash: true,
  directPrintReceipts: true,
  autoCut: true,
  cols80: 42, // 42 | 48
  charset: 'cp850', // 'cp850' | 'ascii'
});

const listeners = new Set();
let activeUsbDevice = null;
let activeSerialPort = null;
let ioQueue = Promise.resolve();

function emitChange() {
  for (const fn of listeners) {
    try { fn(); } catch { /* noop */ }
  }
}

export function subscribeWebPrinter(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function resolveWindowsBridgeUrl() {
  if (typeof window !== 'undefined' && typeof window.__FELIX_HARDWARE_BRIDGE_URL__ === 'string') {
    try {
      const parsed = new URL(window.__FELIX_HARDWARE_BRIDGE_URL__);
      if (parsed.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(parsed.hostname)) {
        return parsed.origin;
      }
    } catch { /* usar predeterminado */ }
  }
  return DEFAULT_WINDOWS_BRIDGE_URL;
}

export function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64');
  }
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < arr.length; i += CHUNK) {
    binary += String.fromCharCode(...arr.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export function buildRawBtIntentUrl(bytes) {
  return 'rawbt:base64,' + bytesToBase64(bytes);
}

export function webHardwareCapabilities() {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return { supported: false, usb: false, serial: false, rawbt: false, windowsBridge: false, secureContext: false, isChromeOs: false, isAndroid: false, isWindows: false };
  }
  const ua = navigator.userAgent || '';
  const isChromeOs = /\bCrOS\b/i.test(ua);
  const isAndroid = /\bAndroid\b/i.test(ua);
  const isWindows = /\bWindows\b/i.test(ua);
  const secureContext = Boolean(window.isSecureContext);
  const usb = secureContext && Boolean(navigator.usb && typeof navigator.usb.requestDevice === 'function');
  const serial = secureContext && Boolean(navigator.serial && typeof navigator.serial.requestPort === 'function');
  const rawbt = true;
  const windowsBridge = true;
  return {
    supported: true,
    usb,
    serial,
    rawbt,
    windowsBridge,
    secureContext,
    isChromeOs,
    isAndroid,
    isWindows,
  };
}

export function normalizeWebPrinterConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const transport = VALID_TRANSPORTS.includes(src.transport) ? src.transport : 'none';
  const pin = ['both', 'pin2', 'pin5'].includes(src.pin) ? src.pin : 'both';
  const baudRate = [9600, 19200, 38400, 57600, 115200].includes(Number(src.baudRate)) ? Number(src.baudRate) : 9600;
  const cols80 = Number(src.cols80) === 48 ? 48 : 42;
  const charset = src.charset === 'ascii' ? 'ascii' : 'cp850';
  const rawbtWsUrl = ALLOWED_RAWBT_WS.has(src.rawbtWsUrl) ? src.rawbtWsUrl : DEFAULT_RAWBT_WS_URL;
  const bridgePrinter = typeof src.bridgePrinter === 'string' ? src.bridgePrinter.trim().slice(0, 260) : '';
  const usb = transport === 'usb' && src.usb && Number.isInteger(src.usb.vendorId) && Number.isInteger(src.usb.productId)
    ? {
        vendorId: src.usb.vendorId,
        productId: src.usb.productId,
        serialNumber: typeof src.usb.serialNumber === 'string' ? src.usb.serialNumber : '',
        productName: typeof src.usb.productName === 'string' ? src.usb.productName : '',
        manufacturerName: typeof src.usb.manufacturerName === 'string' ? src.usb.manufacturerName : '',
      }
    : null;
  const serial = transport === 'serial'
    ? {
        usbVendorId: Number.isInteger(src.serial?.usbVendorId) ? src.serial.usbVendorId : null,
        usbProductId: Number.isInteger(src.serial?.usbProductId) ? src.serial.usbProductId : null,
        label: typeof src.serial?.label === 'string' ? src.serial.label : 'Puerto Serial / COM',
      }
    : null;
  return {
    transport: (transport === 'usb' && !usb) ? 'none' : transport,
    usb,
    serial,
    rawbtWsUrl,
    bridgePrinter,
    baudRate,
    pin,
    autoOpenOnCash: src.autoOpenOnCash !== false,
    directPrintReceipts: src.directPrintReceipts !== false,
    autoCut: src.autoCut !== false,
    cols80,
    charset,
  };
}

export function loadWebPrinterConfig() {
  if (typeof window === 'undefined') return { ...DEFAULT_WEB_PRINTER_CONFIG };
  try {
    const raw = window.localStorage?.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_WEB_PRINTER_CONFIG };
    return normalizeWebPrinterConfig(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_WEB_PRINTER_CONFIG };
  }
}

export function saveWebPrinterConfig(patch) {
  const next = normalizeWebPrinterConfig({ ...loadWebPrinterConfig(), ...patch });
  if (typeof window !== 'undefined') {
    try {
      window.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      /* Ignore storage quota/privacy errors. */
    }
  }
  emitChange();
  return next;
}

export function formatUsbDeviceLabel(info) {
  if (!info) return 'Impresora USB';
  const parts = [info.manufacturerName, info.productName].map(s => String(s || '').trim()).filter(Boolean);
  if (parts.length) return parts.join(' ');
  if (Number.isInteger(info.vendorId) && Number.isInteger(info.productId)) {
    const vid = info.vendorId.toString(16).padStart(4, '0').toUpperCase();
    const pid = info.productId.toString(16).padStart(4, '0').toUpperCase();
    return `Impresora USB (${vid}:${pid})`;
  }
  return 'Impresora USB';
}

export function formatWebPrinterLabel(cfg = loadWebPrinterConfig()) {
  if (cfg.transport === 'rawbt-intent') return 'RawBT (Chromebook / Android)';
  if (cfg.transport === 'rawbt-ws') return 'RawBT WebSocket (127.0.0.1:40213)';
  if (cfg.transport === 'windows-bridge') {
    return cfg.bridgePrinter ? `Puente Windows · ${cfg.bridgePrinter}` : 'Puente Windows (predeterminada)';
  }
  if (cfg.transport === 'usb' && cfg.usb) return formatUsbDeviceLabel(cfg.usb);
  if (cfg.transport === 'serial') return cfg.serial?.label || 'Puerto Serial / COM';
  return '';
}

export function isWebPrinterConfigured(cfg = loadWebPrinterConfig()) {
  if (cfg.transport === 'usb') return Boolean(cfg.usb);
  return cfg.transport !== 'none';
}

function enqueueIo(task) {
  const run = ioQueue.then(task, task);
  ioQueue = run.catch(() => {});
  return run;
}

function isWindowsUa() {
  return typeof navigator !== 'undefined' && /Windows/i.test(navigator.userAgent || '');
}

function friendlyHardwareError(err, transport = 'usb') {
  const name = err?.name || '';
  const msg = String(err?.message || '');
  if (name === 'NotFoundError') {
    return transport === 'serial'
      ? 'No se seleccionó ningún puerto serial/COM.'
      : 'No se seleccionó ninguna impresora USB. Si no aparece en la lista, usa «Buscar todos los USB».';
  }
  if (name === 'SecurityError' || /access denied|unable to claim|claiminterface/i.test(msg)) {
    if (transport === 'usb' && isWindowsUa()) {
      return 'Windows bloqueó WebUSB porque el driver nativo está activo. En PCs Windows usa «Puente Windows (local)» con la app abierta/minimizada, o «Puerto Serial / COM».';
    }
    return 'El sistema operativo tiene ocupada la impresora USB. En Chromebook puedes usar «RawBT (Chromebook / Android)» o liberar la impresora en Ajustes.';
  }
  if (name === 'NetworkError' || /disconnected|transfer|device was disconnected/i.test(msg)) {
    return 'La impresora térmica se desconectó o está apagada. Verifica el cable USB y la corriente.';
  }
  return msg || 'No se pudo comunicar con la impresora térmica desde el navegador.';
}

/**
 * Encuentra la interfaz y endpoint Bulk OUT de una impresora USB (ESC/POS).
 */
export function findUsbPrinterEndpoint(device) {
  const configs = device?.configuration ? [device.configuration] : (device?.configurations || []);
  let fallback = null;
  for (const config of configs) {
    for (const iface of config.interfaces || []) {
      for (const alt of iface.alternates || []) {
        const outEp = (alt.endpoints || []).find(ep => ep.direction === 'out' && ep.type === 'bulk');
        if (!outEp) continue;
        const candidate = {
          configurationValue: config.configurationValue,
          interfaceNumber: iface.interfaceNumber,
          alternateSetting: alt.alternateSetting,
          endpointNumber: outEp.endpointNumber,
        };
        if (alt.interfaceClass === USB_PRINTER_CLASS) return candidate;
        if (!fallback) fallback = candidate;
      }
    }
  }
  return fallback;
}

async function resolveUsbDevice(cfg) {
  const caps = webHardwareCapabilities();
  if (!caps.usb) throw new Error('Este navegador no soporta WebUSB.');
  if (activeUsbDevice && activeUsbDevice.vendorId === cfg.usb?.vendorId && activeUsbDevice.productId === cfg.usb?.productId) {
    return activeUsbDevice;
  }
  const devices = await navigator.usb.getDevices();
  if (!devices.length) return null;
  if (cfg.usb) {
    const exact = devices.find(d =>
      d.vendorId === cfg.usb.vendorId &&
      d.productId === cfg.usb.productId &&
      (!cfg.usb.serialNumber || d.serialNumber === cfg.usb.serialNumber),
    );
    if (exact) {
      activeUsbDevice = exact;
      return exact;
    }
    const byIds = devices.find(d => d.vendorId === cfg.usb.vendorId && d.productId === cfg.usb.productId);
    if (byIds) {
      activeUsbDevice = byIds;
      return byIds;
    }
  }
  return null;
}

async function resolveSerialPort(cfg) {
  const caps = webHardwareCapabilities();
  if (!caps.serial) throw new Error('Este navegador no soporta Web Serial.');
  if (activeSerialPort) return activeSerialPort;
  const ports = await navigator.serial.getPorts();
  if (!ports.length) return null;
  if (cfg.serial?.usbVendorId != null && cfg.serial?.usbProductId != null) {
    const match = ports.find(p => {
      const info = p.getInfo?.() || {};
      return info.usbVendorId === cfg.serial.usbVendorId && info.usbProductId === cfg.serial.usbProductId;
    });
    if (match) {
      activeSerialPort = match;
      return match;
    }
  }
  activeSerialPort = ports[0];
  return activeSerialPort;
}

async function writeBytesToUsbDevice(device, bytes) {
  let claimedInterface = null;
  const wasOpen = Boolean(device.opened);
  try {
    if (!device.opened) await device.open();
    if (!device.configuration) {
      const firstConfig = device.configurations?.[0]?.configurationValue ?? 1;
      await device.selectConfiguration(firstConfig);
    }
    const ep = findUsbPrinterEndpoint(device);
    if (!ep) {
      throw new Error('El dispositivo USB elegido no expone un canal de impresión térmica (Bulk OUT).');
    }
    await device.claimInterface(ep.interfaceNumber);
    claimedInterface = ep.interfaceNumber;
    if (typeof device.selectAlternateInterface === 'function' && ep.alternateSetting != null) {
      try { await device.selectAlternateInterface(ep.interfaceNumber, ep.alternateSetting); } catch { /* opcional */ }
    }
    if (bytes && bytes.length > 0) {
      const CHUNK = 1024;
      for (let offset = 0; offset < bytes.length; offset += CHUNK) {
        const slice = bytes.subarray(offset, offset + CHUNK);
        const res = await device.transferOut(ep.endpointNumber, slice);
        if (res && res.status && res.status !== 'ok') {
          throw new Error(`La impresora devolvió estado USB "${res.status}".`);
        }
      }
    }
  } finally {
    if (claimedInterface !== null) {
      try { await device.releaseInterface(claimedInterface); } catch { /* noop */ }
    }
    if (!wasOpen && device.opened) {
      try { await device.close(); } catch { /* noop */ }
    }
  }
}

async function writeBytesToSerialPort(port, bytes, baudRate = 9600) {
  const wasOpen = Boolean(port.writable);
  let writer = null;
  try {
    if (!wasOpen) await port.open({ baudRate });
    if (!port.writable) throw new Error('El puerto serial no está disponible para escritura.');
    if (bytes && bytes.length > 0) {
      writer = port.writable.getWriter();
      const CHUNK = 256;
      for (let offset = 0; offset < bytes.length; offset += CHUNK) {
        await writer.write(bytes.subarray(offset, offset + CHUNK));
      }
    }
  } finally {
    if (writer) {
      try { writer.releaseLock(); } catch { /* noop */ }
    }
    if (!wasOpen) {
      try { await port.close(); } catch { /* noop */ }
    }
  }
}

function sendViaRawBtIntent(bytes) {
  if (typeof document === 'undefined') {
    throw new Error('RawBT requiere ejecutarse en un navegador.');
  }
  const uri = buildRawBtIntentUrl(bytes);
  // Usar un enlace temporal oculto evita recargar o abandonar la SPA del POS.
  const link = document.createElement('a');
  link.href = uri;
  link.style.display = 'none';
  link.setAttribute('data-felix-rawbt-link', 'true');
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    if (link.parentNode) link.parentNode.removeChild(link);
  }
  return { ok: true, printer: 'RawBT (App)', transport: 'rawbt-intent', uri };
}

function sendViaRawBtWebSocket(bytes, wsUrl = DEFAULT_RAWBT_WS_URL) {
  const target = ALLOWED_RAWBT_WS.has(wsUrl) ? wsUrl : DEFAULT_RAWBT_WS_URL;
  return new Promise((resolve, reject) => {
    if (typeof WebSocket === 'undefined') {
      reject(new Error('Este navegador no soporta WebSocket local para RawBT.'));
      return;
    }
    let settled = false;
    let ws;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws?.close(); } catch { /* noop */ }
      reject(new Error('No se pudo conectar con RawBT WebSocket (puerto 40213). Activa el servidor WebSocket en RawBT o usa el modo «RawBT (Chromebook / Android)».'));
    }, 4000);
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      fn(value);
    };
    try {
      ws = new WebSocket(target);
      ws.binaryType = 'arraybuffer';
    } catch {
      finish(reject, new Error('No se pudo abrir RawBT WebSocket (127.0.0.1:40213).'));
      return;
    }
    ws.onopen = () => {
      try {
        const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        ws.send(buffer);
        const startedAt = Date.now();
        const waitDrain = () => {
          if (settled) return;
          const remaining = typeof ws.bufferedAmount === 'number' ? ws.bufferedAmount : 0;
          if (remaining > 0 && Date.now() - startedAt < 1500) {
            window.setTimeout(waitDrain, 25);
            return;
          }
          window.setTimeout(() => {
            finish(resolve, { ok: true, printer: 'RawBT WebSocket', transport: 'rawbt-ws' });
            try { ws.close(1000, 'ok'); } catch { /* noop */ }
          }, 40);
        };
        waitDrain();
      } catch {
        try { ws.close(); } catch { /* noop */ }
        finish(reject, new Error('No se pudieron enviar los datos a RawBT WebSocket.'));
      }
    };
    ws.onerror = () => {
      finish(reject, new Error('No se pudo conectar con RawBT WebSocket (127.0.0.1:40213). Verifica que el servidor WebSocket de RawBT esté activo o usa «RawBT (Chromebook / Android)».'));
    };
    ws.onclose = () => {
      finish(reject, new Error('RawBT WebSocket cerró la conexión antes de completar el envío (puerto 40213).'));
    };
  });
}

export async function probeWindowsBridge({ timeoutMs = 2500 } = {}) {
  const baseUrl = resolveWindowsBridgeUrl();
  const controller = new AbortController();
  const timer = typeof window !== 'undefined'
    ? window.setTimeout(() => controller.abort(), timeoutMs)
    : setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl}/hardware/status`, {
      method: 'GET',
      mode: 'cors',
      cache: 'no-store',
      targetAddressSpace: 'loopback',
      signal: controller.signal,
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body?.ok) {
      return { available: false, printers: [], defaultPrinter: null, config: null };
    }
    return {
      available: true,
      printers: Array.isArray(body.printers) ? body.printers : [],
      defaultPrinter: typeof body.defaultPrinter === 'string' ? body.defaultPrinter : null,
      config: body.config || null,
    };
  } catch {
    return { available: false, printers: [], defaultPrinter: null, config: null };
  } finally {
    if (typeof window !== 'undefined') window.clearTimeout(timer);
    else clearTimeout(timer);
  }
}

async function callWindowsBridge(path, payload) {
  const baseUrl = resolveWindowsBridgeUrl();
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      mode: 'cors',
      cache: 'no-store',
      targetAddressSpace: 'loopback',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body?.ok) {
      throw new Error(body?.error || 'El puente local de Windows devolvió un error.');
    }
    return { ok: true, printer: body.printer || payload.printer || '', transport: 'windows-bridge' };
  } catch (err) {
    if (err?.name === 'AbortError' || err instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(String(err?.message || ''))) {
      throw new Error('No se encontró el Puente Windows local en esta PC. Abre (o deja minimizada) la app instalada de Repuestos Félix v1.2.59+ en esta computadora.');
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }
}

export function selectRawBtIntent() {
  activeUsbDevice = null;
  activeSerialPort = null;
  return saveWebPrinterConfig({ transport: 'rawbt-intent', usb: null, serial: null });
}

export function selectRawBtWebSocket(wsUrl = DEFAULT_RAWBT_WS_URL) {
  activeUsbDevice = null;
  activeSerialPort = null;
  return saveWebPrinterConfig({ transport: 'rawbt-ws', rawbtWsUrl: wsUrl, usb: null, serial: null });
}

export async function connectWindowsBridge(printerOverride) {
  // Dar hasta 25 s para que el usuario pueda leer y aceptar el permiso único de red local en Chrome/Edge.
  const probe = await probeWindowsBridge({ timeoutMs: 25000 });
  if (!probe.available) {
    throw new Error('No se detectó el Puente Windows en 127.0.0.1:19421. Abre (o deja minimizada) la app de Windows Repuestos Félix v1.2.59+ en esta PC y acepta el permiso de red local en Chrome.');
  }
  activeUsbDevice = null;
  activeSerialPort = null;
  const chosenPrinter = typeof printerOverride === 'string'
    ? printerOverride
    : (loadWebPrinterConfig().bridgePrinter || probe.config?.printer || '');
  const config = saveWebPrinterConfig({
    transport: 'windows-bridge',
    bridgePrinter: chosenPrinter,
    usb: null,
    serial: null,
  });
  return { ok: true, probe, config };
}

export async function connectWebUsbPrinter({ allDevices = false } = {}) {
  const caps = webHardwareCapabilities();
  if (!caps.usb) {
    throw new Error('WebUSB solo está disponible en Chrome, Edge o Chromebook sobre HTTPS.');
  }
  let device;
  try {
    device = await navigator.usb.requestDevice({
      filters: allDevices ? [] : [{ classCode: USB_PRINTER_CLASS }],
    });
  } catch (err) {
    throw new Error(friendlyHardwareError(err, 'usb'));
  }
  try {
    await enqueueIo(() => writeBytesToUsbDevice(device, new Uint8Array(0)));
  } catch (err) {
    throw new Error(friendlyHardwareError(err, 'usb'));
  }
  activeUsbDevice = device;
  activeSerialPort = null;
  const usbInfo = {
    vendorId: device.vendorId,
    productId: device.productId,
    serialNumber: device.serialNumber || '',
    productName: device.productName || '',
    manufacturerName: device.manufacturerName || '',
  };
  const config = saveWebPrinterConfig({ transport: 'usb', usb: usbInfo, serial: null });
  return { ok: true, label: formatUsbDeviceLabel(usbInfo), config };
}

export async function connectWebSerialPrinter({ baudRate } = {}) {
  const caps = webHardwareCapabilities();
  if (!caps.serial) {
    throw new Error('Web Serial solo está disponible en Chrome, Edge o Chromebook sobre HTTPS.');
  }
  const rate = baudRate || loadWebPrinterConfig().baudRate || 9600;
  let port;
  try {
    port = await navigator.serial.requestPort();
  } catch (err) {
    throw new Error(friendlyHardwareError(err, 'serial'));
  }
  try {
    await enqueueIo(() => writeBytesToSerialPort(port, new Uint8Array(0), rate));
  } catch (err) {
    throw new Error(friendlyHardwareError(err, 'serial'));
  }
  activeSerialPort = port;
  activeUsbDevice = null;
  const info = port.getInfo?.() || {};
  const label = info.usbVendorId != null && info.usbProductId != null
    ? `Puerto Serial (${info.usbVendorId.toString(16).padStart(4, '0').toUpperCase()}:${info.usbProductId.toString(16).padStart(4, '0').toUpperCase()})`
    : `Puerto Serial / COM (${rate} bps)`;
  const config = saveWebPrinterConfig({
    transport: 'serial',
    usb: null,
    baudRate: rate,
    serial: {
      usbVendorId: info.usbVendorId ?? null,
      usbProductId: info.usbProductId ?? null,
      label,
    },
  });
  return { ok: true, label, config };
}

export async function disconnectWebPrinter() {
  const prevUsb = activeUsbDevice;
  const prevSerial = activeSerialPort;
  activeUsbDevice = null;
  activeSerialPort = null;
  if (prevUsb) {
    try { if (prevUsb.opened) await prevUsb.close(); } catch { /* noop */ }
    try { await prevUsb.forget?.(); } catch { /* noop */ }
  }
  if (prevSerial) {
    try { if (prevSerial.readable || prevSerial.writable) await prevSerial.close(); } catch { /* noop */ }
    try { await prevSerial.forget?.(); } catch { /* noop */ }
  }
  return saveWebPrinterConfig({ transport: 'none', usb: null, serial: null });
}

export async function getWebPrinterStatus() {
  const config = loadWebPrinterConfig();
  const capabilities = webHardwareCapabilities();
  if (!isWebPrinterConfigured(config)) {
    return { paired: false, ready: false, transport: 'none', label: '', config, capabilities, bridge: null };
  }
  if (config.transport === 'rawbt-intent') {
    return {
      paired: true,
      ready: true,
      transport: 'rawbt-intent',
      label: formatWebPrinterLabel(config),
      config,
      capabilities,
      bridge: null,
    };
  }
  if (config.transport === 'rawbt-ws') {
    return {
      paired: true,
      ready: true,
      transport: 'rawbt-ws',
      label: formatWebPrinterLabel(config),
      config,
      capabilities,
      bridge: null,
    };
  }
  if (config.transport === 'windows-bridge') {
    const bridge = await probeWindowsBridge();
    return {
      paired: true,
      ready: bridge.available,
      transport: 'windows-bridge',
      label: formatWebPrinterLabel(config),
      config,
      capabilities,
      bridge,
    };
  }
  if (config.transport === 'usb') {
    const dev = capabilities.usb ? await resolveUsbDevice(config).catch(() => null) : null;
    return {
      paired: true,
      ready: Boolean(dev),
      transport: 'usb',
      label: formatWebPrinterLabel(config),
      config,
      capabilities,
      bridge: null,
    };
  }
  const port = capabilities.serial ? await resolveSerialPort(config).catch(() => null) : null;
  return {
    paired: true,
    ready: Boolean(port),
    transport: 'serial',
    label: formatWebPrinterLabel(config),
    config,
    capabilities,
    bridge: null,
  };
}

export async function sendWebEscPos(bytes, { docName = 'Ticket POS Web' } = {}) {
  const payload = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const cfg = loadWebPrinterConfig();
  if (!isWebPrinterConfigured(cfg)) {
    throw new Error('No hay impresora térmica web configurada. Elige RawBT, Puente Windows o USB en Configuración → Facturación.');
  }
  return enqueueIo(async () => {
    if (cfg.transport === 'rawbt-intent') {
      return sendViaRawBtIntent(payload);
    }
    if (cfg.transport === 'rawbt-ws') {
      return sendViaRawBtWebSocket(payload, cfg.rawbtWsUrl);
    }
    if (cfg.transport === 'windows-bridge') {
      return callWindowsBridge('/hardware/raw', {
        printer: cfg.bridgePrinter || '',
        dataBase64: bytesToBase64(payload),
        docName,
      });
    }
    if (cfg.transport === 'usb') {
      const device = await resolveUsbDevice(cfg);
      if (!device) {
        throw new Error('La impresora USB vinculada no está conectada o perdió el permiso. Vuelve a conectarla en Configuración → Facturación.');
      }
      try {
        await writeBytesToUsbDevice(device, payload);
      } catch (err) {
        activeUsbDevice = null;
        throw new Error(friendlyHardwareError(err, 'usb'));
      }
      return { ok: true, printer: formatWebPrinterLabel(cfg), transport: 'webusb' };
    }
    const port = await resolveSerialPort(cfg);
    if (!port) {
      throw new Error('El puerto serial vinculado no está disponible. Vuelve a conectarlo en Configuración → Facturación.');
    }
    try {
      await writeBytesToSerialPort(port, payload, cfg.baudRate);
    } catch (err) {
      activeSerialPort = null;
      throw new Error(friendlyHardwareError(err, 'serial'));
    }
    return { ok: true, printer: formatWebPrinterLabel(cfg), transport: 'webserial' };
  });
}

export async function openWebCashDrawer(overridePin) {
  const cfg = loadWebPrinterConfig();
  if (!isWebPrinterConfigured(cfg)) {
    throw new Error('No hay impresora térmica web configurada.');
  }
  const pin = ['both', 'pin2', 'pin5'].includes(overridePin) ? overridePin : cfg.pin;
  if (cfg.transport === 'windows-bridge') {
    return enqueueIo(() => callWindowsBridge('/hardware/drawer', {
      printer: cfg.bridgePrinter || '',
      pin,
    }));
  }
  return sendWebEscPos(escposDrawerBytes(pin), { docName: 'Abrir Gaveta POS' });
}

export function resetWebPrinterRuntimeForTests() {
  activeUsbDevice = null;
  activeSerialPort = null;
  ioQueue = Promise.resolve();
}
