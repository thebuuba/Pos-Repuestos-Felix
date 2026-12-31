// Búsqueda inteligente y difusa de clientes:
// - Insensible a mayúsculas, tildes y orden de palabras ("perez juan" -> "Juan Pérez").
// - Acepta teléfonos/RNC con o sin guiones ("8095551212" -> "809-555-1212").
// - Tolerancia controlada a errores tipográficos (Damerau-Levenshtein) priorizando
//   siempre coincidencias exactas, por prefijo y en orden antes que difusas.

const DIACRITICS_RE = /[\u0300-\u036f]/g;
const NON_ALNUM_RE = /[^a-z0-9]+/g;
const MAX_QUERY_CHARS = 256;
const MAX_QUERY_TOKENS = 12;
const MAX_FUZZY_TOKEN_LEN = 48;
const naturalCollator = new Intl.Collator('es', { numeric: true, sensitivity: 'base' });
const indexCache = new WeakMap();

export function normalizeCustomerText(value) {
  if (value === null || value === undefined || value === '') return '';
  return String(value).normalize('NFD').replace(DIACRITICS_RE, '').toLowerCase().trim();
}

export function compactCustomerText(value) {
  return normalizeCustomerText(value).replace(NON_ALNUM_RE, '');
}

function tokenize(normalized) {
  if (!normalized) return [];
  return normalized.split(NON_ALNUM_RE).filter(Boolean);
}

/**
 * Distancia Damerau-Levenshtein (inserción, borrado, sustitución y transposición adyacente)
 * con salida temprana cuando supera maxDist.
 */
function damerauDistance(a, b, maxDist) {
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  if (lenA === 0) return lenB <= maxDist ? lenB : maxDist + 1;
  if (lenB === 0) return lenA <= maxDist ? lenA : maxDist + 1;

  // Matriz plana de tamaño (lenA + 1) x (lenB + 1) en Uint16Array (sin desbordamiento de 8 bits).
  const cols = lenB + 1;
  const dp = new Uint16Array((lenA + 1) * cols);
  for (let i = 0; i <= lenA; i++) dp[i * cols] = i;
  for (let j = 0; j <= lenB; j++) dp[j] = j;

  for (let i = 1; i <= lenA; i++) {
    let rowMin = maxDist + 1;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lenB; j++) {
      const cb = b.charCodeAt(j - 1);
      const cost = ca === cb ? 0 : 1;
      let val = dp[(i - 1) * cols + j] + 1; // borrado
      const ins = dp[i * cols + (j - 1)] + 1; // inserción
      if (ins < val) val = ins;
      const sub = dp[(i - 1) * cols + (j - 1)] + cost; // sustitución
      if (sub < val) val = sub;
      if (
        i > 1 &&
        j > 1 &&
        ca === b.charCodeAt(j - 2) &&
        a.charCodeAt(i - 2) === cb
      ) {
        const trans = dp[(i - 2) * cols + (j - 2)] + 1;
        if (trans < val) val = trans;
      }
      dp[i * cols + j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }
  return dp[lenA * cols + lenB];
}

function isAdjacentTransposition(a, b) {
  if (a.length !== b.length || a.length < 2) return false;
  let first = -1;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      if (first === -1) first = i;
      else if (i === first + 1 && a[first] === b[i] && a[i] === b[first]) {
        return a.slice(i + 1) === b.slice(i + 1);
      } else {
        return false;
      }
    }
  }
  return false;
}

function buildEntry(c) {
  const nameNorm = normalizeCustomerText(c?.name);
  const phoneNorm = normalizeCustomerText(c?.phone);
  const rncNorm = normalizeCustomerText(c?.rnc);
  const addressNorm = normalizeCustomerText(c?.address);
  const nameCompact = nameNorm.replace(NON_ALNUM_RE, '');
  const phoneCompact = phoneNorm.replace(NON_ALNUM_RE, '');
  const rncCompact = rncNorm.replace(NON_ALNUM_RE, '');
  const nameTokens = tokenize(nameNorm);
  const extraTokens = [
    ...tokenize(phoneNorm),
    ...tokenize(rncNorm),
    ...tokenize(addressNorm),
  ];
  return {
    c,
    nameNorm,
    phoneNorm,
    rncNorm,
    nameCompact,
    phoneCompact,
    rncCompact,
    nameTokens,
    allTokens: extraTokens.length ? [...nameTokens, ...extraTokens] : nameTokens,
  };
}

