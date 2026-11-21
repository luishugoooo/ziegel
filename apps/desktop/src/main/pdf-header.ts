import { open } from 'node:fs/promises';

const magic = Buffer.from('%PDF-');
export const pdfHeaderBytes = 1024;

export function hasPdfHeader(buffer: Buffer): boolean {
  return buffer.subarray(0, pdfHeaderBytes).includes(magic);
}

export async function verifyPdfHeader(path: string): Promise<void> {
  const file = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(pdfHeaderBytes);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (!hasPdfHeader(buffer.subarray(0, bytesRead)))
      throw new Error('The file does not contain a PDF header.');
  } finally {
    await file.close();
  }
}

export async function* validatePdfStream(
  chunks: AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  let verified = false;
  let prefix = Buffer.alloc(0);
  for await (const chunk of chunks) {
    if (!verified) {
      prefix = Buffer.concat([
        prefix,
        chunk.subarray(0, pdfHeaderBytes - prefix.length),
      ]);
      verified = hasPdfHeader(prefix);
      if (!verified && prefix.length === pdfHeaderBytes)
        throw new Error('The download does not contain a PDF header.');
    }
    yield chunk;
  }
  if (!verified) throw new Error('The download does not contain a PDF header.');
}
