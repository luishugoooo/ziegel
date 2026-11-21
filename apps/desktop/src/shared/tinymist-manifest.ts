// Tinymist v0.15.12 embeds Typst 0.15.1.
export const TINYMIST_VERSION = 'v0.15.12';
export const TINYMIST_RELEASE_URL = `https://github.com/Myriad-Dreamin/tinymist/releases/download/${TINYMIST_VERSION}`;

export type TinymistTarget =
  | 'darwin/arm64'
  | 'darwin/x64'
  | 'linux/x64'
  | 'linux/arm64'
  | 'win32/x64'
  | 'win32/arm64';

export const TINYMIST_ASSETS = {
  'darwin/arm64': {
    filename: 'tinymist-aarch64-apple-darwin.tar.gz',
    sha256: '5f77362580b0bfc8a31b47718dfe3f426ce854d59f04030ade398f1926167b06',
    format: 'tar.gz',
  },
  'darwin/x64': {
    filename: 'tinymist-x86_64-apple-darwin.tar.gz',
    sha256: '557a9febd4320b190970ca37b8536e3789c853dcf4b435828c355b3fdb967e9d',
    format: 'tar.gz',
  },
  'linux/x64': {
    filename: 'tinymist-x86_64-unknown-linux-musl.tar.gz',
    sha256: 'bb9c73151dd16864f5bb2c426aa990de424985969bea54b5c4a7d5373cedcab2',
    format: 'tar.gz',
  },
  'linux/arm64': {
    filename: 'tinymist-aarch64-unknown-linux-musl.tar.gz',
    sha256: '9dfdd715cfa3e6636ba8e59df445bdbc70a45cdb6710d0ff3d61c4a948912db6',
    format: 'tar.gz',
  },
  'win32/x64': {
    filename: 'tinymist-x86_64-pc-windows-msvc.zip',
    sha256: '7dfa68a764363bf825871c7d0ea302b6590a33b5b3ae43585e34d04296e987b1',
    format: 'zip',
  },
  'win32/arm64': {
    filename: 'tinymist-aarch64-pc-windows-msvc.zip',
    sha256: 'c97b019b99be096000352975fff5ac5e7d6c58c31b63af3712091768f9dec455',
    format: 'zip',
  },
} as const satisfies Record<
  TinymistTarget,
  {
    filename: string;
    sha256: string;
    format: 'tar.gz' | 'zip';
  }
>;
