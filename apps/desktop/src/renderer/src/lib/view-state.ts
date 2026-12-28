import {
  preferencesKey,
  readStorageRecord,
  saveDebounced,
  savePreferences,
} from './storage';

const maxViews = 128;

export interface WorkspaceViewKey {
  readonly workspaceId: string;
  readonly view: string;
  readonly parts: readonly string[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isChromeKey(key: WorkspaceViewKey): boolean {
  return (
    key === chromeViewKey ||
    (key.workspaceId === 'app' &&
      key.view === 'chrome' &&
      key.parts.length === 0)
  );
}

function viewLocation(key: WorkspaceViewKey) {
  return {
    bucket: `ziegel:v1:view:${key.workspaceId}`,
    entry: JSON.stringify([key.view, ...key.parts]),
    view: key.view,
  };
}

function touch(entries: Record<string, unknown>, key: string, value: object) {
  // Overwriting an entry also moves it to the end of the persisted LRU order.
  delete entries[key];
  entries[key] = value;
}

export function readViewState(key: WorkspaceViewKey): Record<string, unknown> {
  if (isChromeKey(key)) {
    return asRecord(readStorageRecord(preferencesKey).chrome) ?? {};
  }
  const { bucket, entry, view } = viewLocation(key);
  const entries = readStorageRecord(bucket);
  // A manual unread override is a user preference, so view eviction must not
  // re-enable auto-read for that attachment.
  if (view === 'read-suppressed') {
    return asRecord(asRecord(entries.readSuppressed)?.[entry]) ?? {};
  }
  const value = asRecord(entries[entry]);
  if (!value) return {};
  touch(entries, entry, value);
  saveDebounced(bucket, entries);
  return value;
}

export function saveViewState(key: WorkspaceViewKey, value: object) {
  if (isChromeKey(key)) {
    savePreferences({ chrome: value });
    return;
  }
  const { bucket, entry, view } = viewLocation(key);
  const entries = readStorageRecord(bucket);
  if (view === 'read-suppressed') {
    const suppressed = asRecord(entries.readSuppressed) ?? {};
    if (Object.keys(value).length) suppressed[entry] = value;
    else delete suppressed[entry];
    if (Object.keys(suppressed).length) entries.readSuppressed = suppressed;
    else delete entries.readSuppressed;
  } else {
    const isNew = !Object.hasOwn(entries, entry);
    touch(entries, entry, value);
    if (isNew) {
      const views = Object.keys(entries).filter(
        (item) => item !== 'readSuppressed',
      );
      if (views.length > maxViews) delete entries[views[0]];
    }
  }
  saveDebounced(bucket, entries);
}

export function workspaceViewKey(
  workspaceId: string,
  view: string,
  ...parts: string[]
): WorkspaceViewKey {
  return { workspaceId, view, parts };
}

export const chromeViewKey: WorkspaceViewKey = workspaceViewKey(
  'app',
  'chrome',
);
