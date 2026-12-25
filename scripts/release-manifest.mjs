export function mergeLatestManifest(existing, incoming) {
  if (!incoming || typeof incoming !== 'object' || !incoming.version || !incoming.platforms) {
    throw new Error('Manifiesto de actualización entrante inválido.');
  }
  const version = String(incoming.version).trim();
  const basePlatforms = existing && String(existing.version || '').trim() === version && existing.platforms && typeof existing.platforms === 'object'
    ? existing.platforms
    : {};
  const merged = { ...basePlatforms, ...incoming.platforms };
  const sortedPlatforms = {};
  for (const key of Object.keys(merged).sort()) {
    const entry = merged[key];
    if (entry && typeof entry === 'object' && entry.signature && entry.url) {
      sortedPlatforms[key] = {
        signature: String(entry.signature).trim(),
        url: String(entry.url).trim(),
      };
    }
  }
  return {
    version,
    notes: String(incoming.notes || existing?.notes || `Actualización automática v${version}.`),
    pub_date: String(incoming.pub_date || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')),
    platforms: sortedPlatforms,
  };
}

export function mergeSha256Text(existingText = '', incomingText = '') {
  const map = new Map();
  for (const text of [existingText, incomingText]) {
    for (const rawLine of String(text || '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = /^([0-9a-fA-F]{64})\s+(.+)$/.exec(line);
      if (!match) continue;
      map.set(match[2].trim(), match[1].toLowerCase());
    }
  }
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([filename, hash]) => `${hash}  ${filename}`)
    .join('\n') + (map.size ? '\n' : '');
}
