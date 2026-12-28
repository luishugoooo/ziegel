import type {
  HighlightColor,
  HighlightRect,
  NoteSummary,
  SmartCollection,
  SourceHighlight,
  SourceItem,
  WorkspaceData,
} from '@ziegel/shared/cli';

export type ExecutionMode = 'bridge' | 'standalone';

export interface BridgeConfig {
  url: string;
  token: string;
  source: 'env' | 'flag' | 'userData';
  userDataDir?: string;
}

export interface BridgeRuntimeDescriptor {
  port: number;
  pid?: number;
  token?: string;
  version?: string;
  startedAt?: string;
}

export interface BridgeWorkspaceSnapshot {
  revision?: number;
  workspace: WorkspaceData;
  path: string;
  notes: NoteSummary[];
  readActor?: string | null;
}

export type CliLibraryAction =
  | { kind: 'tags'; ids: string[]; add: string[]; remove: string[] }
  | {
      kind: 'tag' | 'collection';
      ids: string[];
      value: string;
      remove: boolean;
    }
  | { kind: 'read'; ids: string[]; read: boolean }
  | { kind: 'delete'; ids: string[] }
  | { kind: 'renameTag'; tag: string; replacement: string | null }
  | { kind: 'saveFilter'; filter: SmartCollection }
  | { kind: 'deleteFilter'; id: string };

export type CliSourceUpdateFields = Partial<
  Omit<
    SourceItem,
    | 'id'
    | 'createdAt'
    | 'updatedAt'
    | 'readBy'
    | 'attachments'
    | 'importOrigins'
    | 'highlights'
  >
>;

export type CliHighlightInput = Omit<
  SourceHighlight,
  'id' | 'sourceId' | 'createdAt' | 'updatedAt'
>;

export type CliHighlightUpdateFields = Partial<
  Pick<SourceHighlight, 'color' | 'annotation' | 'text' | 'section'>
>;

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  cwd: string;
  env: Record<string, string | undefined>;
}

export interface GlobalOptions {
  workspace?: string;
  json: boolean;
  standalone: boolean;
  force: boolean;
  help: boolean;
  version: boolean;
  bridgeUrl?: string;
  bridgeToken?: string;
}

export interface HighlightAnchorComputation {
  passageIndex?: number;
  page: number;
  rects: HighlightRect[];
  continuations?: { page: number; rects: HighlightRect[] }[];
  section?: string;
  matchedText?: string;
  anchorMethod: 'explicit-rects' | 'nosco-bbox' | 'pdfjs';
  color: HighlightColor;
}

export class CliError extends Error {
  constructor(
    message: string,
    public readonly exitCode = 1,
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'CliError';
  }
}
