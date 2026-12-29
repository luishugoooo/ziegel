import type { Account, HostedWorkspace } from '@ziegel-app/sync-protocol';

export type Session = { origin: string; user: Account };
export type Row = [key: string, value: string | null];
export type Imported = { name: string; hash: string; size: number };
export type BlobKind = 'pdf' | 'png';
export interface CanvasRect {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface CanvasMountConfig {
  docId: string;
  sessionId: string;
  rect: CanvasRect;
  writable: boolean;
  visible: boolean;
  paper: string;
  snapshotJson: string;
  clearUndo?: boolean;
  cardsJson?: string;
}
export interface CanvasUpdatePatch {
  docId: string;
  sessionId: string;
  acknowledgedRevision?: number;
  width?: number;
  rect?: CanvasRect;
  writable?: boolean;
  visible?: boolean;
  paper?: string;
  snapshotJson?: string;
  clearUndo?: boolean;
  remoteOpsJson?: string;
  cardsJson?: string;
}
export interface Device {
  read(scope: string, key: string): Promise<string | null>;
  rows(scope: string): Promise<Row[]>;
  write(scope: string, rows: Row[]): Promise<void>;
  session(): Promise<Session | null>;
  code(email: string): Promise<void>;
  login(email: string, code: string): Promise<Session>;
  logout(): Promise<void>;
  workspaces(): Promise<HostedWorkspace[]>;
  socket(workspace: string): Promise<string>;
  openExternal(url: string): Promise<void>;
  pick(kind?: BlobKind): Promise<Imported | null>;
  setPins(scope: string, hashes: string[]): Promise<void>;
  ensure(workspace: string, hash: string, kind?: BlobKind): Promise<number>;
  chunk(
    hash: string,
    offset: number,
    kind?: BlobKind,
    length?: number,
  ): Promise<string>;
  upload(workspace: string, hash: string): Promise<void>;
  canvasSupported(): Promise<boolean>;
  canvasMount(config: CanvasMountConfig): Promise<void>;
  canvasFinish(
    sessionId: string,
  ): Promise<Array<{ revision: number; opsJson: string }>>;
  canvasUpdate(patch: CanvasUpdatePatch): Promise<void>;
  canvasUndo(sessionId: string): Promise<void>;
  canvasRedo(sessionId: string): Promise<void>;
}
export type RequestMessage = {
  id: number;
  method: keyof Device;
  args: unknown[];
};
