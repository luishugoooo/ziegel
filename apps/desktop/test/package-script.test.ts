import { expect, test } from 'bun:test';
import { join } from 'node:path';
import {
  Arch,
  archFromString,
  type CliOptions,
  Packager,
  Platform,
} from 'electron-builder';
import {
  configureBuildCommand,
  createYargs,
  normalizeOptions,
} from 'electron-builder/out/builder';
import { resolvePackageInvocation } from '../scripts/package';
import {
  getInstallerPath,
  resolveInstallOptions,
} from '../scripts/package-install';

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

test('--install builds only what the host installer consumes', () => {
  const { builderArgs } = resolvePackageInvocation(['--install']);
  const args = configureBuildCommand(createYargs()).parseSync(builderArgs);
  const options = resolveInstallOptions(args as CliOptions);
  const host = Platform.current();
  const nativeArch = archFromString(process.arch);
  expect(options.publish).toBe('never');
  expect(options.targets?.size).toBe(1);
  const targets = options.targets?.get(host);
  expect(targets?.size).toBe(1);
  expect(targets?.get(nativeArch)).toHaveLength(1);
});

test('--install skips release formats and non-native architectures', () => {
  for (const [platform, args, format] of [
    [Platform.MAC, { mac: ['zip', 'dmg'] }, 'dir'],
    [Platform.LINUX, { linux: ['AppImage', 'deb'] }, 'deb'],
    [Platform.WINDOWS, { win: ['nsis', 'zip'] }, 'nsis'],
  ] satisfies [Platform, CliOptions, string][]) {
    const options = resolveInstallOptions(
      { ...args, arm64: true, x64: true },
      platform,
      Arch.x64,
    );
    expect(options.targets).toEqual(platform.createTarget(format, Arch.x64));
  }
});

test('--install builds the native macOS app without archives', () => {
  const options = resolveInstallOptions(
    { mac: ['zip:x64', 'dmg:arm64'], linux: ['deb'] },
    Platform.MAC,
    Arch.arm64,
  );
  expect(options.targets).toEqual(Platform.MAC.createTarget('dir', Arch.arm64));
});

test('local macOS installs skip timestamps', () => {
  const { config } = resolveInstallOptions({ mac: [] }, Platform.MAC);
  if (typeof config === 'string') throw new Error('Expected inline config');
  expect(config?.mac?.timestamp).toBe('none');
});

test('macOS installs preserve explicit signing and notarization settings', () => {
  for (const mac of [
    {
      identity: 'Example',
      timestamp: 'https://example.com',
      signIgnore: 'custom',
    },
    { notarize: true },
  ]) {
    const options = resolveInstallOptions(
      { mac: [], config: { mac } },
      Platform.MAC,
    );
    expect(options.config).toEqual({ mac });
  }
});

test('--install uses fast installer settings and respects overrides', () => {
  expect(resolveInstallOptions({ linux: [] }, Platform.LINUX).config).toEqual({
    deb: { compression: 'gz' },
  });
  expect(resolveInstallOptions({ win: [] }, Platform.WINDOWS).config).toEqual({
    compression: 'store',
    nsis: { differentialPackage: false },
  });
  const config = { compression: 'normal', nsis: { oneClick: true } } as const;
  expect(
    resolveInstallOptions({ win: [], config }, Platform.WINDOWS).config,
  ).toEqual({
    compression: 'normal',
    nsis: { oneClick: true, differentialPackage: false },
  });
});

test('--install rejects foreign-only and universal builds', () => {
  for (const args of [{ mac: ['zip:x64'] }, { mac: [], universal: true }]) {
    expect(() => resolveInstallOptions(args, Platform.MAC, Arch.arm64)).toThrow(
      '--install requires packaging for arm64',
    );
  }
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
      '-c.mac.hardenedRuntime=false',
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
    '-c.mac.hardenedRuntime=false',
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
    hardenedRuntime: 'false',
  });
});

test('only signed release builds embed the GitHub update feed', async () => {
  const projectDir = join(import.meta.dir, '..');
  const local = new Packager({ projectDir });
  await local.validateConfig();
  expect(local.config.publish).toBeNull();
  expect(local.config.mac?.notarize).toBe(false);

  const release = new Packager({
    projectDir,
    config: join(projectDir, 'electron-builder.release.yml'),
  });
  await release.validateConfig();
  expect(release.config.appId).toBe(local.config.appId);
  expect(release.config.mac?.forceCodeSigning).toBe(true);
  expect(release.config.mac?.notarize).toBe(true);
  expect(release.config.mac?.timestamp).not.toBe('none');
  for (const { config } of [local, release]) {
    const ignore = new RegExp(String(config.mac?.signIgnore));
    expect(ignore.test('Resources/en.lproj/locale.pak')).toBe(true);
    expect(ignore.test('Resources/tinymist/tinymist')).toBe(false);
    expect(ignore.test('Resources/proofreader/ziegel-proofreader')).toBe(false);
    expect(ignore.test('Contents/MacOS/Ziegel')).toBe(false);
  }
  expect(release.config.dmg?.sign).toBe(true);
  expect(release.config.dmg?.writeUpdateInfo).toBe(false);
  expect(release.config.publish).toEqual({
    provider: 'github',
    owner: 'luishugoooo',
    repo: 'ziegel',
  });
});

