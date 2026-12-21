import { canonicalLicensePayload, DEFAULT_LICENSE_PAUSED_MESSAGE, signLicensePayload } from '../src/license.js';

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,47}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const INDEFINITE_DATE = '2099-12-31';
const COOKIE_NAME = 'pos_lic_admin';
const SESSION_TTL_SEC = 7 * 24 * 3600;

const baseHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

const htmlHeaders = {
  ...baseHeaders,
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

function json(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...baseHeaders, 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders },
  });
}

function encodeBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeBase64Url(str) {
  if (typeof str !== 'string' || !str) return null;
  try {
    const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

async function sha256Bytes(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
  return new Uint8Array(buf);
}

async function constantTimeEqual(a, b) {
  const ha = await sha256Bytes(a);
  const hb = await sha256Bytes(b);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha[i] ^ hb[i];
  return diff === 0;
}

async function hmacSign(data, secret) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return encodeBase64Url(new Uint8Array(sig));
}

async function createSessionCookie(secret, isHttps) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SEC;
  const nonce = encodeBase64Url(crypto.getRandomValues(new Uint8Array(12)));
  const payload = `${exp}.${nonce}`;
  const sig = await hmacSign(payload, secret);
  const secure = isHttps ? '; Secure' : '';
  return `${COOKIE_NAME}=${payload}.${sig}; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_SEC}${secure}`;
}

function clearSessionCookie(isHttps) {
  const secure = isHttps ? '; Secure' : '';
  return `${COOKIE_NAME}=; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=0${secure}`;
}

async function isAdminAuthorized(request, env) {
  if (!env.ADMIN_SESSION_SECRET || !env.ADMIN_PASSWORD) return false;
  const header = request.headers.get('cookie') || '';
  const pair = header.split(';').map(part => part.trim()).find(part => part.startsWith(COOKIE_NAME + '='));
  if (!pair) return false;
  const token = pair.slice(COOKIE_NAME.length + 1);
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  const [expStr, nonce, sig] = parts;
  if (!/^\d+$/.test(expStr) || !nonce || !sig) return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) return false;
  const expectedSig = await hmacSign(`${expStr}.${nonce}`, env.ADMIN_SESSION_SECRET);
  return constantTimeEqual(sig, expectedSig);
}

function sameOriginAllowed(request, url) {
  const origin = request.headers.get('origin');
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite === 'cross-site') return false;
  if (origin && origin !== url.origin) return false;
  return true;
}

