import { existsSync } from 'node:fs';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import {
  Arch,
  type ArtifactCreated,
  archFromString,
  build,
  type CliOptions,
  DIR_TARGET,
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
import { generateIcons } from './generate-icons';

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
  if (targets.size > 0 && !targets.has(nativeArch)) {
    throw new Error(`--install requires packaging for ${Arch[nativeArch]}.`);
  }

  // Only produce the artifact consumed by the local installer. An empty
  // target list would re-enable the multi-architecture release config.
  const target = {
    darwin: DIR_TARGET,
    linux: 'deb',
    win32: 'nsis',
  }[host.nodeName as InstallPlatform];
  let { config } = options;
  if (typeof config !== 'string') {
    if (host === Platform.MAC && !config?.mac?.notarize) {
      // The framework signature seals Electron's locale data. Signing each
      // pack separately also follows framework symlinks and repeats the work.
      config = {
        ...config,
        mac: {
          signIgnore: String.raw`\.lproj/locale\.pak$`,
          timestamp: 'none',
          ...config?.mac,
        },
      };
    } else if (host === Platform.LINUX) {
      config = { ...config, deb: { compression: 'gz', ...config?.deb } };
    } else if (host === Platform.WINDOWS) {
      config = {
        compression: 'store',
        ...config,
        nsis: { differentialPackage: false, ...config?.nsis },
      };
    }
  }
  return { ...options, config, targets: host.createTarget(target, nativeArch) };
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

async function runCommand(command: [string, ...string[]]): Promise<void> {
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
    await runCommand(['/usr/bin/ditto', bundle, replacement]);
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

async function buildForInstall(options: BuildOptions): Promise<void> {
  if (options.prepackaged) {
    await build(options);
    return;
  }

  const ready = Promise.all([
    runCommand([process.execPath, 'run', 'build']),
    generateIcons(join(import.meta.dir, '../build'), process.platform),
  ]);
  const { config } = options;
  if (
    typeof config === 'string' ||
    config?.extends ||
    config?.beforePack ||
    config?.afterExtract
  ) {
    // Keep custom hooks intact and give them a complete build.
    await ready;
    await build(options);
    return;
  }

  // Vite can run while the sidecars are staged and Electron is extracted.
  // Electron Builder reads the app files immediately after this hook.
  await Promise.all([
    ready,
    build({
      ...options,
      config: {
        ...config,
        afterExtract: async () => {
          await ready;
        },
      },
    }),
  ]);
}

async function packageAndInstall(args: CliOptions): Promise<void> {
  const host = Platform.current();
  const platform = host.nodeName as InstallPlatform;
  const nativeArch = archFromString(process.arch);
  const options = resolveInstallOptions(args, host, nativeArch);

  const nativeArtifacts: string[] = [];
  let hostPackager: Packager | undefined;
  await buildForInstall({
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
    await runCommand(process.getuid?.() === 0 ? command : ['sudo', ...command]);
  } else {
    await runCommand([artifact, '/S']);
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
