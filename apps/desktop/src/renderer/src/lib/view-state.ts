import {
  preferencesKey,
  readStorageRecord,
  saveDebounced,
  savePreferences,
} from './storage';

const legacyPrefix = 'ziegel:view:v1:';
const maxViews = 128;

function viewLocation(key: string) {
  if (!key.startsWith(legacyPrefix)) return;
  try {
    const [projectId, ...parts] = JSON.parse(
      key.slice(legacyPrefix.length),
    ) as string[];
    return {
      bucket: `ziegel:v1:view:${projectId}`,
      entry: JSON.stringify(parts),
      view: parts[0],
    };
  } catch {
    // Older callers may supply a raw storage key.
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function touch(entries: Record<string, unknown>, key: string, value: object) {
  // Overwriting an entry also moves it to the end of the persisted LRU order.
  delete entries[key];
  entries[key] = value;
}

export function readViewState(key: string): Record<string, unknown> {
  if (key === chromeViewKey) {
    return (
      asRecord(readStorageRecord(preferencesKey).chrome) ??
      readStorageRecord(key)
    );
  }
  const location = viewLocation(key);
  if (!location) return readStorageRecord(key);
  const { bucket, entry, view } = location;
  const entries = readStorageRecord(bucket);
  // A manual unread override is a user preference, so view eviction must not
  // re-enable auto-read for that attachment.
  const suppressed = asRecord(entries.readSuppressed);
  if (view === 'read-suppressed')
    return asRecord(suppressed?.[entry]) ?? readStorageRecord(key);
  const value = asRecord(entries[entry]);
  if (!value) return readStorageRecord(key);
  touch(entries, entry, value);
  saveDebounced(bucket, entries);
  return value;
}

export function saveViewState(key: string, value: object) {
  if (key === chromeViewKey) {
    savePreferences({ chrome: value });
    return;
  }
  const location = viewLocation(key);
  if (!location) {
    saveDebounced(key, value);
    return;
  }
  const { bucket, entry, view } = location;
  const entries = readStorageRecord(bucket);
  if (view === 'read-suppressed') {
    const suppressed = asRecord(entries.readSuppressed) ?? {};
    // Preserve an explicit override when replacing a legacy suppression.
    suppressed[entry] = value;
    entries.readSuppressed = suppressed;
  } else {
    const isNew = !Object.hasOwn(entries, entry);
    touch(entries, entry, value);
    if (isNew) {
      const views = Object.keys(entries).filter(
        (key) => key !== 'readSuppressed',
      );
      if (views.length > maxViews) delete entries[views[0]];
    }
  }
  saveDebounced(bucket, entries);
}

export function projectViewKey(
  projectId: string,
  view: string,
  ...parts: string[]
) {
  return `${legacyPrefix}${JSON.stringify([projectId, view, ...parts])}`;
}

export const chromeViewKey = projectViewKey('app', 'chrome');
