import { randomUUID } from 'expo-crypto';

// Ensure crypto.randomUUID exists in Hermes for @ziegel/sync-core and workspace IDs.
const g = globalThis as unknown as {
  crypto?: { randomUUID?: () => string };
  TextEncoder?: typeof TextEncoder;
  TextDecoder?: typeof TextDecoder;
};

if (!g.crypto) {
  g.crypto = { randomUUID };
} else if (typeof g.crypto.randomUUID !== 'function') {
  g.crypto.randomUUID = randomUUID;
}

// Hermes/RN TextDecoder does not always support `{ fatal: true, ignoreBOM: true }`,
// which @ziegel-app/sync-protocol requires for wire-frame UTF-8 validation.
function supportsFatalUtf8Decoder(): boolean {
  if (typeof g.TextDecoder !== 'function') return false;
  try {
    const dec = new g.TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let threw = false;
    try {
      dec.decode(new Uint8Array([0xff, 0xfe]));
    } catch {
      threw = true;
    }
    return (
      threw &&
      dec.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x61])) === '\ufeffa'
    );
  } catch {
    return false;
  }
}

class PureUtf8Encoder {
  readonly encoding = 'utf-8';

  encode(input = ''): Uint8Array {
    const bytes: number[] = [];
    for (let i = 0; i < input.length; i++) {
      let cp = input.charCodeAt(i);
      if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < input.length) {
        const next = input.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
          i++;
        } else {
          cp = 0xfffd;
        }
      } else if (cp >= 0xd800 && cp <= 0xdfff) {
        cp = 0xfffd;
      }
      if (cp < 0x80) {
        bytes.push(cp);
      } else if (cp < 0x800) {
        bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
      } else if (cp < 0x10000) {
        bytes.push(
          0xe0 | (cp >> 12),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f),
        );
      } else {
        bytes.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f),
        );
      }
    }
    return new Uint8Array(bytes);
  }
}

class PureUtf8Decoder {
  readonly encoding = 'utf-8';
  readonly fatal: boolean;
  readonly ignoreBOM: boolean;

  constructor(
    label = 'utf-8',
    options?: { fatal?: boolean; ignoreBOM?: boolean },
  ) {
    const normalized = label.trim().toLowerCase();
    if (normalized !== 'utf-8' && normalized !== 'utf8') {
      throw new RangeError(`Unsupported encoding: ${label}`);
    }
    this.fatal = Boolean(options?.fatal);
    this.ignoreBOM = Boolean(options?.ignoreBOM);
  }

  decode(input?: ArrayBufferView | ArrayBuffer): string {
    if (!input) return '';
    const bytes =
      input instanceof Uint8Array
        ? input
        : ArrayBuffer.isView(input)
          ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
          : new Uint8Array(input);
    let i = 0;
    if (
      !this.ignoreBOM &&
      bytes.length >= 3 &&
      bytes[0] === 0xef &&
      bytes[1] === 0xbb &&
      bytes[2] === 0xbf
    ) {
      i = 3;
    }
    let out = '';
    const fail = () => {
      if (this.fatal) throw new TypeError('Invalid UTF-8 byte sequence');
      out += '\ufffd';
    };
    while (i < bytes.length) {
      const b0 = bytes[i++];
      if (b0 < 0x80) {
        out += String.fromCharCode(b0);
      } else if (b0 >= 0xc2 && b0 <= 0xdf) {
        if (i >= bytes.length) {
          fail();
          break;
        }
        const b1 = bytes[i++];
        if ((b1 & 0xc0) !== 0x80) {
          i--;
          fail();
          continue;
        }
        out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
      } else if (b0 >= 0xe0 && b0 <= 0xef) {
        if (i + 1 >= bytes.length) {
          fail();
          break;
        }
        const b1 = bytes[i++];
        const b2 = bytes[i++];
        const minB1 = b0 === 0xe0 ? 0xa0 : 0x80;
        const maxB1 = b0 === 0xed ? 0x9f : 0xbf;
        if (b1 < minB1 || b1 > maxB1 || (b2 & 0xc0) !== 0x80) {
          i -= 2;
          fail();
          continue;
        }
        const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
        out += String.fromCharCode(cp);
      } else if (b0 >= 0xf0 && b0 <= 0xf4) {
        if (i + 2 >= bytes.length) {
          fail();
          break;
        }
        const b1 = bytes[i++];
        const b2 = bytes[i++];
        const b3 = bytes[i++];
        const minB1 = b0 === 0xf0 ? 0x90 : 0x80;
        const maxB1 = b0 === 0xf4 ? 0x8f : 0xbf;
        if (
          b1 < minB1 ||
          b1 > maxB1 ||
          (b2 & 0xc0) !== 0x80 ||
          (b3 & 0xc0) !== 0x80
        ) {
          i -= 3;
          fail();
          continue;
        }
        const cp =
          ((b0 & 0x07) << 18) |
          ((b1 & 0x3f) << 12) |
          ((b2 & 0x3f) << 6) |
          (b3 & 0x3f);
        const offset = cp - 0x10000;
        out += String.fromCharCode(
          0xd800 + (offset >> 10),
          0xdc00 + (offset & 0x3ff),
        );
      } else {
        fail();
      }
    }
    return out;
  }
}

if (typeof g.TextEncoder !== 'function') {
  g.TextEncoder = PureUtf8Encoder as unknown as typeof TextEncoder;
}
if (!supportsFatalUtf8Decoder()) {
  g.TextDecoder = PureUtf8Decoder as unknown as typeof TextDecoder;
}
