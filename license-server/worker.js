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
      color-scheme: light;
      --background: 240 10% 96.5%;
      --foreground: 240 10% 8%;
      --card: 0 0% 100%;
      --card-foreground: 240 10% 8%;
      --primary: 356 82% 42%;
      --primary-foreground: 0 0% 100%;
      --secondary: 240 7% 95%;
      --muted: 240 7% 95%;
      --muted-foreground: 240 4% 46%;
      --accent: 356 90% 96.5%;
      --accent-foreground: 356 75% 34%;
      --border: 240 6% 90.5%;
      --input: 240 6% 88%;
      --ok-bg: 142 76% 94%;
      --ok-fg: 142 72% 27%;
      --ok-dot: 142 71% 45%;
      --warn-bg: 48 96% 92%;
      --warn-fg: 32 81% 29%;
      --warn-dot: 38 92% 50%;
      --pause-bg: 356 90% 95%;
      --pause-fg: 356 75% 34%;
      --pause-dot: 356 82% 46%;
    }
    :root.dark {
      color-scheme: dark;
      --background: 240 6% 5.5%;
      --foreground: 0 0% 96%;
      --card: 240 5% 9%;
      --card-foreground: 0 0% 96%;
      --primary: 356 78% 52%;
      --primary-foreground: 0 0% 100%;
      --secondary: 240 4% 15%;
      --muted: 240 4% 14%;
      --muted-foreground: 240 5% 64%;
      --accent: 356 45% 16%;
      --accent-foreground: 356 90% 82%;
      --border: 240 4% 17%;
      --input: 240 4% 20%;
      --ok-bg: 145 55% 14%;
      --ok-fg: 142 69% 70%;
      --ok-dot: 142 69% 58%;
      --warn-bg: 36 52% 15%;
      --warn-fg: 43 96% 72%;
      --warn-dot: 38 92% 60%;
      --pause-bg: 356 45% 16%;
      --pause-fg: 356 90% 82%;
      --pause-dot: 356 78% 58%;
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; min-height: 100%; }
    body {
      min-height: 100svh;
      background: hsl(var(--background));
      color: hsl(var(--foreground));
      font: 400 14px/1.5 Inter, system-ui, -apple-system, "Segoe UI", sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    [hidden] { display: none !important; }
    button, input, select { font: inherit; color: inherit; }

    /* Shared Brand Mark (exact Polymet BrandLogo style) */
    .brand { display: inline-flex; align-items: center; gap: 10px; min-width: 0; }
    .brand-mark {
      display: inline-flex; align-items: center; justify-content: center;
      width: 36px; height: 36px; flex-shrink: 0; border-radius: 12px;
      background: hsl(var(--primary)); color: hsl(var(--primary-foreground));
      box-shadow: 0 1px 2px rgb(0 0 0 / 0.12);
    }
    .brand-mark svg { width: 18px; height: 18px; }
    .brand-copy { min-width: 0; line-height: 1.15; }
    .brand-title {
      margin: 0; font-size: 15px; font-weight: 800; letter-spacing: -0.02em;
      text-transform: uppercase; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    }
    .brand-title em { font-style: normal; color: hsl(var(--primary)); }
    .brand-sub { margin: 2px 0 0; font-size: 11px; font-weight: 500; color: hsl(var(--muted-foreground)); }

    /* Buttons (Polymet rounded-xl / rounded-full tokens) */
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 7px;
      height: 40px; padding: 0 16px; border-radius: 12px;
      border: 1px solid transparent; font-size: 13.5px; font-weight: 600;
      cursor: pointer; transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease, opacity 140ms ease;
      white-space: nowrap;
    }
    .btn svg { width: 16px; height: 16px; flex-shrink: 0; }
    .btn:focus-visible, input:focus-visible, select:focus-visible {
      outline: 2px solid hsl(var(--primary)); outline-offset: 2px;
    }
    .btn:disabled { opacity: 0.55; cursor: wait; }
    .btn-primary {
      background: hsl(var(--primary)); color: hsl(var(--primary-foreground));
      box-shadow: 0 4px 12px -4px hsl(var(--primary) / 0.45);
    }
    .btn-primary:hover:not(:disabled) { background: hsl(var(--primary) / 0.9); }
    .btn-outline {
      background: hsl(var(--card)); color: hsl(var(--foreground));
      border-color: hsl(var(--border)); box-shadow: 0 1px 2px rgb(0 0 0 / 0.04);
    }
    .btn-outline:hover:not(:disabled) { background: hsl(var(--muted)); }
    .btn-soft {
      background: hsl(var(--accent)); color: hsl(var(--accent-foreground));
      border-color: hsl(var(--primary) / 0.25);
    }
    .btn-soft:hover:not(:disabled) { background: hsl(var(--primary) / 0.16); }
    .btn-ok {
      background: hsl(var(--ok-bg)); color: hsl(var(--ok-fg));
      border-color: hsl(var(--ok-dot) / 0.35);
    }
    .btn-ok:hover:not(:disabled) { filter: brightness(0.96); }
    .btn-icon { width: 40px; padding: 0; }
    .btn-sm { height: 36px; padding: 0 12px; font-size: 12.5px; border-radius: 11px; }
    .btn-sm svg { width: 14px; height: 14px; }

    /* Login screen (mirrors frontend/login.html) */
    .login-shell {
      min-height: 100svh; display: grid; place-items: center; padding: 24px;
      position: relative;
    }
    .login-theme-btn { position: fixed; top: 16px; right: 16px; }
    .login-card {
      width: 100%; max-width: 420px; padding: 32px;
      background: hsl(var(--card)); border: 1px solid hsl(var(--border));
      border-radius: 24px; box-shadow: 0 4px 20px rgb(0 0 0 / 0.04);
    }
    .login-card h1 { margin: 24px 0 6px; font-size: 24px; font-weight: 600; letter-spacing: -0.025em; }
    .login-card > p { margin: 0 0 22px; color: hsl(var(--muted-foreground)); font-size: 13.5px; }
    .login-footer {
      margin-top: 22px; padding-top: 18px; border-top: 1px solid hsl(var(--border));
      font-size: 12px; color: hsl(var(--muted-foreground)); text-align: center;
    }

    /* Sticky TopBar (mirrors frontend/src/components/pos/top-bar.jsx) */
    .topbar {
      position: sticky; top: 0; z-index: 30;
      height: 64px; display: flex; align-items: center; justify-content: space-between; gap: 12px;
      padding: 0 clamp(16px, 2.5vw, 32px);
      background: hsl(var(--card) / 0.88); backdrop-filter: blur(12px);
      border-bottom: 1px solid hsl(var(--border));
    }
    .topbar-actions { display: flex; align-items: center; gap: 8px; }
    .status-pill {
      display: inline-flex; align-items: center; gap: 7px;
      padding: 5px 11px; border-radius: 999px; font-size: 12px; font-weight: 600;
      background: hsl(var(--ok-bg)); color: hsl(var(--ok-fg));
    }
    .status-dot { width: 7px; height: 7px; border-radius: 999px; background: hsl(var(--ok-dot)); }

    /* Main Workspace (Polymet container + PageHeader + StatCards + 2-column grid) */
    .main {
      max-width: 1360px; margin: 0 auto;
      padding: 24px clamp(16px, 2.5vw, 32px) 40px;
      display: grid; gap: 20px;
    }
    .page-header {
      display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between; gap: 12px;
    }
    .page-header h1 { margin: 0; font-size: clamp(22px, 2.4vw, 28px); font-weight: 600; letter-spacing: -0.025em; line-height: 1.2; }
    .page-header p { margin: 4px 0 0; font-size: 13.5px; color: hsl(var(--muted-foreground)); }

    /* KPI Strip (exact Polymet StatCard hierarchy: first card primary red) */
    .stats-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; }
    .stat-card {
      border-radius: 24px; padding: 18px 20px;
      background: hsl(var(--card)); border: 1px solid hsl(var(--border));
      display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
      box-shadow: 0 1px 2px rgb(0 0 0 / 0.03);
    }
    .stat-card-primary {
      background: hsl(var(--primary)); color: hsl(var(--primary-foreground));
      border-color: transparent;
      box-shadow: 0 10px 24px -12px hsl(var(--primary) / 0.55);
    }
    .stat-label { margin: 0; font-size: 12.5px; font-weight: 500; color: hsl(var(--muted-foreground)); }
    .stat-card-primary .stat-label { color: hsl(var(--primary-foreground) / 0.82); }
    .stat-value { margin: 6px 0 0; font-size: 28px; font-weight: 700; letter-spacing: -0.03em; line-height: 1.1; font-variant-numeric: tabular-nums; }
    .stat-sub { margin: 4px 0 0; font-size: 11.5px; color: hsl(var(--muted-foreground)); }
    .stat-card-primary .stat-sub { color: hsl(var(--primary-foreground) / 0.75); }
    .stat-icon {
      width: 38px; height: 38px; border-radius: 12px; flex-shrink: 0;
      display: inline-flex; align-items: center; justify-content: center;
      background: hsl(var(--muted)); color: hsl(var(--foreground));
    }
    .stat-card-primary .stat-icon { background: hsl(var(--primary-foreground) / 0.16); color: hsl(var(--primary-foreground)); }
    .stat-icon-ok { background: hsl(var(--ok-bg)); color: hsl(var(--ok-fg)); }
    .stat-icon-warn { background: hsl(var(--warn-bg)); color: hsl(var(--warn-fg)); }
    .stat-icon-pause { background: hsl(var(--pause-bg)); color: hsl(var(--pause-fg)); }
    .stat-icon svg { width: 18px; height: 18px; }

    /* Toast / Notice Banner */
    .notice {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      padding: 12px 16px; border-radius: 16px; font-size: 13.5px; font-weight: 500;
      border: 1px solid transparent;
    }
    .notice-ok { background: hsl(var(--ok-bg)); color: hsl(var(--ok-fg)); border-color: hsl(var(--ok-dot) / 0.3); }
    .notice-err { background: hsl(var(--pause-bg)); color: hsl(var(--pause-fg)); border-color: hsl(var(--pause-dot) / 0.35); }

    /* Two-column SectionCards (60% list / 40% editor) */
    .workspace { display: grid; grid-template-columns: minmax(0, 1.35fr) minmax(340px, 1fr); gap: 20px; align-items: start; }
    .section-card {
      background: hsl(var(--card)); border: 1px solid hsl(var(--border));
      border-radius: 24px; padding: 22px;
      box-shadow: 0 1px 2px rgb(0 0 0 / 0.03);
    }
    .section-sticky { position: sticky; top: 84px; }
    .section-head {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
      margin-bottom: 18px;
    }
    .section-title-group { display: flex; align-items: center; gap: 12px; min-width: 0; }
    .section-icon {
      width: 38px; height: 38px; border-radius: 12px; flex-shrink: 0;
      display: inline-flex; align-items: center; justify-content: center;
      background: hsl(var(--accent)); color: hsl(var(--primary));
    }
    .section-icon svg { width: 18px; height: 18px; }
    .section-head h2 { margin: 0; font-size: 16px; font-weight: 600; letter-spacing: -0.015em; }
    .section-head p { margin: 2px 0 0; font-size: 12.5px; color: hsl(var(--muted-foreground)); }

    /* Filter Toolbar */
    .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 16px; }
    .search-wrap { position: relative; flex: 1 1 200px; }
    .search-wrap svg {
      position: absolute; left: 12px; top: 50%; transform: translateY(-50%);
      width: 15px; height: 15px; color: hsl(var(--muted-foreground)); pointer-events: none;
    }
    .search-input {
      width: 100%; height: 38px; padding: 0 12px 0 36px; border-radius: 12px;
      border: 1px solid transparent; background: hsl(var(--muted));
      font-size: 13.5px; transition: background-color 140ms ease, border-color 140ms ease;
    }
    .search-input:focus { background: hsl(var(--card)); border-color: hsl(var(--input)); }
    .segmented {
      display: inline-flex; padding: 3px; border-radius: 12px;
      background: hsl(var(--muted)); gap: 2px;
    }
    .segmented-full { display: grid; grid-template-columns: 1fr 1fr; width: 100%; }
    .seg-btn {
      border: 0; background: transparent; color: hsl(var(--muted-foreground));
      height: 32px; padding: 0 12px; border-radius: 9px; font-size: 12.5px; font-weight: 600;
      cursor: pointer; transition: background-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
    }
    .seg-btn:hover { color: hsl(var(--foreground)); }
    .seg-btn[aria-pressed="true"] {
      background: hsl(var(--card)); color: hsl(var(--foreground));
      box-shadow: 0 1px 2px rgb(0 0 0 / 0.08);
    }
    .seg-btn-danger[aria-pressed="true"] {
      background: hsl(var(--primary)); color: hsl(var(--primary-foreground));
    }

    /* Workshop Cards */
    .list { display: grid; gap: 12px; }
    .workshop-card {
      border: 1px solid hsl(var(--border)); border-radius: 18px; padding: 16px;
      background: hsl(var(--background) / 0.55);
      display: grid; gap: 12px;
      transition: border-color 140ms ease, background-color 140ms ease;
    }
    .workshop-card.is-selected {
      border-color: hsl(var(--primary) / 0.55);
      background: hsl(var(--accent) / 0.35);
    }
    .workshop-top { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 10px; }
    .workshop-id { display: flex; align-items: center; gap: 10px; min-width: 0; }
    .workshop-avatar {
      width: 38px; height: 38px; border-radius: 12px; flex-shrink: 0;
      display: inline-flex; align-items: center; justify-content: center;
      font-size: 14px; font-weight: 800; text-transform: uppercase;
      background: hsl(var(--card)); border: 1px solid hsl(var(--border));
      color: hsl(var(--foreground));
    }
    .workshop-name { margin: 0; font-size: 15.5px; font-weight: 700; letter-spacing: -0.01em; }
    .workshop-slug { margin: 1px 0 0; font-size: 12px; color: hsl(var(--muted-foreground)); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .badge {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 4px 10px; border-radius: 999px; font-size: 11.5px; font-weight: 700;
      white-space: nowrap;
    }
    .badge-dot { width: 6px; height: 6px; border-radius: 999px; background: currentColor; }
    .badge-ok { background: hsl(var(--ok-bg)); color: hsl(var(--ok-fg)); }
    .badge-warn { background: hsl(var(--warn-bg)); color: hsl(var(--warn-fg)); }
    .badge-pause { background: hsl(var(--pause-bg)); color: hsl(var(--pause-fg)); }

    .workshop-meta {
      display: flex; flex-wrap: wrap; gap: 8px 16px;
      font-size: 12.5px; color: hsl(var(--muted-foreground));
      padding: 10px 12px; border-radius: 12px;
      background: hsl(var(--card)); border: 1px solid hsl(var(--border) / 0.7);
    }
    .meta-item { display: inline-flex; align-items: center; gap: 6px; }
    .meta-item strong { color: hsl(var(--foreground)); font-weight: 600; }
    .workshop-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }

    /* Form Controls */
    .form-stack { display: grid; gap: 14px; }
    .field-row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    .field { display: grid; gap: 6px; }
    .field label, .field-label { font-size: 12.5px; font-weight: 600; color: hsl(var(--foreground)); }
    .field-hint { font-size: 11.5px; color: hsl(var(--muted-foreground)); margin: 0; }
    .input {
      width: 100%; height: 42px; padding: 0 13px; border-radius: 12px;
      border: 1px solid hsl(var(--input)); background: hsl(var(--background));
      font-size: 14px; transition: border-color 140ms ease, background-color 140ms ease;
    }
    .input:focus { background: hsl(var(--card)); border-color: hsl(var(--primary)); }
    .preset-row { display: flex; flex-wrap: wrap; gap: 6px; }
    .chip {
      height: 30px; padding: 0 11px; border-radius: 999px;
      border: 1px solid hsl(var(--border)); background: hsl(var(--card));
      color: hsl(var(--foreground)); font-size: 12px; font-weight: 600;
      cursor: pointer; transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
    }
    .chip:hover { border-color: hsl(var(--primary) / 0.5); background: hsl(var(--accent)); color: hsl(var(--accent-foreground)); }
    .mode-box {
      display: grid; gap: 12px; padding: 14px; border-radius: 16px;
      background: hsl(var(--muted) / 0.55); border: 1px solid hsl(var(--border));
    }
    .form-actions { display: flex; flex-wrap: wrap; gap: 8px; padding-top: 4px; }
    .form-actions .btn-primary { flex: 1 1 160px; }
    .empty-box {
      text-align: center; padding: 32px 16px; border-radius: 18px;
      border: 1px dashed hsl(var(--border)); color: hsl(var(--muted-foreground));
      font-size: 13.5px;
    }

    @media (max-width: 1023px) {
      .stats-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .workspace { grid-template-columns: 1fr; }
      .section-sticky { position: static; }
      .status-pill { display: none; }
    }
    @media (max-width: 639px) {
      .topbar { padding: 0 14px; }
      .main { padding: 16px 14px 32px; gap: 14px; }
      .section-card { padding: 16px; border-radius: 20px; }
      .stat-card { padding: 14px 16px; border-radius: 20px; }
      .stat-value { font-size: 24px; }
      .field-row { grid-template-columns: 1fr; }
      .input, .search-input { font-size: 16px; }
      .btn, .btn-sm { min-height: 42px; }
      .topbar .btn-text { display: none; }
      .topbar .btn-refresh { width: 40px; padding: 0; }
    }
  </style>
