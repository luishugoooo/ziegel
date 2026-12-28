import type { WorkspaceSnapshot } from '../shared/ipc';
import type { ScenarioLayoutSeed } from './fixtures';

const scenarioNames = [
  'default',
  'empty',
  'typst',
  'notes',
  'pdf',
  'welcome',
  'setup',
] as const;

export type HarnessScenarioName = (typeof scenarioNames)[number];

export function isHarnessScenarioName(
  value: unknown,
): value is HarnessScenarioName {
  return (
    typeof value === 'string' && scenarioNames.some((name) => name === value)
  );
}

export const HARNESS_ENDPOINT = '/__harness/api';
export const HARNESS_HEADER = 'x-ziegel-harness';

export interface State {
  activeWorkspaceId: string | null;
  snapshot: WorkspaceSnapshot | null;
  notes: Record<string, string>;
  typst: Record<string, string>;
}

export interface ScenarioState extends State {
  scenario: HarnessScenarioName;
  initialLayout?: ScenarioLayoutSeed;
}

export interface HarnessDrop {
  key: string;
  name: string;
  bytes: Uint8Array;
}

export interface HarnessPush {
  channel: string;
  payload: unknown;
}

export function encodeMessage(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (!(item instanceof Uint8Array)) return item;
    let bytes = '';
    for (let offset = 0; offset < item.length; offset += 8192) {
      bytes += String.fromCharCode(...item.subarray(offset, offset + 8192));
    }
    return { $ziegelBytes: btoa(bytes) };
  });
}

export function decodeMessage<T>(value: string): T {
  return JSON.parse(value, (_key, item) =>
    typeof item?.$ziegelBytes === 'string'
      ? Uint8Array.from(atob(item.$ziegelBytes), (byte) => byte.charCodeAt(0))
      : item,
  ) as T;
}
