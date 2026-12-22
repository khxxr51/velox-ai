// Multi-key pool rotation: round-robin + 60s cooldown per key.
// Never returns any portion of an actual key; only counts.

const COOLDOWN_MS = 60_000;

type KeyEntry = { value: string; cooldownUntil: number };

type Pool = Map<string, KeyEntry[]>;

const pools = new Map<string, Pool>();

// Round-robin cursor per provider so consecutive picks spread across keys.
const cursors = new Map<string, number>();

function splitKeys(raw: string): string[] {
  return raw
    .split(/[,\n\r]+/)
    .map((k) => k.trim().replace(/^["'`]+|["'`]+$/g, '').trim())
    .filter(Boolean);
}

function dedupe(values: string[]): string[] {
  return Array.from(new Set(values));
}

function readProviderKeys(envNames: string[]): string[] {
  const found: string[] = [];
  for (const name of envNames) {
    const raw = (process.env[name] || '').trim();
    if (raw) found.push(...splitKeys(raw));
  }
  return dedupe(found);
}

function ensurePool(provider: string, keys: string[]): void {
  if (pools.has(provider)) return;
  const pool: Pool = new Map();
  const entries: KeyEntry[] = keys.map((value) => ({ value, cooldownUntil: 0 }));
  pool.set(provider, entries);
  pools.set(provider, pool);
  cursors.set(provider, 0);
}

export function refreshPool(provider: string, envNames: string[]): void {
  // Force re-read env even if pool already populated.
  const keys = readProviderKeys(envNames);
  if (!pools.has(provider)) ensurePool(provider, keys);
  const pool = pools.get(provider);
  if (!pool) return;
  const current = pool.get(provider) || [];
  const kept = current.filter((entry) => keys.includes(entry.value));
  const added = keys.filter((value) => !current.some((entry) => entry.value === value));
  const removed = current.filter((entry) => !keys.includes(entry.value));
  void removed;
  const next = [...kept, ...added.map((value) => ({ value, cooldownUntil: 0 }))];
  pool.set(provider, next);
  if (next.length === 0) cursors.set(provider, 0);
}

export function configurePool(provider: string, envNames: string[]): void {
  const keys = readProviderKeys(envNames);
  if (!pools.has(provider)) ensurePool(provider, keys);
  const pool = pools.get(provider);
  if (!pool) return;
  const current = pool.get(provider) || [];
  // Re-read env if pool is empty (lazy init for late-loaded env vars).
  const effectiveKeys = current.length === 0 ? keys : keys.length ? keys : current.map((e) => e.value);
  const kept = current.filter((entry) => effectiveKeys.includes(entry.value));
  const added = effectiveKeys.filter((value) => !current.some((entry) => entry.value === value));
  const next = [...kept, ...added.map((value) => ({ value, cooldownUntil: 0 }))];
  pool.set(provider, next);
  if (next.length === 0) cursors.set(provider, 0);
}

function poolOf(provider: string): KeyEntry[] {
  return pools.get(provider)?.get(provider) || [];
}

export function getAvailableKeys(provider: string, keys: string[]): string[] {
  const entries = poolOf(provider);
  if (entries.length === 0) return keys;
  return keys.filter((key) => {
    const entry = entries.find((e) => e.value === key);
    return !entry || !isOnCooldown(entry);
  });
}

export function markKeyCooldown(provider: string, keyIndex: number): void {
  const entries = poolOf(provider);
  if (!entries[keyIndex]) return;
  entries[keyIndex].cooldownUntil = Date.now() + COOLDOWN_MS;
}

function isOnCooldown(entry: KeyEntry): boolean {
  return entry.cooldownUntil > Date.now();
}

export function getNextKey(provider: string): string | null {
  const entries = poolOf(provider);
  if (entries.length === 0) return null;
  const cursor = (cursors.get(provider) || 0) % entries.length;
  let index = cursor;
  let attempts = 0;
  while (attempts < entries.length) {
    if (!isOnCooldown(entries[index])) {
      cursors.set(provider, (index + 1) % entries.length);
      return entries[index].value;
    }
    index = (index + 1) % entries.length;
    attempts++;
  }
  // All keys on cooldown: still return the least-cooled key so callers can decide.
  let best = entries[0];
  for (const entry of entries) {
    if (entry.cooldownUntil < best.cooldownUntil) best = entry;
  }
  cursors.set(provider, (entries.indexOf(best) + 1) % entries.length);
  return best.value;
}

export function getKeyPoolStatus(): Record<string, { total: number; active: number; cooldown: number }> {
  const out: Record<string, { total: number; active: number; cooldown: number }> = {};
  for (const [provider, pool] of pools) {
    const entries = pool.get(provider) || [];
    let active = 0;
    let cooling = 0;
    for (const entry of entries) {
      if (isOnCooldown(entry)) cooling++;
      else active++;
    }
    out[provider] = { total: entries.length, active, cooldown: cooling };
  }
  return out;
}

// Convenience: configure the standard providers once at module load.
configurePool('gemini', ['GEMINI_API_KEY', 'GEMINI_API_KEYS']);
configurePool('mistral', ['MISTRAL_API_KEY', 'MISTRAL_API_KEYS']);
configurePool('groq', ['GROQ_API_KEY', 'GROQ_API_KEYS']);
configurePool('cerebras', ['CEREBRAS_API_KEY', 'CEREBRAS_API_KEYS']);