const ADMIN_HTML = `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
  <meta name="robots" content="noindex,nofollow" />
  <title>Control de Licencias · POS</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f4f4f6; --card: #ffffff; --fg: #141417; --muted: #686873;
      --border: #e4e4e9; --primary: #1d4ed8; --primary-fg: #ffffff;
      --ok-bg: #dcfce7; --ok-fg: #166534;
      --pause-bg: #fee2e2; --pause-fg: #991b1b;
      --warn-bg: #fef3c7; --warn-fg: #92400e;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0e0e11; --card: #17171c; --fg: #f4f4f6; --muted: #a1a1aa;
        --border: #27272e; --primary: #3b82f6; --primary-fg: #ffffff;
        --ok-bg: #14532d66; --ok-fg: #86efac;
        --pause-bg: #7f1d1d66; --pause-fg: #fca5a5;
        --warn-bg: #78350f66; --warn-fg: #fcd34d;
      }
    }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100svh; background: var(--bg); color: var(--fg); font: 15px/1.45 Inter, system-ui, -apple-system, sans-serif; padding: 16px; }
    .wrap { max-width: 760px; margin: 0 auto; display: grid; gap: 16px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 18px; padding: 20px; }
    .head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
    h1 { margin: 0; font-size: 20px; letter-spacing: -0.3px; }
    h2 { margin: 0 0 12px; font-size: 16px; }
    p { margin: 0; color: var(--muted); font-size: 13px; }
    .form-grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); }
    .full { grid-column: 1 / -1; }
    label { display: grid; gap: 6px; font-size: 13px; font-weight: 600; }
    input, select { width: 100%; min-height: 44px; padding: 0 12px; border-radius: 12px; border: 1px solid var(--border); background: var(--bg); color: var(--fg); font: inherit; font-size: 16px; }
    .btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 42px; padding: 0 16px; border-radius: 12px; border: 1px solid transparent; font: 600 14px/1 system-ui, sans-serif; cursor: pointer; background: var(--primary); color: var(--primary-fg); }
    .btn:disabled { opacity: 0.6; cursor: wait; }
    .btn-outline { background: transparent; color: var(--fg); border-color: var(--border); }
    .btn-danger { background: #dc2626; color: #fff; }
    .btn-ok { background: #16a34a; color: #fff; }
    .btn-sm { min-height: 36px; padding: 0 12px; font-size: 13px; border-radius: 10px; }
    .row { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .list { display: grid; gap: 12px; }
    .item { border: 1px solid var(--border); border-radius: 14px; padding: 14px; display: grid; gap: 10px; background: var(--bg); }
    .item-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; }
    .slug { font-size: 16px; font-weight: 700; }
    .badge { display: inline-flex; align-items: center; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; }
    .badge-ok { background: var(--ok-bg); color: var(--ok-fg); }
    .badge-pause { background: var(--pause-bg); color: var(--pause-fg); }
    .badge-warn { background: var(--warn-bg); color: var(--warn-fg); }
    .meta { display: grid; gap: 4px; font-size: 13px; color: var(--muted); }
    .msg { padding: 10px 14px; border-radius: 12px; font-size: 13px; font-weight: 500; }
    .msg-ok { background: var(--ok-bg); color: var(--ok-fg); }
    .msg-err { background: var(--pause-bg); color: var(--pause-fg); }
    [hidden] { display: none !important; }
    .login-card { max-width: 400px; margin: 12vh auto 0; }
  </style>
</head>
<body>
  <div id="login-view" class="card login-card" hidden>
    <h1 style="margin-bottom:6px">Control de Licencias</h1>
    <p style="margin-bottom:18px">Panel privado de administración. Repuestos Félix está excluido.</p>
    <form id="login-form" style="display:grid;gap:14px">
      <label>Contraseña de administrador
        <input id="admin-pass" type="password" autocomplete="current-password" required autofocus />
      </label>
      <div id="login-error" class="msg msg-err" hidden></div>
      <button type="submit" class="btn">Entrar al panel</button>
    </form>
  </div>

  <div id="app-view" class="wrap" hidden>
    <div class="card head">
      <div>
        <h1>Control de Licencias</h1>
        <p>Activa, renueva o pausa talleres externos desde cualquier dispositivo.</p>
      </div>
      <div class="row">
        <button id="refresh-btn" type="button" class="btn btn-outline btn-sm">Actualizar</button>
        <button id="logout-btn" type="button" class="btn btn-outline btn-sm">Salir</button>
      </div>
    </div>

    <div id="banner" class="msg" hidden></div>

    <div class="card">
      <h2>Talleres registrados</h2>
      <div id="license-list" class="list"><p>Cargando talleres…</p></div>
    </div>

    <div class="card">
      <h2>Configurar / agregar taller</h2>
      <form id="edit-form" class="form-grid">
        <label>Slug del taller
          <input id="f-slug" type="text" placeholder="ej. gordo-r" required autocapitalize="none" spellcheck="false" />
        </label>
        <label>Estado
          <select id="f-status">
            <option value="active">Activa</option>
            <option value="suspended">Pausada / Suspendida</option>
          </select>
        </label>
        <label class="full" style="display:flex;align-items:center;gap:10px;cursor:pointer;font-weight:600">
          <input id="f-indefinite" type="checkbox" checked style="width:20px;height:20px;min-height:20px;accent-color:var(--primary)" />
          <span>Sin vencimiento (activo indefinidamente hasta que lo pauses)</span>
        </label>
        <label id="f-hasta-wrap" hidden>Vence el (fecha opcional)
          <input id="f-hasta" type="date" />
        </label>
        <label id="f-gracia-wrap" hidden>Días de gracia offline
          <input id="f-gracia" type="number" min="0" max="90" value="5" />
        </label>
        <label class="full">Contacto de soporte (visible solo si está pausada)
          <input id="f-contacto" type="text" placeholder="Ej. WhatsApp 809-555-0000" maxlength="120" />
        </label>
        <label class="full">Mensaje al pausar
          <input id="f-mensaje" type="text" placeholder="Servicio temporalmente pausado. Contacta al administrador para reactivar el acceso." maxlength="300" />
        </label>
        <div class="full row">
          <button type="submit" class="btn">Guardar cambios</button>
        </div>
      </form>
    </div>
  </div>
  <script src="/admin/app.js" defer></script>
</body>
</html>`;

