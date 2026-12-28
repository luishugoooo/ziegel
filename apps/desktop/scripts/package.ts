import { join } from 'node:path';
import { $ } from 'bun';

const AD_HOC_FLAGS = new Set(['--ad-hoc', '--adhoc']);
const MAC_SIGNING_ENV_KEYS = [
  'CSC_LINK',
  'CSC_KEY_PASSWORD',
  'CSC_INSTALLER_LINK',
  'CSC_INSTALLER_KEY_PASSWORD',
  'CSC_NAME',
  'CSC_KEYCHAIN',
] as const;

export interface PackageInvocation {
  adHoc: boolean;
  install: boolean;
  builderArgs: string[];
  env: NodeJS.ProcessEnv;
}

function hasPublishArg(args: readonly string[]): boolean {
  return args.some(
    (arg) =>
      arg === '--publish' ||
      arg === '-p' ||
      arg.startsWith('--publish=') ||
      arg.startsWith('-p='),
  );
}

function readConfigOption(
  args: readonly string[],
  key: string,
): string | undefined {
  const prefixes = [`-c.${key}`, `--config.${key}`];
  let value: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    for (const prefix of prefixes) {
      if (arg === prefix) {
        const next = args[index + 1];
        value = next && !next.startsWith('-') ? next : 'true';
      } else if (arg.startsWith(`${prefix}=`)) {
        value = arg.slice(prefix.length + 1);
      }
    }
  }
  return value;
}

export function resolvePackageInvocation(
  args: readonly string[],
  baseEnv: NodeJS.ProcessEnv = process.env,
): PackageInvocation {
  let adHoc = false;
  let install = false;
  const forwardedArgs: string[] = [];

  for (const arg of args) {
    if (AD_HOC_FLAGS.has(arg)) {
      adHoc = true;
    } else if (arg === '--install') {
      install = true;
    } else {
      forwardedArgs.push(arg);
    }
  }

  const builderArgs = [...forwardedArgs];
  if (!hasPublishArg(builderArgs)) {
    builderArgs.push('--publish', 'never');
  }

  const env: NodeJS.ProcessEnv = { ...baseEnv };
  if (adHoc) {
    const identityOverride = readConfigOption(forwardedArgs, 'mac.identity');
    if (identityOverride !== undefined && identityOverride !== '-') {
      throw new Error(
        `Cannot combine --ad-hoc with an explicit mac.identity override (${identityOverride}).`,
      );
    }

    const notarizeOverride = readConfigOption(forwardedArgs, 'mac.notarize');
    if (notarizeOverride !== undefined && notarizeOverride !== 'false') {
      throw new Error('Cannot combine --ad-hoc with macOS notarization.');
    }

    if (identityOverride === undefined) {
      builderArgs.push('-c.mac.identity=-');
    }
    if (notarizeOverride === undefined) {
      builderArgs.push('-c.mac.notarize=false');
    }
    if (readConfigOption(forwardedArgs, 'mac.timestamp') === undefined) {
      builderArgs.push('-c.mac.timestamp=none');
    }
    if (readConfigOption(forwardedArgs, 'mac.hardenedRuntime') === undefined) {
      builderArgs.push('-c.mac.hardenedRuntime=false');
    }

    for (const key of MAC_SIGNING_ENV_KEYS) {
      delete env[key];
    }
    env.CSC_IDENTITY_AUTO_DISCOVERY = 'false';
  }

  return { adHoc, install, builderArgs, env };
}

if (import.meta.main) {
  const desktopDir = join(import.meta.dir, '..');
  const { adHoc, install, builderArgs, env } = resolvePackageInvocation(
    process.argv.slice(2),
  );
  if (adHoc) {
    console.info('Using macOS ad-hoc code signing (mac.identity="-").');
  }
  if (install) {
    process.exitCode = await Bun.spawn(
      [process.execPath, 'scripts/package-install.ts', ...builderArgs],
      {
        cwd: desktopDir,
        env: { ...env, NO_UPDATE_NOTIFIER: '1' },
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
      },
    ).exited;
  } else {
    await $`bun run generate:icons`.cwd(desktopDir);
    await $`bun run build`.cwd(desktopDir);
    await $`bun run electron-builder ${builderArgs}`.cwd(desktopDir).env(env);
  }
}
