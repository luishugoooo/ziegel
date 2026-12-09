import { expect, test } from 'bun:test';
import { Arch } from 'electron-builder';
import {
  configureBuildCommand,
  createYargs,
  normalizeOptions,
} from 'electron-builder/out/builder';
import { resolvePackageInvocation } from '../scripts/package';
import { getInstallerPath } from '../scripts/package-install';

test('defaults to --publish never and preserves signing env without --ad-hoc', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    CSC_LINK: 'cert.p12',
    CSC_KEY_PASSWORD: 'secret',
    CSC_NAME: 'Ziegel',
  };

  const result = resolvePackageInvocation(['--mac'], baseEnv);

  expect(result.adHoc).toBe(false);
  expect(result.install).toBe(false);
  expect(result.builderArgs).toEqual(['--mac', '--publish', 'never']);
  expect(result.env).toEqual(baseEnv);
  expect(result.env).not.toBe(baseEnv);
});

test('handles --install locally and preserves builder arguments', () => {
  const result = resolvePackageInvocation([
    '--mac',
    '--install',
    'dmg',
    '--ad-hoc',
  ]);

  expect(result.install).toBe(true);
  expect(result.adHoc).toBe(true);
  expect(result.builderArgs.slice(0, 4)).toEqual([
    '--mac',
    'dmg',
    '--publish',
    'never',
  ]);
  expect(result.builderArgs).not.toContain('--install');
});

test('selects only the native Debian installer', () => {
  const artifact = {
    arch: Arch.x64,
    file: '/release/Ziegel.deb',
    target: { name: 'deb' },
  };

  expect(getInstallerPath(artifact, 'linux', Arch.x64)).toBe(artifact.file);
  expect(getInstallerPath(artifact, 'linux', Arch.arm64)).toBeUndefined();
  expect(
    getInstallerPath(
      { ...artifact, target: { name: 'AppImage' } },
      'linux',
      Arch.x64,
    ),
  ).toBeUndefined();
});

test('selects an NSIS installer that includes the Windows host architecture', () => {
  const target = {
    name: 'nsis',
    archs: new Map([
      [Arch.x64, 'win-unpacked'],
      [Arch.arm64, 'win-arm64-unpacked'],
    ]),
  };
  const artifact = { arch: null, file: 'C:/release/Ziegel Setup.exe', target };

  expect(getInstallerPath(artifact, 'win32', Arch.arm64)).toBe(artifact.file);
  expect(getInstallerPath(artifact, 'win32', Arch.ia32)).toBeUndefined();
  expect(
    getInstallerPath({ ...artifact, arch: Arch.x64 }, 'win32', Arch.arm64),
  ).toBeUndefined();
});

test('does not duplicate --publish when caller specifies it', () => {
  expect(
    resolvePackageInvocation(['--mac', '--publish', 'always']).builderArgs,
  ).toEqual(['--mac', '--publish', 'always']);
  expect(resolvePackageInvocation(['--mac', '-p=onTag']).builderArgs).toEqual([
    '--mac',
    '-p=onTag',
  ]);
});

test('configures macOS ad-hoc signing when --ad-hoc or --adhoc is passed', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    CSC_LINK: 'cert.p12',
    CSC_KEY_PASSWORD: 'secret',
    CSC_INSTALLER_LINK: 'installer.p12',
    CSC_INSTALLER_KEY_PASSWORD: 'secret',
    CSC_NAME: 'Ziegel',
    CSC_KEYCHAIN: '/tmp/build.keychain',
  };

  for (const flag of ['--ad-hoc', '--adhoc']) {
    const result = resolvePackageInvocation(['--mac', flag, 'dmg'], baseEnv);
    expect(result.adHoc).toBe(true);
    expect(result.builderArgs).toEqual([
      '--mac',
      'dmg',
      '--publish',
      'never',
      '-c.mac.identity=-',
      '-c.mac.notarize=false',
      '-c.mac.timestamp=none',
    ]);
    expect(result.env.PATH).toBe('/usr/bin');
    expect(result.env.CSC_IDENTITY_AUTO_DISCOVERY).toBe('false');
    expect(result.env.CSC_LINK).toBeUndefined();
    expect(result.env.CSC_KEY_PASSWORD).toBeUndefined();
    expect(result.env.CSC_INSTALLER_LINK).toBeUndefined();
    expect(result.env.CSC_INSTALLER_KEY_PASSWORD).toBeUndefined();
    expect(result.env.CSC_NAME).toBeUndefined();
    expect(result.env.CSC_KEYCHAIN).toBeUndefined();
  }

  // Does not mutate caller env.
  expect(baseEnv.CSC_LINK).toBe('cert.p12');
});

test('respects compatible explicit mac overrides without duplicating them', () => {
  const result = resolvePackageInvocation([
    '--mac',
    '--ad-hoc',
    '-c.mac.identity=-',
    '--config.mac.notarize=false',
    '-c.mac.timestamp=http://timestamp.example.test',
  ]);

  expect(result.builderArgs).toEqual([
    '--mac',
    '-c.mac.identity=-',
    '--config.mac.notarize=false',
    '-c.mac.timestamp=http://timestamp.example.test',
    '--publish',
    'never',
  ]);
});

test('rejects conflicting signing or notarization overrides with --ad-hoc', () => {
  expect(() =>
    resolvePackageInvocation(['--mac', '--ad-hoc', '-c.mac.identity=Acme']),
  ).toThrow('Cannot combine --ad-hoc with an explicit mac.identity override');

  expect(() =>
    resolvePackageInvocation([
      '--mac',
      '--ad-hoc',
      '--config.mac.identity=null',
    ]),
  ).toThrow('Cannot combine --ad-hoc with an explicit mac.identity override');

  expect(() =>
    resolvePackageInvocation(['--mac', '--ad-hoc', '-c.mac.notarize=true']),
  ).toThrow('Cannot combine --ad-hoc with macOS notarization.');

  expect(() =>
    resolvePackageInvocation(['--mac', '--ad-hoc', '--config.mac.notarize']),
  ).toThrow('Cannot combine --ad-hoc with macOS notarization.');
});

test('produces valid electron-builder CLI options for macOS ad-hoc signing', () => {
  const { builderArgs } = resolvePackageInvocation(['--mac', '--ad-hoc']);
  const parsed = configureBuildCommand(createYargs()).parseSync(builderArgs);
  const normalized = normalizeOptions(parsed as never) as {
    publish?: string;
    config?: {
      mac?: {
        identity?: string | null;
        notarize?: boolean | string;
        timestamp?: string;
      };
    };
  };

  expect(normalized.publish).toBe('never');
  expect(normalized.config?.mac).toEqual({
    identity: '-',
    notarize: 'false',
    timestamp: 'none',
  });
});