test('bundles legal notices, tightens macOS entitlements, and preserves Windows REG_EXPAND_SZ PATH', async () => {
  const projectDir = join(import.meta.dir, '..');
  const local = new Packager({ projectDir });
  await local.validateConfig();

  const extraResources = (local.config.extraResources ?? []) as Array<{
    from?: string;
    to?: string;
    filter?: string | string[];
  }>;
  const filters = extraResources.flatMap((entry) =>
    Array.isArray(entry.filter)
      ? entry.filter
      : entry.filter
        ? [entry.filter]
        : [],
  );
  expect(filters).toContain('LICENSE');
  expect(filters).toContain('THIRD_PARTY_NOTICES.md');
  expect(filters).toContain('OFL-1.1.txt');
  expect(filters).toContain('SOURCES.txt');

  expect(local.config.mac?.entitlements).toBe('build/entitlements.mac.plist');
  expect(local.config.mac?.entitlementsInherit).toBe(
    'build/entitlements.mac.inherit.plist',
  );
  expect(local.config.mac?.sign).toBe('build/sign-mac.cjs');

  const mainPlist = await Bun.file(
    join(projectDir, 'build/entitlements.mac.plist'),
  ).text();
  expect(mainPlist).toContain('com.apple.security.cs.allow-jit');
  expect(mainPlist).not.toContain(
    'com.apple.security.cs.disable-library-validation',
  );
  expect(mainPlist).not.toContain(
    'com.apple.security.cs.allow-unsigned-executable-memory',
  );

  const inheritPlist = await Bun.file(
    join(projectDir, 'build/entitlements.mac.inherit.plist'),
  ).text();
  expect(inheritPlist).not.toContain('com.apple.security.cs.allow-jit');
  expect(inheritPlist).not.toContain(
    'com.apple.security.cs.disable-library-validation',
  );
  expect(inheritPlist).not.toContain(
    'com.apple.security.cs.allow-unsigned-executable-memory',
  );

  const signMac = (await import('../build/sign-mac.cjs')) as {
    entitlementsForMacBinary: (filePath: string, appPath: string) => string;
    mainEntitlements: string;
    inheritEntitlements: string;
  };
  const appPath = '/tmp/Ziegel.app';
  expect(signMac.entitlementsForMacBinary(appPath, appPath)).toBe(
    signMac.mainEntitlements,
  );
  expect(
    signMac.entitlementsForMacBinary(
      '/tmp/Ziegel.app/Contents/Frameworks/Ziegel Helper (Renderer).app',
      appPath,
    ),
  ).toBe(signMac.mainEntitlements);
  expect(
    signMac.entitlementsForMacBinary(
      '/tmp/Ziegel.app/Contents/Frameworks/Ziegel Helper (GPU).app',
      appPath,
    ),
  ).toBe(signMac.mainEntitlements);
  expect(
    signMac.entitlementsForMacBinary(
      '/tmp/Ziegel.app/Contents/Resources/tinymist/tinymist',
      appPath,
    ),
  ).toBe(signMac.inheritEntitlements);
  expect(
    signMac.entitlementsForMacBinary(
      '/tmp/Ziegel.app/Contents/Resources/proofreader/ziegel-proofreader',
      appPath,
    ),
  ).toBe(signMac.inheritEntitlements);

  const installerNsh = await Bun.file(
    join(projectDir, 'build/installer.nsh'),
  ).text();
  const pathScript = await Bun.file(
    join(projectDir, 'build/update-path.ps1'),
  ).text();
  expect(installerNsh).toContain('update-path.ps1');
  expect(pathScript).toContain('DoNotExpandEnvironmentNames');
  expect(pathScript).toContain('RegistryValueKind]::ExpandString');
  expect(installerNsh).toContain('SendMessageTimeoutW');
  expect(installerNsh).toContain('customPageAfterChangeDir');
  expect(installerNsh).not.toContain('[Environment]::GetEnvironmentVariable');
  expect(installerNsh).not.toContain('[Environment]::SetEnvironmentVariable');
});
