// Runs in the document head, before styles or React paint the first screen.
(() => {
  let theme = 'light';
  let accent = '';
  try {
    if (localStorage.getItem('felix-theme') === 'dark') theme = 'dark';
    const raw = (localStorage.getItem('felix-accent-color') || '').trim().toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(raw) && raw !== '#c3131f') accent = raw;
  } catch { /* Storage may be unavailable. */ }
  const root = document.documentElement;
  const dark = theme === 'dark';
  root.classList.toggle('dark', dark);
  root.style.colorScheme = theme;
  if (!accent) return;
  const n = Number.parseInt(accent.slice(1), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn), d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h = Math.round(h * 60);
    if (h < 0) h += 360;
  }
  const l = Math.round(((max + min) / 2) * 100);
  const s = d === 0 ? 0 : Math.round((d / (1 - Math.abs(max + min - 1))) * 100);
  const neutral = s < 12;
  const lum = (rr, gg, bb) => {
    const ch = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
    return 0.2126 * ch(rr) + 0.7152 * ch(gg) + 0.0722 * ch(bb);
  };
  const hslToRgb = (hh, ss, ll) => {
    const sc = ss / 100, lc = ll / 100;
    const c = (1 - Math.abs(2 * lc - 1)) * sc;
    const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
    const m = lc - c / 2;
    let r1 = 0, g1 = 0, b1 = 0;
    if (hh < 60) { r1 = c; g1 = x; } else if (hh < 120) { r1 = x; g1 = c; }
    else if (hh < 180) { g1 = c; b1 = x; } else if (hh < 240) { g1 = x; b1 = c; }
    else if (hh < 300) { r1 = x; b1 = c; } else { r1 = c; b1 = x; }
    return [Math.round((r1 + m) * 255), Math.round((g1 + m) * 255), Math.round((b1 + m) * 255)];
  };
  const pS = dark ? (neutral ? s : Math.min(86, Math.max(32, s))) : s;
  const pL = dark ? (neutral ? Math.min(84, Math.max(66, l)) : Math.min(62, Math.max(48, l))) : Math.min(62, Math.max(18, l));
  const [pr, pg, pb] = hslToRgb(h, pS, pL);
  const fg = lum(pr, pg, pb) > 0.42 ? '240 10% 8%' : '0 0% 100%';
  const primary = `${h} ${pS}% ${pL}%`;
  const acc = dark
    ? `${h} ${neutral ? s : Math.min(52, Math.max(18, Math.round(pS * 0.55)))}% 16%`
    : `${h} ${neutral ? s : Math.min(90, Math.max(30, s))}% 96%`;
  const accFg = dark
    ? `${h} ${neutral ? s : Math.min(92, Math.max(32, pS))}% 84%`
    : `${h} ${neutral ? s : Math.min(82, Math.max(35, s))}% ${neutral ? 20 : 32}%`;
  const vars = {
    '--primary': primary, '--primary-foreground': fg, '--accent': acc, '--accent-foreground': accFg,
    '--ring': primary, '--sidebar-primary': primary, '--sidebar-primary-foreground': fg,
    '--sidebar-accent': acc, '--sidebar-accent-foreground': accFg, '--sidebar-ring': primary,
    '--chart-1': primary, '--chart-2': `${h} ${Math.min(dark ? 75 : 85, pS)}% ${dark ? 68 : 70}%`,
    '--chart-3': `${h} ${Math.min(dark ? 50 : 80, pS)}% ${dark ? 30 : 86}%`, '--red': `hsl(${primary})`, '--red-fg': `hsl(${fg})`,
  };
  for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
})();