function indexedCustomers(customers) {
  if (!Array.isArray(customers)) return [];
  let cached = indexCache.get(customers);
  if (!cached) {
    cached = new Array(customers.length);
    for (let i = 0; i < customers.length; i++) {
      cached[i] = buildEntry(customers[i]);
    }
    indexCache.set(customers, cached);
  }
  return cached;
}

/**
 * Evalúa un token de búsqueda contra una entrada de cliente.
 * Retorna { kind, dist, pos } o null si no coincide.
 * kind: 0 = palabra exacta, 1 = prefijo de palabra en nombre, 2 = subcadena o tel/RNC, 3 = difusa.
 */
function matchSingleToken(entry, token) {
  const { nameTokens, allTokens, nameNorm, phoneCompact, rncCompact, nameCompact } = entry;
  const len = token.length;

  // 1) Coincidencia exacta o prefijo en palabras del nombre
  for (let i = 0; i < nameTokens.length; i++) {
    const w = nameTokens[i];
    if (w === token) return { kind: 0, dist: 0, pos: i };
    if (w.startsWith(token)) return { kind: 1, dist: 0, pos: i };
  }

  // 2) Prefijo o subcadena en teléfono, RNC o nombre completo/compacto
  if (
    (phoneCompact && phoneCompact.includes(token)) ||
    (rncCompact && rncCompact.includes(token)) ||
    nameNorm.includes(token) ||
    (len >= 4 && nameCompact.includes(token))
  ) {
    const pos = nameTokens.findIndex((w) => w.includes(token));
    return { kind: 2, dist: 0, pos: pos >= 0 ? pos : 50 };
  }

  // 3) Coincidencia exacta o prefijo en tokens auxiliares (dirección, etc.)
  for (let i = nameTokens.length; i < allTokens.length; i++) {
    const w = allTokens[i];
    if (w === token || w.startsWith(token)) return { kind: 2, dist: 0, pos: 60 + i };
  }

  // 4) Búsqueda difusa controlada para errores tipográficos
  if (len < 3 || len > MAX_FUZZY_TOKEN_LEN) return null;
  if (/^\d+$/.test(token)) {
    // Los números (teléfono/RNC) no usan distancia difusa para evitar cruces engañosos
    return null;
  }

  let bestDist = Infinity;
  let bestPos = 999;

  for (let i = 0; i < nameTokens.length; i++) {
    const w = nameTokens[i];
    if (w.length < 3 || w.length > MAX_FUZZY_TOKEN_LEN) continue;
    if (len === 3) {
      // Para 3 letras, solo transposición adyacente de palabra completa o prefijo de 3 letras (ej. "jau" -> "juan" no, "lsu" -> "luis" no, "jua" ya coincidió arriba; "jau" vs "jau", "nao" vs "ano")
      if (isAdjacentTransposition(token, w) || (w.length > 3 && isAdjacentTransposition(token, w.slice(0, 3)))) {
        bestDist = 1;
        bestPos = i;
        break;
      }
      continue;
    }

    const maxDist = len >= 7 ? 2 : 1;
    // Comparar contra la palabra completa
    let d = damerauDistance(token, w, maxDist);
    // También comparar como prefijo difuso cuando la palabra es más larga (ej. "mecanik" -> "mecanica", "ferreter" -> "ferreteria")
    if (d > 1 && w.length > len) {
      const prefExact = damerauDistance(token, w.slice(0, len), 1);
      if (prefExact < d) d = prefExact;
      if (d > 1 && w.length >= len + 1) {
        const prefPlus = damerauDistance(token, w.slice(0, len + 1), 1);
        if (prefPlus < d) d = prefPlus;
      }
    }
    if (d <= maxDist && (d < bestDist || (d === bestDist && i < bestPos))) {
      bestDist = d;
      bestPos = i;
      if (d === 1 && i === 0) break;
    }
  }

  if (bestDist <= (len >= 7 ? 2 : 1)) {
    return { kind: 3, dist: bestDist, pos: bestPos };
  }
  return null;
}

