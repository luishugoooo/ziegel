import type { Account, HostedProject } from '@ziegel-app/sync-protocol';

export type Session = { origin: string; user: Account };
export type Row = [key: string, value: string | null];
export type Imported = { name: string; hash: string; size: number };
export type BlobKind = 'pdf' | 'png';
export interface Device {
  read(scope: string, key: string): Promise<string | null>;
  rows(scope: string): Promise<Row[]>;
  write(scope: string, rows: Row[]): Promise<void>;
  session(): Promise<Session | null>;
  code(origin: string, email: string): Promise<void>;
  login(origin: string, email: string, code: string): Promise<Session>;
  logout(): Promise<void>;
  projects(): Promise<HostedProject[]>;
  socket(project: string): Promise<string>;
  openExternal(url: string): Promise<void>;
  pick(kind?: BlobKind): Promise<Imported | null>;
  setPins(scope: string, hashes: string[]): Promise<void>;
  ensure(project: string, hash: string, kind?: BlobKind): Promise<number>;
  chunk(
    hash: string,
    offset: number,
    kind?: BlobKind,
    length?: number,
  ): Promise<string>;
  upload(project: string, hash: string): Promise<void>;
}
export type RequestMessage = {
  id: number;
  method: keyof Device;
  args: unknown[];
};