</head>
<body>
  <div id="login-view" class="login-shell" hidden>
    <button id="login-theme-btn" type="button" class="btn btn-outline btn-icon login-theme-btn" aria-label="Cambiar tema"></button>
    <div class="login-card">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
        </span>
        <div class="brand-copy">
          <p class="brand-title">CONTROL <em>POS</em></p>
          <p class="brand-sub">Panel privado de licencias</p>
        </div>
      </div>
      <h1>Iniciar sesión</h1>
      <p>Activa, renueva o pausa talleres externos desde tu celular o PC. Repuestos Félix está excluido.</p>
      <form id="login-form" class="form-stack">
        <div class="field">
          <label for="admin-pass">Contraseña de administrador</label>
          <input id="admin-pass" class="input" type="password" autocomplete="current-password" required autofocus />
        </div>
        <div id="login-error" class="notice notice-err" role="alert" hidden></div>
        <button type="submit" class="btn btn-primary" style="width:100%;height:44px">Entrar al panel</button>
      </form>
      <div class="login-footer">Firma Ed25519 · Gestión centralizada</div>
    </div>
  </div>

  <div id="app-view" hidden>
    <header class="topbar">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
        </span>
        <div class="brand-copy">
          <p class="brand-title">CONTROL <em>POS</em></p>
          <p class="brand-sub">Licencias de talleres</p>
        </div>
      </div>
      <div class="topbar-actions">
        <span class="status-pill"><span class="status-dot"></span>Conectado</span>
        <button id="refresh-btn" type="button" class="btn btn-outline btn-refresh" aria-label="Actualizar talleres">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>
          <span class="btn-text">Actualizar</span>
        </button>
        <button id="theme-btn" type="button" class="btn btn-outline btn-icon" aria-label="Cambiar tema"></button>
        <button id="logout-btn" type="button" class="btn btn-outline" aria-label="Cerrar sesión">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>
          <span class="btn-text">Salir</span>
        </button>
      </div>
    </header>

    <main class="main">
      <div class="page-header">
        <div>
          <h1>Control de licencias</h1>
          <p>Pausa o reanuda talleres al instante, sin fecha límite o con vencimiento automático.</p>
        </div>
      </div>

      <section class="stats-grid" aria-label="Resumen de talleres">
        <div class="stat-card stat-card-primary">
          <div>
            <p class="stat-label">Talleres registrados</p>
            <p id="stat-total" class="stat-value">0</p>
            <p class="stat-sub">Repuestos Félix excluido</p>
          </div>
          <span class="stat-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>
          </span>
        </div>
        <div class="stat-card">
          <div>
            <p class="stat-label">Activos</p>
            <p id="stat-active" class="stat-value">0</p>
            <p id="stat-active-sub" class="stat-sub">0 indefinidos · 0 con fecha</p>
          </div>
          <span class="stat-icon stat-icon-ok" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>
          </span>
        </div>
        <div class="stat-card">
          <div>
            <p class="stat-label">Con fecha / vencidos</p>
            <p id="stat-dated" class="stat-value">0</p>
            <p id="stat-dated-sub" class="stat-sub">Corte automático activo</p>
          </div>
          <span class="stat-icon stat-icon-warn" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
          </span>
        </div>
        <div class="stat-card">
          <div>
            <p class="stat-label">Pausados</p>
            <p id="stat-paused" class="stat-value">0</p>
            <p class="stat-sub">Sin pérdida de datos</p>
          </div>
          <span class="stat-icon stat-icon-pause" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="10" y1="15" x2="10" y2="9"/><line x1="14" y1="15" x2="14" y2="9"/></svg>
          </span>
        </div>
      </section>

      <div id="banner" class="notice" role="status" hidden></div>

      <div class="workspace">
        <section class="section-card">
          <div class="section-head">
            <div class="section-title-group">
              <span class="section-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="14" rx="2" ry="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/></svg>
              </span>
              <div>
                <h2>Talleres registrados</h2>
                <p>Control rápido en 1 toque: indefinido, por fecha o pausa inmediata.</p>
              </div>
            </div>
          </div>

          <div class="toolbar">
            <div class="search-wrap">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
              <input id="search-input" class="search-input" type="search" placeholder="Buscar taller…" aria-label="Buscar taller" />
            </div>
            <div class="segmented" role="group" aria-label="Filtrar talleres">
              <button type="button" class="seg-btn" data-filter="all" aria-pressed="true">Todos</button>
              <button type="button" class="seg-btn" data-filter="active" aria-pressed="false">Activos</button>
              <button type="button" class="seg-btn" data-filter="paused" aria-pressed="false">Pausados</button>
            </div>
          </div>

          <div id="license-list" class="list">
            <div class="empty-box">Cargando talleres…</div>
          </div>
        </section>

        <section class="section-card section-sticky">
          <div class="section-head">
            <div class="section-title-group">
              <span class="section-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
              </span>
              <div>
                <h2 id="editor-title">Configurar taller</h2>
                <p>Elige acceso sin vencimiento o con fecha de corte automática.</p>
              </div>
            </div>
          </div>

          <form id="edit-form" class="form-stack">
            <div class="field">
              <label for="f-slug">Identificador del taller (slug)</label>
              <input id="f-slug" class="input" type="text" placeholder="ej. gordo-r" required autocapitalize="none" spellcheck="false" />
            </div>

            <div class="field">
              <span class="field-label">Estado del servicio</span>
              <div class="segmented segmented-full" role="group" aria-label="Estado del servicio">
                <button id="st-active" type="button" class="seg-btn" aria-pressed="true">Activo</button>
                <button id="st-suspended" type="button" class="seg-btn seg-btn-danger" aria-pressed="false">Pausado</button>
              </div>
            </div>

            <div id="mode-section" class="mode-box">
              <div class="field">
                <span class="field-label">Tipo de vigencia</span>
                <div class="segmented segmented-full" role="group" aria-label="Tipo de vigencia">
                  <button id="md-indefinite" type="button" class="seg-btn" aria-pressed="true">Sin vencimiento</button>
                  <button id="md-dated" type="button" class="seg-btn" aria-pressed="false">Con fecha</button>
                </div>
                <p id="mode-hint" class="field-hint">Permanece activo indefinidamente hasta que pulses Pausar.</p>
              </div>

              <div id="dated-fields" class="form-stack" hidden>
                <div class="preset-row" aria-label="Atajos de fecha">
                  <button type="button" class="chip" data-days="7">+7 días</button>
                  <button type="button" class="chip" data-days="15">+15 días</button>
                  <button type="button" class="chip" data-days="30">+30 días</button>
                  <button type="button" class="chip" data-days="90">+90 días</button>
                  <button type="button" class="chip" data-days="365">+1 año</button>
                </div>
                <div class="field-row">
                  <div class="field">
                    <label for="f-hasta">Fecha de vencimiento</label>
                    <input id="f-hasta" class="input" type="date" />
                  </div>
                  <div class="field">
                    <label for="f-gracia">Gracia offline (días)</label>
                    <input id="f-gracia" class="input" type="number" min="0" max="90" value="5" />
                  </div>
                </div>
              </div>
            </div>

            <div class="field">
              <label for="f-contacto">Contacto de soporte (solo si está pausado)</label>
              <input id="f-contacto" class="input" type="text" placeholder="Ej. WhatsApp 809-555-0000" maxlength="120" />
            </div>

            <div class="field">
              <label for="f-mensaje">Mensaje al pausar</label>
              <input id="f-mensaje" class="input" type="text" placeholder="Servicio temporalmente pausado. Contacta al administrador para reactivar el acceso." maxlength="300" />
            </div>

            <div class="form-actions">
              <button type="submit" class="btn btn-primary">Guardar cambios</button>
              <button id="reset-btn" type="button" class="btn btn-outline">Limpiar</button>
            </div>
          </form>
        </section>
      </div>
    </main>
  </div>
  <script src="/admin/app.js" defer></script>