function scoreEntry(entry, parsed) {
  const { q, qCompact, tokens } = parsed;
  if (!q) return 0;

  // Nivel 0: coincidencia exacta completa
  if (
    entry.nameNorm === q ||
    (qCompact && (entry.phoneCompact === qCompact || entry.rncCompact === qCompact))
  ) {
    return 0;
  }

  // Nivel 1: nombre comienza exactamente con toda la consulta
  if (entry.nameNorm.startsWith(q)) {
    return 100 + Math.min(99, entry.nameNorm.length - q.length);
  }

  // Nivel 2: consulta completa como subcadena contigua en nombre, tel o RNC
  const nameIdx = entry.nameNorm.indexOf(q);
  if (nameIdx !== -1) {
    return 200 + Math.min(99, nameIdx);
  }
  if (qCompact && qCompact.length >= 3) {
    if (entry.phoneCompact.includes(qCompact) || entry.rncCompact.includes(qCompact)) {
      return 250;
    }
    if (entry.nameCompact.includes(qCompact)) {
      return 280;
    }
  }

  if (tokens.length === 0) return -1;

  // Niveles 3–5: coincidencia por tokens en cualquier orden (+ difusa controlada)
  let maxKind = 0;
  let totalDist = 0;
  let posSum = 0;
  let prevPos = -1;
  let outOfOrderCount = 0;

  for (let i = 0; i < tokens.length; i++) {
    const res = matchSingleToken(entry, tokens[i]);
    if (!res) return -1;
    if (res.kind > maxKind) maxKind = res.kind;
    totalDist += res.dist;
    posSum += res.pos;
    if (res.pos < prevPos) outOfOrderCount += 1;
    prevPos = res.pos;
  }

  if (maxKind <= 1) {
    // Todos los tokens coinciden por palabra exacta o prefijo (en cualquier orden)
    return 300 + outOfOrderCount * 10 + Math.min(89, posSum);
  }
  if (maxKind === 2) {
    // Subcadena / tel / RNC en cualquier orden
    return 400 + outOfOrderCount * 10 + Math.min(89, posSum);
  }
  // Nivel 5: coincidencia difusa
  return 500 + totalDist * 25 + outOfOrderCount * 5 + Math.min(89, posSum);
}

function parseCustomerQuery(rawQuery) {
  const q = normalizeCustomerText(rawQuery).slice(0, MAX_QUERY_CHARS);
  if (!q) return { q: '', qCompact: '', tokens: [] };
  const qCompact = q.replace(NON_ALNUM_RE, '');
  const tokens = tokenize(q).slice(0, MAX_QUERY_TOKENS);
  return { q, qCompact, tokens };
}

export function scoreCustomerMatch(customer, rawQuery) {
  const parsed = parseCustomerQuery(rawQuery);
  if (!parsed.q) return 0;
  return scoreEntry(buildEntry(customer), parsed);
}

export function matchesCustomerQuery(customer, rawQuery) {
  return scoreCustomerMatch(customer, rawQuery) >= 0;
}

export function searchCustomers(customers, rawQuery, limit = 60) {
  if (!Array.isArray(customers) || customers.length === 0) return [];
  const parsed = parseCustomerQuery(rawQuery);
  if (!parsed.q) {
    return typeof limit === 'number' && limit > 0 ? customers.slice(0, limit) : customers.slice();
  }
  const entries = indexedCustomers(customers);
  const scored = [];
  for (let i = 0; i < entries.length; i++) {
    const score = scoreEntry(entries[i], parsed);
    if (score >= 0) {
      scored.push({ c: entries[i].c, score, idx: i });
    }
  }
  scored.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    return naturalCollator.compare(a.c?.name || '', b.c?.name || '') || a.idx - b.idx;
  });
  const count = typeof limit === 'number' && limit > 0 ? Math.min(limit, scored.length) : scored.length;
  const result = new Array(count);
  for (let i = 0; i < count; i++) result[i] = scored[i].c;
  return result;
}