const ADMIN_JS = `(() => {
  const loginView = document.getElementById('login-view');
  const appView = document.getElementById('app-view');
  const loginForm = document.getElementById('login-form');
  const loginError = document.getElementById('login-error');
  const adminPass = document.getElementById('admin-pass');
  const listEl = document.getElementById('license-list');
  const bannerEl = document.getElementById('banner');
  const editForm = document.getElementById('edit-form');
  const fSlug = document.getElementById('f-slug');
  const fStatus = document.getElementById('f-status');
  const fIndefinite = document.getElementById('f-indefinite');
  const fHastaWrap = document.getElementById('f-hasta-wrap');
  const fGraciaWrap = document.getElementById('f-gracia-wrap');
  const fHasta = document.getElementById('f-hasta');
  const fGracia = document.getElementById('f-gracia');
  const fContacto = document.getElementById('f-contacto');
  const fMensaje = document.getElementById('f-mensaje');
  const INDEFINITE_DATE = '2099-12-31';

  function isIndefiniteIso(iso) {
    return typeof iso === 'string' && iso.slice(0, 4) >= '2099';
  }

  function syncDateVisibility() {
    const hideDates = fIndefinite.checked || fStatus.value === 'suspended';
    fHastaWrap.hidden = hideDates;
    fGraciaWrap.hidden = hideDates;
    fHasta.required = !hideDates;
  }

  fIndefinite.addEventListener('change', syncDateVisibility);
  fStatus.addEventListener('change', syncDateVisibility);

  function addDays(baseIso, days) {
    const baseMs = baseIso && !isIndefiniteIso(baseIso) && Number.isFinite(Date.parse(baseIso))
      ? Math.max(Date.now(), Date.parse(baseIso))
      : Date.now();
    const d = new Date(baseMs + days * 86400000);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + day;
  }

  function showBanner(text, ok) {
    bannerEl.textContent = text;
    bannerEl.className = 'msg ' + (ok ? 'msg-ok' : 'msg-err');
    bannerEl.hidden = false;
  }

  function clearBanner() {
    bannerEl.hidden = true;
  }

  async function api(url, options) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      ...options,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || ('Error HTTP ' + res.status));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function saveLicense(payload) {
    clearBanner();
    const data = await api('/admin/api/licenses', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    showBanner(
      payload.status === 'active'
        ? (payload.indefinite || payload.hasta === INDEFINITE_DATE
            ? 'Taller «' + payload.slug + '» activo indefinidamente (sin vencimiento).'
            : 'Taller «' + payload.slug + '» activado hasta ' + payload.hasta + '.')
        : 'Taller «' + payload.slug + '» pausado indefinidamente hasta que lo reanudes.',
      true
    );
    await loadList();
    return data;
  }

  function fillForm(item) {
    const p = item.payload || {};
    const indefinite = isIndefiniteIso(p.expiresAt);
    fSlug.value = item.slug;
    fStatus.value = p.status === 'suspended' ? 'suspended' : 'active';
    fIndefinite.checked = indefinite || p.status === 'suspended';
    fHasta.value = (!indefinite && (p.expiresAt || '').slice(0, 10)) || addDays(null, 30);
    fGracia.value = String(p.graceDays ?? 5);
    fContacto.value = p.supportContact || '';
    fMensaje.value = p.supportMessage || '';
    syncDateVisibility();
    editForm.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function renderList(items) {
    listEl.innerHTML = '';
    if (!items.length) {
      const empty = document.createElement('p');
      empty.textContent = 'No hay talleres registrados todavía.';
      listEl.appendChild(empty);
      return;
    }
    for (const item of items) {
      const p = item.payload || {};
      const indefinite = isIndefiniteIso(p.expiresAt);
      const expired = p.status === 'active' && !indefinite && Number.isFinite(Date.parse(p.expiresAt)) && Date.now() > Date.parse(p.expiresAt);
      const card = document.createElement('div');
      card.className = 'item';

      const top = document.createElement('div');
      top.className = 'item-top';
      const title = document.createElement('span');
      title.className = 'slug';
      title.textContent = item.slug;
      const badge = document.createElement('span');
      badge.className = 'badge ' + (p.status === 'suspended' ? 'badge-pause' : expired ? 'badge-warn' : 'badge-ok');
      badge.textContent = p.status === 'suspended' ? 'PAUSADO' : expired ? 'VENCIDO' : indefinite ? 'ACTIVO · INDEFINIDO' : 'ACTIVO';
      top.append(title, badge);

      const meta = document.createElement('div');
      meta.className = 'meta';
      const expText = (p.expiresAt || '').slice(0, 10) || '—';
      const line1 = document.createElement('span');
      line1.textContent = p.status === 'suspended'
        ? 'Pausado indefinidamente hasta que pulses «Reanudar».'
        : indefinite
          ? 'Sin vencimiento · permanece activo hasta que lo pauses.'
          : 'Vence: ' + expText + ' · Gracia offline: ' + (p.graceDays ?? 5) + ' días';
      meta.appendChild(line1);
      if (p.supportContact) {
        const line2 = document.createElement('span');
        line2.textContent = 'Contacto: ' + p.supportContact;
        meta.appendChild(line2);
      }

      const actions = document.createElement('div');
      actions.className = 'row';

      if (p.status === 'suspended' || !indefinite || expired) {
        const btnResume = document.createElement('button');
        btnResume.type = 'button';
        btnResume.className = 'btn btn-ok btn-sm';
        btnResume.textContent = p.status === 'suspended' ? 'Reanudar (indefinido)' : 'Dejar indefinido';
        btnResume.onclick = async () => {
          btnResume.disabled = true;
          try {
            await saveLicense({
              slug: item.slug,
              status: 'active',
              indefinite: true,
              graceDays: p.graceDays ?? 5,
              supportContact: p.supportContact || '',
              supportMessage: p.supportMessage || '',
            });
          } catch (err) {
            showBanner(err.message, false);
            btnResume.disabled = false;
          }
        };
        actions.append(btnResume);
      }

      if (p.status !== 'suspended') {
        const btnPause = document.createElement('button');
        btnPause.type = 'button';
        btnPause.className = 'btn btn-danger btn-sm';
        btnPause.textContent = 'Pausar ahora';
        btnPause.onclick = async () => {
          btnPause.disabled = true;
          try {
            await saveLicense({
              slug: item.slug,
              status: 'suspended',
              graceDays: p.graceDays ?? 5,
              supportContact: p.supportContact || '',
              supportMessage: p.supportMessage || '',
            });
          } catch (err) {
            showBanner(err.message, false);
            btnPause.disabled = false;
          }
        };
        actions.append(btnPause);
      }

      const btnEdit = document.createElement('button');
      btnEdit.type = 'button';
      btnEdit.className = 'btn btn-outline btn-sm';
      btnEdit.textContent = 'Editar';
      btnEdit.onclick = () => fillForm(item);

      actions.append(btnEdit);
      card.append(top, meta, actions);
      listEl.appendChild(card);
    }
  }

  async function loadList() {
    try {
      const data = await api('/admin/api/licenses', { method: 'GET' });
      loginView.hidden = true;
      appView.hidden = false;
      renderList(data.licenses || []);
      if (!fHasta.value) fHasta.value = addDays(null, 30);
      syncDateVisibility();
    } catch (err) {
      if (err.status === 401) {
        appView.hidden = true;
        loginView.hidden = false;
        adminPass.focus();
      } else {
        showBanner(err.message, false);
      }
    }
  }

  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    loginError.hidden = true;
    const btn = loginForm.querySelector('button');
    btn.disabled = true;
    try {
      await api('/admin/login', {
        method: 'POST',
        body: JSON.stringify({ password: adminPass.value }),
      });
      adminPass.value = '';
      await loadList();
    } catch (err) {
      loginError.textContent = err.message;
      loginError.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });

  editForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = editForm.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      await saveLicense({
        slug: fSlug.value.trim().toLowerCase(),
        status: fStatus.value,
        indefinite: fIndefinite.checked,
        hasta: fIndefinite.checked ? INDEFINITE_DATE : fHasta.value.trim(),
        graceDays: Number(fGracia.value || 5),
        supportContact: fContacto.value.trim(),
        supportMessage: fMensaje.value.trim(),
      });
    } catch (err) {
      showBanner(err.message, false);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('refresh-btn').addEventListener('click', () => { clearBanner(); loadList(); });
  document.getElementById('logout-btn').addEventListener('click', async () => {
    await api('/admin/logout', { method: 'POST', body: '{}' }).catch(() => {});
    appView.hidden = true;
    loginView.hidden = false;
    adminPass.focus();
  });

  loadList();
})();`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const isHttps = url.protocol === 'https:';

    if (url.pathname === '/health' && (request.method === 'GET' || request.method === 'HEAD')) {
      return json(200, { ok: true });
    }

    if ((url.pathname === '/admin' || url.pathname === '/admin/') && request.method === 'GET') {
      return new Response(ADMIN_HTML, { status: 200, headers: htmlHeaders });
    }
    if (url.pathname === '/admin/app.js' && request.method === 'GET') {
      return new Response(ADMIN_JS, {
        status: 200,
        headers: { ...baseHeaders, 'Content-Type': 'text/javascript; charset=utf-8' },
      });
    }

    if (url.pathname === '/admin/login' && request.method === 'POST') {
      if (!sameOriginAllowed(request, url)) return json(403, { error: 'Origen no permitido.' });
      if (!env.ADMIN_PASSWORD || !env.ADMIN_SESSION_SECRET || !env.LICENSE_PRIVATE_KEY) {
        return json(503, { error: 'Panel de administración no configurado en el servidor.' });
      }
      const body = await request.json().catch(() => null);
      const pass = typeof body?.password === 'string' ? body.password : '';
      const ok = pass.length > 0 && await constantTimeEqual(pass, env.ADMIN_PASSWORD);
      if (!ok) {
        await new Promise(r => setTimeout(r, 200));
        return json(401, { error: 'Contraseña incorrecta.' });
      }
      const cookie = await createSessionCookie(env.ADMIN_SESSION_SECRET, isHttps);
      return json(200, { ok: true }, { 'Set-Cookie': cookie });
    }

    if (url.pathname === '/admin/logout' && request.method === 'POST') {
      if (!sameOriginAllowed(request, url)) return json(403, { error: 'Origen no permitido.' });
      return json(200, { ok: true }, { 'Set-Cookie': clearSessionCookie(isHttps) });
    }

    if (url.pathname === '/admin/api/licenses') {
      if (!(await isAdminAuthorized(request, env))) {
        return json(401, { error: 'Inicia sesión para continuar.' });
      }
      if (!env.LICENSES) {
        return json(503, { error: 'Almacén de licencias no configurado.' });
      }
      if (request.method === 'GET') {
        const listed = await env.LICENSES.list({ prefix: 'license:' });
        const licenses = [];
        for (const key of listed.keys || []) {
          const slug = key.name.slice('license:'.length);
          if (!SLUG_RE.test(slug) || slug === 'repuestos-felix') continue;
          const raw = await env.LICENSES.get(key.name);
          if (!raw) continue;
          try {
            const parsed = JSON.parse(raw);
            licenses.push({ slug, payload: canonicalLicensePayload(parsed?.payload) || parsed?.payload || null });
          } catch { /* skip malformed entry */ }
        }
        licenses.sort((a, b) => a.slug.localeCompare(b.slug));
        return json(200, { licenses });
      }
      if (request.method === 'POST') {
        if (!sameOriginAllowed(request, url)) return json(403, { error: 'Origen no permitido.' });
        if (!env.LICENSE_PRIVATE_KEY) {
          return json(503, { error: 'Falta LICENSE_PRIVATE_KEY en los secretos del Worker.' });
        }
        const body = await request.json().catch(() => null);
        const slug = typeof body?.slug === 'string' ? body.slug.trim().toLowerCase() : '';
        if (!SLUG_RE.test(slug)) return json(400, { error: 'Slug inválido (solo letras minúsculas, números y guiones).' });
        if (slug === 'repuestos-felix') return json(400, { error: 'Repuestos Félix está excluido permanentemente de las licencias.' });
        const status = body?.status === 'active' || body?.status === 'suspended' ? body.status : '';
        if (!status) return json(400, { error: 'Estado inválido.' });
        const hasta = typeof body?.hasta === 'string' ? body.hasta.trim() : '';
        const isIndefinite = body?.indefinite === true || hasta === '' || hasta === 'indefinite';
        const expiresAt = status === 'suspended'
          ? (DATE_RE.test(hasta) ? `${hasta}T23:59:59-04:00` : new Date().toISOString())
          : (isIndefinite ? `${INDEFINITE_DATE}T23:59:59-04:00` : (DATE_RE.test(hasta) ? `${hasta}T23:59:59-04:00` : ''));
        if (!expiresAt || !Number.isFinite(Date.parse(expiresAt))) {
          return json(400, { error: 'Indica una fecha válida (YYYY-MM-DD) o marca Sin vencimiento.' });
        }
        const graceDays = Number.isInteger(Number(body?.graceDays)) ? Number(body.graceDays) : 5;
        if (graceDays < 0 || graceDays > 90) {
          return json(400, { error: 'Los días de gracia deben estar entre 0 y 90.' });
        }
        const supportMessage = typeof body?.supportMessage === 'string' && body.supportMessage.trim()
          ? body.supportMessage.trim().slice(0, 300)
          : DEFAULT_LICENSE_PAUSED_MESSAGE;
        const supportContact = typeof body?.supportContact === 'string'
          ? body.supportContact.trim().slice(0, 120)
          : '';
        const signed = await signLicensePayload({
          v: 1,
          slug,
          status,
          expiresAt,
          graceDays,
          issuedAt: new Date().toISOString(),
          supportMessage,
          supportContact,
        }, env.LICENSE_PRIVATE_KEY);
        await env.LICENSES.put(`license:${slug}`, JSON.stringify(signed));
        return json(200, { ok: true, license: signed });
      }
      return json(405, { error: 'Método no permitido.' });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return json(405, { error: 'Método no permitido.' });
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
