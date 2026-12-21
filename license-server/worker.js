const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;

const baseHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...baseHeaders, 'Content-Type': 'application/json; charset=utf-8' },
  });
}

export default {
  async fetch(request, env) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json(405, { error: 'Método no permitido.' });
    }
    const url = new URL(request.url);
    if (url.pathname === '/health') {
      return json(200, { ok: true });
    }
    const match = /^\/v1\/license\/([a-z0-9][a-z0-9-]{1,47})$/.exec(url.pathname);
    if (!match) {
      return json(404, { error: 'No encontrado.' });
    }
    const slug = match[1];
    if (!SLUG_RE.test(slug) || slug === 'repuestos-felix') {
      return json(404, { error: 'No encontrado.' });
    }
    if (!env.LICENSES) {
      return json(503, { error: 'Servicio de licencias no configurado.' });
    }
    const raw = await env.LICENSES.get(`license:${slug}`);
    if (!raw) {
      return json(404, { error: 'Licencia no encontrada.' });
    }
    return new Response(request.method === 'HEAD' ? null : raw, {
      status: 200,
      headers: { ...baseHeaders, 'Content-Type': 'application/json; charset=utf-8' },
    });
  },
};
