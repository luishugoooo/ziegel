import { type TransferInfo, transferChunkBytes } from './messages';
import { bytesToBase64 } from './snapshot';

export class TransferBuffer {
  private current?: { id: string; url: string; bytes: Uint8Array };

  clear(): void {
    this.current = undefined;
  }

  begin(bytes: Uint8Array, url: string): TransferInfo {
    const id = crypto.randomUUID();
    this.current = { id, url, bytes };
    setTimeout(() => {
      if (this.current?.id === id) this.current = undefined;
    }, 30_000);
    return { id, size: bytes.length };
  }

  read(id: unknown, offset: unknown, url: string): string | undefined {
    const transfer = this.current;
    if (
      !transfer ||
      transfer.id !== id ||
      transfer.url !== url ||
      typeof offset !== 'number' ||
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset >= transfer.bytes.length
    )
      return;
    const end = offset + transferChunkBytes;
    if (end >= transfer.bytes.length) this.current = undefined;
    return bytesToBase64(transfer.bytes.subarray(offset, end));
  }
}