</body>
</html>`;

const ADMIN_JS = `(() => {
  const INDEFINITE_DATE = '2099-12-31';
  const THEME_KEY = 'felix-admin-theme';
  const SUN_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>';
  const MOON_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg>';

  const loginView = document.getElementById('login-view');
  const appView = document.getElementById('app-view');
  const loginForm = document.getElementById('login-form');
  const loginError = document.getElementById('login-error');
  const adminPass = document.getElementById('admin-pass');
  const listEl = document.getElementById('license-list');
  const bannerEl = document.getElementById('banner');
  const searchInput = document.getElementById('search-input');
  const filterBtns = Array.from(document.querySelectorAll('[data-filter]'));
  const themeBtns = [document.getElementById('theme-btn'), document.getElementById('login-theme-btn')];

  const statTotal = document.getElementById('stat-total');
  const statActive = document.getElementById('stat-active');
  const statActiveSub = document.getElementById('stat-active-sub');
  const statDated = document.getElementById('stat-dated');
  const statDatedSub = document.getElementById('stat-dated-sub');
  const statPaused = document.getElementById('stat-paused');

  const editForm = document.getElementById('edit-form');
  const editorTitle = document.getElementById('editor-title');
  const fSlug = document.getElementById('f-slug');
  const stActive = document.getElementById('st-active');
  const stSuspended = document.getElementById('st-suspended');
  const modeSection = document.getElementById('mode-section');
  const mdIndefinite = document.getElementById('md-indefinite');
  const mdDated = document.getElementById('md-dated');
  const modeHint = document.getElementById('mode-hint');
  const datedFields = document.getElementById('dated-fields');
  const fHasta = document.getElementById('f-hasta');
  const fGracia = document.getElementById('f-gracia');
  const fContacto = document.getElementById('f-contacto');
  const fMensaje = document.getElementById('f-mensaje');
  const resetBtn = document.getElementById('reset-btn');
  const presetChips = Array.from(document.querySelectorAll('[data-days]'));

  let allLicenses = [];
  let activeFilter = 'all';
  let formStatus = 'active';
  let formMode = 'indefinite';
  let selectedSlug = '';

  function applyTheme(dark) {
    document.documentElement.classList.toggle('dark', dark);
    for (const btn of themeBtns) {
      if (!btn) continue;
      btn.innerHTML = dark ? SUN_SVG : MOON_SVG;
      btn.title = dark ? 'Modo claro' : 'Modo oscuro';
    }
    try { localStorage.setItem(THEME_KEY, dark ? 'dark' : 'light'); } catch {}
  }

  (function initTheme() {
    let saved = '';
    try { saved = localStorage.getItem(THEME_KEY) || ''; } catch {}
    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    applyTheme(saved ? saved === 'dark' : prefersDark);
  })();

  for (const btn of themeBtns) {
    btn?.addEventListener('click', () => applyTheme(!document.documentElement.classList.contains('dark')));
  }

  function isIndefiniteIso(iso) {
    return typeof iso === 'string' && iso.slice(0, 4) >= '2099';
  }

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

  function formatDateEs(iso) {
    if (!iso || isIndefiniteIso(iso)) return 'Sin vencimiento';
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return iso.slice(0, 10);
    try {
      return new Intl.DateTimeFormat('es-DO', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'America/Santo_Domingo' }).format(new Date(ms));
    } catch {
      return iso.slice(0, 10);
    }
  }

  function formatSlugTitle(slug) {
    return String(slug || '').split('-').filter(Boolean).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  }

  function syncFormControls() {
    stActive.setAttribute('aria-pressed', String(formStatus === 'active'));
    stSuspended.setAttribute('aria-pressed', String(formStatus === 'suspended'));
    mdIndefinite.setAttribute('aria-pressed', String(formMode === 'indefinite'));
    mdDated.setAttribute('aria-pressed', String(formMode === 'dated'));
    modeSection.hidden = formStatus === 'suspended';
    datedFields.hidden = formStatus === 'suspended' || formMode !== 'dated';
    fHasta.required = formStatus === 'active' && formMode === 'dated';
    modeHint.textContent = formMode === 'indefinite'
      ? 'Permanece activo indefinidamente hasta que pulses Pausar ahora.'
      : 'Al pasar la fecha de corte (más los días de gracia offline), el POS se pausa automáticamente incluso sin internet.';
  }

  stActive.addEventListener('click', () => { formStatus = 'active'; syncFormControls(); });
  stSuspended.addEventListener('click', () => { formStatus = 'suspended'; syncFormControls(); });
  mdIndefinite.addEventListener('click', () => { formMode = 'indefinite'; syncFormControls(); });
  mdDated.addEventListener('click', () => {
    formMode = 'dated';
    if (!fHasta.value) fHasta.value = addDays(null, 30);
    syncFormControls();
  });

  for (const chip of presetChips) {
    chip.addEventListener('click', () => {
      const days = Number(chip.getAttribute('data-days') || '30');
      formStatus = 'active';
      formMode = 'dated';
      fHasta.value = addDays(null, days);
      syncFormControls();
    });
  }

  function resetForm() {
    selectedSlug = '';
    editorTitle.textContent = 'Configurar taller';
    fSlug.value = '';
    formStatus = 'active';
    formMode = 'indefinite';
    fHasta.value = addDays(null, 30);
    fGracia.value = '5';
    fContacto.value = '';
    fMensaje.value = '';
    syncFormControls();
    renderList();
  }
  resetBtn.addEventListener('click', resetForm);

  function showBanner(text, ok) {
    bannerEl.textContent = text;
    bannerEl.className = 'notice ' + (ok ? 'notice-ok' : 'notice-err');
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
            : 'Taller «' + payload.slug + '» activo con vencimiento al ' + formatDateEs(payload.hasta + 'T23:59:59-04:00') + '.')
        : 'Taller «' + payload.slug + '» pausado indefinidamente hasta que lo reanudes.',
      true
    );
    await loadList();
    return data;
  }

  function fillForm(item) {
    const p = item.payload || {};
    const indefinite = isIndefiniteIso(p.expiresAt);
    selectedSlug = item.slug;
    editorTitle.textContent = 'Editar · ' + formatSlugTitle(item.slug);
    fSlug.value = item.slug;
    formStatus = p.status === 'suspended' ? 'suspended' : 'active';
    formMode = (indefinite || p.status === 'suspended') ? 'indefinite' : 'dated';
    fHasta.value = (!indefinite && (p.expiresAt || '').slice(0, 10)) || addDays(null, 30);
    fGracia.value = String(p.graceDays ?? 5);
    fContacto.value = p.supportContact || '';
    fMensaje.value = p.supportMessage || '';
    syncFormControls();
    renderList();
    if (window.innerWidth < 1024) {
      editForm.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  function updateStats() {
    let activeCount = 0;
    let indefCount = 0;
    let datedCount = 0;
    let expiredCount = 0;
    let pausedCount = 0;
    for (const item of allLicenses) {
      const p = item.payload || {};
      const indef = isIndefiniteIso(p.expiresAt);
      const expired = p.status === 'active' && !indef && Number.isFinite(Date.parse(p.expiresAt)) && Date.now() > Date.parse(p.expiresAt);
      if (p.status === 'suspended') {
        pausedCount++;
      } else if (expired) {
        expiredCount++;
        datedCount++;
      } else {
        activeCount++;
        if (indef) indefCount++;
        else datedCount++;
      }
    }
    statTotal.textContent = String(allLicenses.length);
    statActive.textContent = String(activeCount);
    statActiveSub.textContent = indefCount + ' indefinido' + (indefCount === 1 ? '' : 's') + ' · ' + (activeCount - indefCount) + ' con fecha';
    statDated.textContent = String(datedCount);
    statDatedSub.textContent = expiredCount > 0 ? (expiredCount + ' vencido' + (expiredCount === 1 ? '' : 's')) : 'Corte automático al vencer';
    statPaused.textContent = String(pausedCount);
  }

  function renderList() {
    listEl.innerHTML = '';
    const q = (searchInput.value || '').trim().toLowerCase();
    const filtered = allLicenses.filter(item => {
      const p = item.payload || {};
      const isPaused = p.status === 'suspended';
      if (activeFilter === 'active' && isPaused) return false;
      if (activeFilter === 'paused' && !isPaused) return false;
      if (q && !item.slug.toLowerCase().includes(q) && !formatSlugTitle(item.slug).toLowerCase().includes(q)) return false;
      return true;
    });

    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'empty-box';
      empty.textContent = allLicenses.length ? 'No hay talleres que coincidan con el filtro.' : 'No hay talleres registrados todavía.';
      listEl.appendChild(empty);
      return;
    }

    for (const item of filtered) {
      const p = item.payload || {};
      const indefinite = isIndefiniteIso(p.expiresAt);
      const expired = p.status === 'active' && !indefinite && Number.isFinite(Date.parse(p.expiresAt)) && Date.now() > Date.parse(p.expiresAt);
      const card = document.createElement('article');
      card.className = 'workshop-card' + (selectedSlug === item.slug ? ' is-selected' : '');

      const top = document.createElement('div');
      top.className = 'workshop-top';

      const idWrap = document.createElement('div');
      idWrap.className = 'workshop-id';
      const avatar = document.createElement('span');
      avatar.className = 'workshop-avatar';
      avatar.textContent = item.slug.slice(0, 2);
      const nameBox = document.createElement('div');
      const title = document.createElement('p');
      title.className = 'workshop-name';
      title.textContent = formatSlugTitle(item.slug);
      const slugEl = document.createElement('p');
      slugEl.className = 'workshop-slug';
      slugEl.textContent = item.slug;
      nameBox.append(title, slugEl);
      idWrap.append(avatar, nameBox);

      const badge = document.createElement('span');
      badge.className = 'badge ' + (p.status === 'suspended' ? 'badge-pause' : expired ? 'badge-warn' : 'badge-ok');
      const dot = document.createElement('span');
      dot.className = 'badge-dot';
      const badgeLabel = document.createElement('span');
      badgeLabel.textContent = p.status === 'suspended'
        ? 'Pausado'
        : expired
          ? 'Vencido'
          : indefinite
            ? 'Activo · Indefinido'
            : 'Activo · Con fecha';
      badge.append(dot, badgeLabel);
      top.append(idWrap, badge);

      const meta = document.createElement('div');
      meta.className = 'workshop-meta';
      const m1 = document.createElement('span');
      m1.className = 'meta-item';
      if (p.status === 'suspended') {
        m1.innerHTML = '<span>Estado:</span> <strong>Pausado indefinidamente</strong>';
      } else if (indefinite) {
        m1.innerHTML = '<span>Vigencia:</span> <strong>Sin fecha límite</strong>';
      } else {
        m1.innerHTML = '<span>Vence:</span> <strong>' + formatDateEs(p.expiresAt) + '</strong> · Gracia: ' + (p.graceDays ?? 5) + 'd';
      }
      meta.appendChild(m1);
      if (p.supportContact) {
        const m2 = document.createElement('span');
        m2.className = 'meta-item';
        const s = document.createElement('strong');
        s.textContent = p.supportContact;
        m2.append('Contacto: ', s);
        meta.appendChild(m2);
      }

      const actions = document.createElement('div');
      actions.className = 'workshop-actions';

      if (p.status === 'suspended' || !indefinite || expired) {
        const btnResume = document.createElement('button');
        btnResume.type = 'button';
        btnResume.className = 'btn btn-ok btn-sm';
        btnResume.textContent = p.status === 'suspended' ? 'Reanudar indefinido' : 'Cambiar a indefinido';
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

      const btn30 = document.createElement('button');
      btn30.type = 'button';
      btn30.className = 'btn btn-outline btn-sm';
      btn30.textContent = (p.status === 'active' && !indefinite && !expired) ? 'Renovar +30 días' : 'Activar 30 días';
      btn30.onclick = async () => {
        btn30.disabled = true;
        try {
          await saveLicense({
            slug: item.slug,
            status: 'active',
            indefinite: false,
            hasta: addDays(p.status === 'active' && !indefinite ? p.expiresAt : null, 30),
            graceDays: p.graceDays ?? 5,
            supportContact: p.supportContact || '',
            supportMessage: p.supportMessage || '',
          });
        } catch (err) {
          showBanner(err.message, false);
        } finally {
          btn30.disabled = false;
        }
      };
      actions.append(btn30);

      if (p.status !== 'suspended') {
        const btnPause = document.createElement('button');
        btnPause.type = 'button';
        btnPause.className = 'btn btn-primary btn-sm';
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

  for (const btn of filterBtns) {
    btn.addEventListener('click', () => {
      activeFilter = btn.getAttribute('data-filter') || 'all';
      for (const b of filterBtns) b.setAttribute('aria-pressed', String(b === btn));
      renderList();
    });
  }
  searchInput.addEventListener('input', renderList);

  async function loadList() {
    try {
      const data = await api('/admin/api/licenses', { method: 'GET' });
      allLicenses = data.licenses || [];
      loginView.hidden = true;
      appView.hidden = false;
      updateStats();
      renderList();
      if (!fHasta.value) fHasta.value = addDays(null, 30);
      syncFormControls();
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
    const btn = loginForm.querySelector('button[type="submit"]');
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
      const isIndefinite = formMode === 'indefinite';
      await saveLicense({
        slug: fSlug.value.trim().toLowerCase(),
        status: formStatus,
        indefinite: isIndefinite,
        hasta: isIndefinite ? INDEFINITE_DATE : fHasta.value.trim(),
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
          return json(400, { error: 'Indica una fecha válida (YYYY-MM-DD) o selecciona Sin vencimiento.' });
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
