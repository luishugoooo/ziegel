import { existsSync } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  Arch,
  type ArtifactCreated,
  archFromString,
  build,
  type CliOptions,
  LinuxPackager,
  MacPackager,
  type Packager,
  Platform,
  type Target,
  WinPackager,
} from 'electron-builder';
import {
  type BuildOptions,
  configureBuildCommand,
  createYargs,
  normalizeOptions,
} from 'electron-builder/out/builder';
import { wrap } from 'electron-builder/out/cli/cli-util';

const packagers = {
  darwin: MacPackager,
  linux: LinuxPackager,
  win32: WinPackager,
};

type InstallPlatform = keyof typeof packagers;

export function resolveInstallOptions(
  args: CliOptions,
  host = Platform.current(),
  nativeArch = archFromString(process.arch),
): BuildOptions {
  const options = normalizeOptions(args);
  const targets = options.targets?.get(host);
  if (!targets) {
    throw new Error(`--install requires packaging for ${host.name}.`);
  }
  const requested = targets.get(nativeArch);
  if (targets.size > 0 && !requested) {
    throw new Error(`--install requires packaging for ${Arch[nativeArch]}.`);
  }

  // Empty target lists let electron-builder add every architecture from the
  // release config, even when the CLI specifies a single architecture.
  const defaults = {
    darwin: ['dmg', 'zip'],
    linux: ['AppImage', 'deb'],
    win32: ['nsis'],
  }[host.nodeName as InstallPlatform];
  return {
    ...options,
    targets: host.createTarget(
      requested?.length ? requested : defaults,
      nativeArch,
    ),
  };
}

export function getInstallerPath(
  {
    arch,
    file,
    target,
  }: Pick<ArtifactCreated, 'arch' | 'file'> & {
    target: Pick<Target, 'name'> | null;
  },
  platform: InstallPlatform,
  nativeArch: Arch,
): string | undefined {
  if (platform === 'linux' && target?.name === 'deb' && arch === nativeArch) {
    return file ?? undefined;
  }
  if (
    platform === 'win32' &&
    target?.name === 'nsis' &&
    file?.endsWith('.exe') &&
    (arch === nativeArch ||
      (arch == null &&
        'archs' in target &&
        target.archs instanceof Map &&
        target.archs.has(nativeArch)))
  ) {
    return file;
  }
}

async function runInstaller(command: [string, ...string[]]): Promise<void> {
  const exitCode = await Bun.spawn(command, {
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  }).exited;
  if (exitCode !== 0) {
    throw new Error(`${basename(command[0])} exited with code ${exitCode}.`);
  }
}

async function installMacApp(bundle: string): Promise<void> {
  const applications = '/Applications';
  const destination = join(applications, basename(bundle));
  const staging = await mkdtemp(join(applications, '.ziegel-install-'));
  const replacement = join(staging, 'replacement.app');
  const backup = join(staging, 'previous.app');
  let keepBackup = false;

  try {
    await runInstaller(['/usr/bin/ditto', bundle, replacement]);
    const backedUp = await rename(destination, backup).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      },
    );

    try {
      await rename(replacement, destination);
    } catch (error) {
      if (backedUp) {
        try {
          await rename(backup, destination);
        } catch (restoreError) {
          keepBackup = true;
          throw new AggregateError(
            [error, restoreError],
            `Could not replace the app or restore it from ${backup}.`,
          );
        }
      }
      throw error;
    }
  } finally {
    if (!keepBackup) await rm(staging, { recursive: true, force: true });
  }
}

async function packageAndInstall(args: CliOptions): Promise<void> {
  const host = Platform.current();
  const platform = host.nodeName as InstallPlatform;
  const nativeArch = archFromString(process.arch);
  const options = resolveInstallOptions(args, host, nativeArch);

  const nativeArtifacts: string[] = [];
  let hostPackager: Packager | undefined;
  await build({
    ...options,
    platformPackagerFactory: (info, targetPlatform) => {
      if (targetPlatform === host) {
        hostPackager = info;
        info.onAfterPack(
          ({ appOutDir, arch, electronPlatformName, packager }) => {
            if (electronPlatformName === 'darwin') {
              const bundle = join(
                appOutDir,
                `${packager.appInfo.productFilename}.app`,
              );
              if (arch === nativeArch) nativeArtifacts.push(bundle);
            }
          },
        );
        info.onArtifactCreated((artifact) => {
          if (artifact.packager.platform === host) {
            const file = getInstallerPath(artifact, platform, nativeArch);
            if (file) nativeArtifacts.push(file);
          }
        });
      }
      const PackagerClass =
        packagers[targetPlatform.nodeName as InstallPlatform];
      return new PackagerClass(info);
    },
  });

  if (hostPackager?.cancellationToken.cancelled) {
    throw new Error('Packaging was canceled before installation.');
  }
  const artifact = nativeArtifacts.find(existsSync);
  if (!artifact) {
    const target = {
      darwin: 'macOS app bundle',
      linux: 'deb',
      win32: 'NSIS installer',
    }[platform];
    throw new Error(
      `No ${target} for ${process.arch} was built for --install.`,
    );
  }

  console.info(`Installing ${artifact}`);
  if (platform === 'darwin') {
    await installMacApp(artifact);
  } else if (platform === 'linux') {
    const command: [string, ...string[]] = [
      'apt-get',
      'install',
      '-y',
      '--reinstall',
      '--allow-downgrades',
      artifact,
    ];
    await runInstaller(
      process.getuid?.() === 0 ? command : ['sudo', ...command],
    );
  } else {
    await runInstaller([artifact, '/S']);
  }
  console.info('Ziegel installed.');
}

if (import.meta.main) {
  const args = configureBuildCommand(createYargs())
    .help()
    .strict()
    .parseSync(process.argv.slice(2));
  await wrap(packageAndInstall)(args);
}
