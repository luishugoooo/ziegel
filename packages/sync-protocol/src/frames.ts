export const WIRE_PROTOCOL_VERSION = 1;
export const MIN_SUPPORTED_WIRE_PROTOCOL_VERSION = 1;
export const LORO_BINARY_FORMAT_VERSION = 1;
export const SUPPORTED_LORO_BINARY_FORMAT_VERSIONS = [1] as const;
export const META_DOC_ID = 'meta';
export const SUPPORTED_ENCRYPTION_MODES = ['none'] as const;
export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;

export type EncryptionMode = (typeof SUPPORTED_ENCRYPTION_MODES)[number];
export type ProjectRole = 'owner' | 'editor' | 'viewer';

type Fields = {
  u: number;
  s: string;
  optional: string | undefined;
  bytes: Uint8Array;
  bool: boolean;
  encryption: EncryptionMode;
  modes: EncryptionMode[];
  role: ProjectRole;
  limits: { maxFrameBytes: number; maxBlobBytes: number };
};

// Order is part of v1. Integers are big-endian safe unsigned 64-bit values.
// Strings and byte arrays have a big-endian uint32 byte length.
const layouts = {
  hello: {
    wireVersion: 'u',
    loroFormatVersion: 'u',
    supportedEncryption: 'modes',
    clientId: 's',
    appVersion: 's',
  },
  welcome: {
    wireVersion: 'u',
    loroFormatVersion: 'u',
    encryption: 'encryption',
    epoch: 'u',
    role: 'role',
    projectId: 's',
    serverTime: 'u',
    limits: 'limits',
  },
  subscribe: { docId: 's', afterSeq: 'u' },
  unsubscribe: { docId: 's' },
  snapshot: {
    encryption: 'encryption',
    epoch: 'u',
    docId: 's',
    cutoffSeq: 'u',
    payload: 'bytes',
  },
  update: {
    encryption: 'encryption',
    epoch: 'u',
    docId: 's',
    seq: 'u',
    clientOpId: 's',
    payload: 'bytes',
  },
  catchup_done: { docId: 's', highWaterSeq: 'u' },
  ack: { docId: 's', clientOpId: 's', seq: 'u', duplicate: 'bool' },
  ephemeral: { docId: 's', payload: 'bytes' },
  role_changed: { role: 'role' },
  revoked: { reason: 's' },
  error: {
    code: 's',
    message: 's',
    docId: 'optional',
    clientOpId: 'optional',
    fatal: 'bool',
  },
  ping: { ts: 'u' },
  pong: { ts: 'u' },
} as const satisfies Record<string, Record<string, keyof Fields>>;

type Layouts = typeof layouts;
type FrameType = keyof Layouts;
type FrameFields<T extends FrameType> = {
  -readonly [K in keyof Layouts[T] as Layouts[T][K] extends 'optional'
    ? never
    : K]: Fields[Layouts[T][K] & keyof Fields];
} & {
  -readonly [K in keyof Layouts[T] as Layouts[T][K] extends 'optional'
    ? K
    : never]?: string;
};
export type Frame<T extends FrameType = FrameType> = {
  [K in T]: { type: K } & FrameFields<K>;
}[T];

const types = Object.keys(layouts) as FrameType[];
const roles = ['owner', 'editor', 'viewer'] as const;
const magic = [0x5a, 0x47, 0x53];
const utf8 = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const loneSurrogate =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function fail(message: string): never {
  throw new RangeError(message);
}

export class FrameCompatibilityError extends RangeError {}

function validateLimit(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0)
    fail('Invalid frame size limit');
}

