import { watch } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { markSize } from '@ziegel/ui/brand-mark';
import { markSvgPaths } from '../../../scripts/brand-mark';
import { generateIcons } from './generate-icons';

export type ExtensionTarget = 'chromium' | 'firefox';

const allTargets: readonly ExtensionTarget[] = ['chromium', 'firefox'];
const src = join(import.meta.dir, '../src');
const distRoot = join(import.meta.dir, '../dist');

interface BaseManifest {
  manifest_version: 3;
  name: string;
  description: string;
  version: string;
  permissions: string[];
  host_permissions: string[];
  action: {
    default_popup: string;
    default_icon: Record<string, string>;
  };
  icons: Record<string, string>;
  content_scripts: Array<{
    matches: string[];
    js: string[];
    run_at: string;
  }>;
}

export function createManifest(base: BaseManifest, target: ExtensionTarget) {
  if (target === 'firefox') {
    return {
      manifest_version: base.manifest_version,
      name: base.name,
      description: base.description,
      version: base.version,
      permissions: base.permissions,
      host_permissions: base.host_permissions,
      action: base.action,
      icons: base.icons,
      incognito: 'not_allowed',
      background: {
        scripts: ['background.js'],
      },
      content_scripts: base.content_scripts,
      content_security_policy: {
        extension_pages: "script-src 'self';",
      },
      browser_specific_settings: {
        gecko: {
          id: 'connector@ziegel.app',
          strict_min_version: '140.0',
          data_collection_permissions: {
            required: [
              'authenticationInfo',
              'browsingActivity',
              'websiteContent',
            ],
          },
        },
      },
    };
  }

  return {
    manifest_version: base.manifest_version,
    name: base.name,
    description: base.description,
    version: base.version,
    permissions: base.permissions,
    host_permissions: base.host_permissions,
    action: base.action,
    icons: base.icons,
    background: {
      service_worker: 'background.js',
    },
    content_scripts: base.content_scripts,
  };
}

function parseTargets(argv: string[]): ExtensionTarget[] {
  const index = argv.findIndex(
    (arg) => arg === '--target' || arg.startsWith('--target='),
  );
  if (index === -1) return [...allTargets];
  const value = argv[index].includes('=')
    ? argv[index].slice('--target='.length)
    : argv[index + 1];
  if (value === 'all') return [...allTargets];
  if (value === 'chromium' || value === 'firefox') return [value];
  throw new Error(
    `Unknown extension target: ${value ?? '(missing)'}. Use chromium, firefox, or all.`,
  );
}

async function bundlePopupFont(outdir: string): Promise<void> {
  const filename = 'inter-latin-wght-normal.woff2';
  const font = Bun.resolveSync(
    `@fontsource-variable/inter/files/${filename}`,
    import.meta.dir,
  );
  const css = await Bun.file(
    Bun.resolveSync('@fontsource-variable/inter/wght.css', import.meta.dir),
  ).text();
  const latinFace = css
    .split('/* inter-latin-wght-normal */')[1]
    ?.split('}')[0];
  if (!latinFace?.includes(`./files/${filename}`)) {
    throw new Error('Fontsource Inter CSS is missing the Latin variable face.');
  }
  await Promise.all([
    copyFile(font, join(outdir, filename)),
    Bun.write(
      join(outdir, 'inter.css'),
      `${latinFace.trim().replace('./files/', './')}
}
`,
    ),
    copyFile(
      Bun.resolveSync('@fontsource-variable/inter/LICENSE', import.meta.dir),
      join(outdir, 'inter-LICENSE'),
    ),
  ]);
}

async function buildTarget(
  target: ExtensionTarget,
  baseManifest: BaseManifest,
  popupHtml: string,
): Promise<void> {
  const outdir = join(distRoot, target);
  await mkdir(outdir, { recursive: true });
  const result = await Bun.build({
    entrypoints: ['background.ts', 'content.ts', 'popup.ts', 'popup.css'].map(
      (name) => join(src, name),
    ),
    outdir,
    target: 'browser',
    format: 'iife',
    minify: true,
  });
  if (!result.success)
    throw new AggregateError(result.logs, `Extension build failed (${target})`);

  const manifest = createManifest(baseManifest, target);
  await Promise.all([
    bundlePopupFont(outdir),
    generateIcons(join(outdir, 'icons')),
    Bun.write(
      join(outdir, 'manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
    ),
    Bun.write(join(outdir, 'popup.html'), popupHtml),
  ]);
  console.info(
    `Built Ziegel Connector (${target}) in apps/extension/dist/${target}`,
  );
}

async function build(targets: ExtensionTarget[]): Promise<void> {
  const baseManifest = (await Bun.file(
    join(src, 'manifest.json'),
  ).json()) as BaseManifest;
  const template = await Bun.file(join(src, 'popup.html')).text();
  const mark = `<svg xmlns="http://www.w3.org/2000/svg" class="mark" viewBox="0 0 ${markSize} ${markSize}" width="16" height="16" aria-hidden="true">${markSvgPaths.join('')}</svg>`;
  const popupHtml = template.replace('<!-- ziegel-mark -->', mark);
  await Promise.all(
    targets.map((target) => buildTarget(target, baseManifest, popupHtml)),
  );
}

if (import.meta.main) {
  const targets = parseTargets(process.argv.slice(2));
  if (process.argv.includes('--watch')) {
    let pending = false;
    let building = false;
    async function rebuild(): Promise<void> {
      pending = true;
      if (building) return;
      building = true;
      while (pending) {
        pending = false;
        try {
          await build(targets);
        } catch (error) {
          console.error(error);
        }
      }
      building = false;
    }

    const tokenStyles = dirname(
      Bun.resolveSync('@ziegel/ui/styles/tokens.css', import.meta.dir),
    );
    const onChange = () => {
      void rebuild();
    };
    watch(src, { recursive: true }, onChange);
    watch(tokenStyles, onChange);
    await rebuild();
  } else {
    await build(targets);
  }
}
