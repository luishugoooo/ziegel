export const preferencesKey = 'ziegel:v1:prefs';

const pending = new Map<
  string,
  { value: unknown; timer: ReturnType<typeof setTimeout> }
>();

export function readStorage(key: string): unknown {
  if (pending.has(key)) return pending.get(key)?.value;
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}

export function readStorageRecord(key: string): Record<string, unknown> {
  const value = readStorage(key);
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function flush(key: string) {
  const entry = pending.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  pending.delete(key);
  try {
    localStorage.setItem(key, JSON.stringify(entry.value));
  } catch {
    // The renderer can keep working when storage is disabled or full.
  }
}

export function saveDebounced(key: string, value: unknown, ms = 250) {
  clearTimeout(pending.get(key)?.timer);
  pending.set(key, { value, timer: setTimeout(() => flush(key), ms) });
}

export function flushAllStorage() {
  for (const key of pending.keys()) flush(key);
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', flushAllStorage);
  window.addEventListener('pagehide', flushAllStorage);
}

export function savePreferences(patch: Record<string, unknown>) {
  saveDebounced(preferencesKey, {
    ...readStorageRecord(preferencesKey),
    ...patch,
  });
}

export function readStorageString(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