export function encodeFrame(
  frame: Frame,
  maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
): Uint8Array {
  validateLimit(maxFrameBytes);
  const chunks: Uint8Array[] = [];
  let length = 0;
  const push = (bytes: Uint8Array) => {
    length += bytes.length;
    if (length > maxFrameBytes) fail('Oversized frame');
    chunks.push(bytes);
  };
  const byte = (value: number) => push(Uint8Array.of(value));
  const integer = (value: unknown) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
      fail('Invalid unsigned integer');
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setBigUint64(0, BigInt(value));
    push(bytes);
  };
  const buffer = (value: unknown) => {
    if (!(value instanceof Uint8Array) || value.length > 0xffffffff)
      fail('Invalid byte array');
    const size = new Uint8Array(4);
    new DataView(size.buffer).setUint32(0, value.length);
    push(size);
    push(value);
  };
  const string = (value: unknown) => {
    if (typeof value !== 'string' || value.length > maxFrameBytes - length)
      fail('Invalid or oversized string');
    if (loneSurrogate.test(value)) fail('Invalid Unicode string');
    buffer(utf8.encode(value));
  };
  const encryption = (value: unknown) => {
    if (value !== 'none')
      throw new FrameCompatibilityError('Unsupported encryption');
    byte(0);
  };

  const tag = types.indexOf(frame.type);
  if (tag < 0) fail('Unknown frame type');
  push(Uint8Array.of(...magic, WIRE_PROTOCOL_VERSION, tag));
  // The layout defines and checks the frame field types at the serialization boundary.
  const fields = frame as unknown as Record<string, unknown>;
  for (const [name, kind] of Object.entries(layouts[frame.type])) {
    const value = fields[name];
    switch (kind) {
      case 'u':
        integer(value);
        break;
      case 's':
        string(value);
        break;
      case 'optional':
        byte(value === undefined ? 0 : 1);
        if (value !== undefined) string(value);
        break;
      case 'bytes':
        buffer(value);
        break;
      case 'bool':
        if (typeof value !== 'boolean') fail('Invalid boolean');
        byte(Number(value));
        break;
      case 'encryption':
        encryption(value);
        break;
      case 'modes': {
        const modes = value;
        if (!Array.isArray(modes) || modes.length > 1)
          fail('Invalid encryption modes');
        byte(modes.length);
        for (const mode of modes) encryption(mode);
        break;
      }
      case 'role': {
        const index = (roles as readonly unknown[]).indexOf(value);
        if (index < 0) fail('Invalid project role');
        byte(index);
        break;
      }
      case 'limits': {
        if (
          typeof value !== 'object' ||
          value === null ||
          !('maxFrameBytes' in value) ||
          !('maxBlobBytes' in value)
        )
          fail('Invalid limits');
        integer(value.maxFrameBytes);
        integer(value.maxBlobBytes);
        break;
      }
    }
  }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

export function decodeFrame(
  bytes: Uint8Array,
  maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
): Frame {
  validateLimit(maxFrameBytes);
  if (bytes.length > maxFrameBytes) fail('Oversized frame');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  const take = (size: number) => {
    const start = offset;
    offset += size;
    if (offset > bytes.length) fail('Truncated frame');
    return start;
  };
  const byte = () => view.getUint8(take(1));
  const integer = () => {
    const value = Number(view.getBigUint64(take(8)));
    if (!Number.isSafeInteger(value)) fail('Unsafe integer');
    return value;
  };
  const bool = () => {
    const value = byte();
    if (value > 1) fail('Invalid boolean');
    return value === 1;
  };
  const buffer = () => {
    const size = view.getUint32(take(4));
    const start = take(size);
    return bytes.subarray(start, offset);
  };
  const encryption = () => {
    if (byte() !== 0)
      throw new FrameCompatibilityError('Unsupported encryption');
    return 'none';
  };
  for (const expected of magic)
    if (byte() !== expected) fail('Invalid frame magic');
  if (byte() !== WIRE_PROTOCOL_VERSION)
    throw new FrameCompatibilityError('Unsupported wire version');
  const type = types[byte()];
  if (!type) fail('Unknown frame type');
  const frame: Record<string, unknown> = { type };
  for (const [name, kind] of Object.entries(layouts[type])) {
    switch (kind) {
      case 'u':
        frame[name] = integer();
        break;
      case 's':
        frame[name] = decoder.decode(buffer());
        break;
      case 'optional':
        if (bool()) frame[name] = decoder.decode(buffer());
        break;
      case 'bytes':
        frame[name] = buffer();
        break;
      case 'bool':
        frame[name] = bool();
        break;
      case 'encryption':
        frame[name] = encryption();
        break;
      case 'modes':
        frame[name] = bool() ? [encryption()] : [];
        break;
      case 'role':
        frame[name] = roles[byte()] ?? fail('Invalid project role');
        break;
      case 'limits':
        frame[name] = { maxFrameBytes: integer(), maxBlobBytes: integer() };
        break;
    }
  }
  if (offset !== bytes.length) fail('Trailing frame bytes');
  return frame as Frame;
}
