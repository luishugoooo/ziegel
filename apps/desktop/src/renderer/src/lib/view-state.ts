function storageKey(scope: string, ...parts: string[]) {
  return `ziegel:view:v1:${JSON.stringify([scope, ...parts])}`;
}

export function readViewState(key: string): Record<string, unknown> {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (value && typeof value === 'object' && !Array.isArray(value))
      return value;
  } catch {
    // Invalid local state can be recreated as the user works.
  }
  return {};
}

export function saveViewState(key: string, value: object) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Local storage can be disabled or full.
  }
}

export function projectViewKey(
  projectId: string,
  view: string,
  ...parts: string[]
) {
  return storageKey(projectId, view, ...parts);
}

export const chromeViewKey = storageKey('app', 'chrome');
