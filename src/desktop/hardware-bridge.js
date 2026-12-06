// Puente local de hardware en 127.0.0.1:19421 para que la versión web (Chrome/Edge en Windows)
// pueda listar impresoras de Windows, disparar la gaveta RJ11 e imprimir tickets ESC/POS RAW
// cuando la app de escritorio de Repuestos Félix esté abierta o minimizada en la misma PC.
//
// Seguridad:
// - Escucha únicamente en 127.0.0.1 (nunca accesible desde otras computadoras ni internet).
// - Solo acepta solicitudes cuyo Origin coincida con la web oficial del POS o loopback local.
// - No expone base de datos, sesiones, cookies ni información comercial: solo impresora y gaveta.
import { createServer } from 'node:http';

export const HARDWARE_BRIDGE_PORT = 19421;
export const PRODUCTION_WEB_ORIGIN = 'https://repuestos-felix-pos.repuestosfelix1994.workers.dev';
const MAX_BODY_BYTES = 384 * 1024; // ~256 KB binarios en Base64 + JSON
const MAX_BASE64_CHARS = 350000;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

export function isAllowedBridgeOrigin(origin, extraAllowed = []) {
  if (typeof origin !== 'string' || !origin) return false;
  if (origin === PRODUCTION_WEB_ORIGIN) return true;
  if (extraAllowed.includes(origin)) return true;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(parsed.hostname) && parsed.origin === origin;
  } catch {
    return false;
  }
}

function corsHeaders(origin) {
  return {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Vary': 'Origin',
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Private-Network': 'true',
  };
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    request.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('El trabajo de impresión supera el tamaño máximo permitido (256 KB).'), { status: 413 }));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (!total) { resolve({}); return; }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('El cuerpo JSON no es válido.'), { status: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('El cuerpo JSON no es válido.'), { status: 400 }));
      }
    });
    request.on('error', () => reject(Object.assign(new Error('No se pudo leer la solicitud.'), { status: 400 })));
  });
}

export async function startHardwareBridge({
  host,
  getSavedConfig = () => ({}),
  port = HARDWARE_BRIDGE_PORT,
  allowedOrigins = [],
} = {}) {
  if (!host?.openDrawer) return null;

  const server = createServer(async (request, response) => {
    const origin = request.headers.origin || '';
    const send = (status, data, extraHeaders = {}) => {
      const headers = {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Type': 'application/json; charset=utf-8',
        ...extraHeaders,
      };
      response.writeHead(status, headers);
      response.end(data === undefined ? undefined : JSON.stringify(data));
    };

    try {
      const hostHeader = String(request.headers.host || '').toLowerCase();
      const boundPort = server.address()?.port;
      if (!boundPort || (hostHeader !== `127.0.0.1:${boundPort}` && hostHeader !== `localhost:${boundPort}`)) {
        return send(403, { ok: false, error: 'Nombre de servidor no permitido.' });
      }
      if (!isAllowedBridgeOrigin(origin, allowedOrigins)) {
        return send(403, { ok: false, error: 'Origen no autorizado para el puente de hardware.' });
      }
      const cors = corsHeaders(origin);
      const url = new URL(request.url, `http://127.0.0.1:${boundPort}`);
      const pathname = url.pathname;

      if (request.method === 'OPTIONS') {
        response.writeHead(204, cors);
        response.end();
        return;
      }

      if (pathname === '/hardware/status' && request.method === 'GET') {
        const stored = getSavedConfig() || {};
        const config = {
          printer: typeof stored.printer === 'string' ? stored.printer : '',
          pin: ['both', 'pin2', 'pin5'].includes(stored.pin) ? stored.pin : 'both',
          autoOpenOnCash: stored.autoOpenOnCash !== false,
        };
        let printers = [];
        let defaultPrinter = null;
        if (typeof host.listPrinters === 'function') {
          try {
            const info = await host.listPrinters();
            printers = Array.isArray(info?.printers) ? info.printers : [];
            defaultPrinter = typeof info?.defaultPrinter === 'string' ? info.defaultPrinter : null;
          } catch { /* devolver estado disponible aunque falle listado */ }
        }
        return send(200, {
          ok: true,
          bridge: 'felix-windows-hardware',
          version: 1,
          printers,
          defaultPrinter,
          config,
        }, cors);
      }

      if (request.method !== 'POST') {
        return send(405, { ok: false, error: 'Método no permitido.' }, cors);
      }
      if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return send(415, { ok: false, error: 'Se requiere application/json.' }, cors);
      }

      const body = await readJsonBody(request);
      const stored = getSavedConfig() || {};
      const resolvedPrinter = typeof body.printer === 'string' && body.printer.trim()
        ? body.printer.trim().slice(0, 260)
        : (typeof stored.printer === 'string' ? stored.printer.trim().slice(0, 260) : '');

      if (pathname === '/hardware/drawer') {
        const pin = ['both', 'pin2', 'pin5'].includes(body.pin)
          ? body.pin
          : (['both', 'pin2', 'pin5'].includes(stored.pin) ? stored.pin : 'both');
        const outcome = await host.openDrawer({ printer: resolvedPrinter, pin });
        return send(200, { ok: true, printer: outcome?.printer || resolvedPrinter }, cors);
      }

      if (pathname === '/hardware/raw') {
        if (typeof host.printRaw !== 'function') {
          return send(501, { ok: false, error: 'Actualiza la app de Windows para habilitar impresión RAW desde la web.' }, cors);
        }
        const dataBase64 = typeof body.dataBase64 === 'string' ? body.dataBase64.replace(/\s+/g, '') : '';
        if (!dataBase64 || dataBase64.length > MAX_BASE64_CHARS || dataBase64.length % 4 !== 0 || !BASE64_PATTERN.test(dataBase64)) {
          return send(400, { ok: false, error: 'Los datos de impresión RAW no son válidos.' }, cors);
        }
        const docName = typeof body.docName === 'string' && body.docName.trim()
          ? body.docName.trim().slice(0, 80)
          : 'Ticket POS Web';
        const outcome = await host.printRaw({ printer: resolvedPrinter, dataBase64, docName });
        return send(200, { ok: true, printer: outcome?.printer || resolvedPrinter }, cors);
      }

      return send(404, { ok: false, error: 'Ruta de hardware no encontrada.' }, cors);
    } catch (cause) {
      const cors = isAllowedBridgeOrigin(origin, allowedOrigins) ? corsHeaders(origin) : {};
      return send(cause?.status || 500, {
        ok: false,
        error: cause?.message || 'Error en el puente de hardware de Windows.',
      }, cors);
    }
  });

  const started = await new Promise(resolve => {
    const onError = () => resolve(false);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', onError);
      resolve(true);
    });
  });
  if (!started) {
    try { server.close(); } catch { /* noop */ }
    return null;
  }

  return {
    server,
    port: server.address().port,
    stop: () => new Promise(done => {
      server.closeAllConnections?.();
      server.close(() => done());
    }),
  };
}
