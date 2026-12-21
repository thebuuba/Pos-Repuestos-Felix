export const DEFAULT_ACCENT_COLOR = '#c3131f';
export const ACCENT_STORAGE_KEY = 'felix-accent-color';

export const ACCENT_PRESETS = [
  { hex: '#c3131f', label: 'Rojo clásico' },
  { hex: '#1d4ed8', label: 'Azul taller' },
  { hex: '#0284c7', label: 'Azul celeste' },
  { hex: '#059669', label: 'Verde esmeralda' },
  { hex: '#0d9488', label: 'Turquesa' },
  { hex: '#ea580c', label: 'Naranja mecánico' },
  { hex: '#d97706', label: 'Ámbar dorado' },
  { hex: '#7c3aed', label: 'Morado' },
  { hex: '#db2777', label: 'Fucsia' },
  { hex: '#27272a', label: 'Grafito' },
];

const MANAGED_VARS = [
  '--primary',
  '--primary-foreground',
  '--accent',
  '--accent-foreground',
  '--ring',
  '--sidebar-primary',
  '--sidebar-primary-foreground',
  '--sidebar-accent',
  '--sidebar-accent-foreground',
  '--sidebar-ring',
  '--chart-1',
  '--chart-2',
  '--chart-3',
  '--red',
  '--red-fg',
];

export function normalizeHexColor(value) {
  if (typeof value !== 'string') return '';
  const clean = value.trim().toLowerCase();
  if (!clean) return '';
  const withHash = clean.startsWith('#') ? clean : `#${clean}`;
  return /^#[0-9a-f]{6}$/.test(withHash) ? withHash : '';
}

function hexToRgb(hex) {
  const n = Number.parseInt(hex.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function rgbToHsl(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const delta = max - min;
  let h = 0;
  if (delta !== 0) {
    if (max === rn) h = ((gn - bn) / delta) % 6;
    else if (max === gn) h = (bn - rn) / delta + 2;
    else h = (rn - gn) / delta + 4;
    h = Math.round(h * 60);
    if (h < 0) h += 360;
  }
  const l = (max + min) / 2;
  const s = delta === 0 ? 0 : delta / (1 - Math.abs(2 * l - 1));
  return { h, s: Math.round(s * 100), l: Math.round(l * 100) };
}

function hslToRgb(h, sPct, lPct) {
  const s = sPct / 100;
  const l = lPct / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r1 = 0, g1 = 0, b1 = 0;
  if (h < 60) [r1, g1, b1] = [c, x, 0];
  else if (h < 120) [r1, g1, b1] = [x, c, 0];
  else if (h < 180) [r1, g1, b1] = [0, c, x];
  else if (h < 240) [r1, g1, b1] = [0, x, c];
  else if (h < 300) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  return {
    r: Math.round((r1 + m) * 255),
    g: Math.round((g1 + m) * 255),
    b: Math.round((b1 + m) * 255),
  };
}

function relativeLuminance(r, g, b) {
  const channel = (v) => {
    const srgb = v / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function buildAccentTokens(hex, dark = false) {
  const normalized = normalizeHexColor(hex);
  if (!normalized || normalized === DEFAULT_ACCENT_COLOR) return null;
  const { r, g, b } = hexToRgb(normalized);
  const { h, s, l } = rgbToHsl(r, g, b);
  const isNeutral = s < 12;

  if (!dark) {
    const primaryL = Math.min(62, Math.max(18, l));
    const primaryRgb = primaryL === l ? { r, g, b } : hslToRgb(h, s, primaryL);
    const fg = relativeLuminance(primaryRgb.r, primaryRgb.g, primaryRgb.b) > 0.42
      ? '240 10% 8%'
      : '0 0% 100%';
    const accentS = isNeutral ? s : Math.min(90, Math.max(30, s));
    const accentFgS = isNeutral ? s : Math.min(82, Math.max(35, s));
    const primary = `${h} ${s}% ${primaryL}%`;
    const accent = `${h} ${accentS}% 96%`;
    const accentFg = `${h} ${accentFgS}% ${isNeutral ? 20 : 32}%`;
    return {
      '--primary': primary,
      '--primary-foreground': fg,
      '--accent': accent,
      '--accent-foreground': accentFg,
      '--ring': primary,
      '--sidebar-primary': primary,
      '--sidebar-primary-foreground': fg,
      '--sidebar-accent': accent,
      '--sidebar-accent-foreground': accentFg,
      '--sidebar-ring': primary,
      '--chart-1': `${h} ${Math.min(88, s)}% ${Math.min(54, Math.max(32, primaryL))}%`,
      '--chart-2': `${h} ${Math.min(85, s)}% 70%`,
      '--chart-3': `${h} ${Math.min(80, s)}% 86%`,
      '--red': `hsl(${primary})`,
      '--red-fg': `hsl(${fg})`,
    };
  }

  const darkS = isNeutral ? s : Math.min(86, Math.max(32, s));
  const darkL = isNeutral ? Math.min(84, Math.max(66, l)) : Math.min(62, Math.max(48, l));
  const darkRgb = hslToRgb(h, darkS, darkL);
  const fg = relativeLuminance(darkRgb.r, darkRgb.g, darkRgb.b) > 0.42
    ? '240 10% 8%'
    : '0 0% 100%';
  const primary = `${h} ${darkS}% ${darkL}%`;
  const accent = `${h} ${isNeutral ? s : Math.min(52, Math.max(18, Math.round(darkS * 0.55)))}% 16%`;
  const accentFg = `${h} ${isNeutral ? s : Math.min(92, Math.max(32, darkS))}% 84%`;
  return {
    '--primary': primary,
    '--primary-foreground': fg,
    '--accent': accent,
    '--accent-foreground': accentFg,
    '--ring': primary,
    '--sidebar-primary': primary,
    '--sidebar-primary-foreground': fg,
    '--sidebar-accent': accent,
    '--sidebar-accent-foreground': accentFg,
    '--sidebar-ring': primary,
    '--chart-1': `${h} ${darkS}% ${darkL}%`,
    '--chart-2': `${h} ${Math.min(75, darkS)}% 68%`,
    '--chart-3': `${h} ${Math.min(50, darkS)}% 30%`,
    '--red': `hsl(${primary})`,
    '--red-fg': `hsl(${fg})`,
  };
}

let activeHexColor = '';
let darkObserverInstalled = false;

function paintAccentColor(hex) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const dark = root.classList.contains('dark');
  const tokens = buildAccentTokens(hex, dark);
  if (!tokens) {
    for (const key of MANAGED_VARS) root.style.removeProperty(key);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', DEFAULT_ACCENT_COLOR);
    return;
  }
  for (const [key, value] of Object.entries(tokens)) {
    root.style.setProperty(key, value);
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', normalizeHexColor(hex) || DEFAULT_ACCENT_COLOR);
}

function ensureDarkObserver() {
  if (darkObserverInstalled || typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
  darkObserverInstalled = true;
  const observer = new MutationObserver(() => {
    paintAccentColor(activeHexColor);
  });
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
}

export function applyAccentColor(hex, { persist = true } = {}) {
  const normalized = normalizeHexColor(hex);
  activeHexColor = normalized === DEFAULT_ACCENT_COLOR ? '' : normalized;
  ensureDarkObserver();
  paintAccentColor(activeHexColor);
  if (persist && typeof localStorage !== 'undefined') {
    try {
      if (activeHexColor) localStorage.setItem(ACCENT_STORAGE_KEY, activeHexColor);
      else localStorage.removeItem(ACCENT_STORAGE_KEY);
    } catch { /* ignore storage errors */ }
  }
}
