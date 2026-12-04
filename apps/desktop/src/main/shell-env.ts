import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

export function buildAugmentedEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
  home = homedir(),
): NodeJS.ProcessEnv {
  const windows = platform === 'win32';
  const path = windows ? win32 : posix;
  const pathKey = windows
    ? (Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH')
    : 'PATH';
  const paths = [
    ...(env[pathKey]?.split(path.delimiter) ?? []),
    path.join(home, '.cargo', 'bin'),
    path.join(home, '.local', 'bin'),
    ...(windows
      ? [path.join(home, 'scoop', 'shims')]
      : [
          ...(platform === 'darwin'
            ? ['/opt/homebrew/bin', '/opt/local/bin']
            : ['/snap/bin']),
          '/usr/local/bin',
          path.join(home, '.nix-profile', 'bin'),
          '/nix/var/nix/profiles/default/bin',
        ]),
  ];
  return {
    ...env,
    [pathKey]: [...new Set(paths.filter(Boolean))].join(path.delimiter),
  };
}
