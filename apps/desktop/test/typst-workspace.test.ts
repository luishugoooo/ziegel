import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceManager } from '../src/main/workspace-manager';
import {
  clearMovedTypstPreviewStatus,
  collectPreferredTypstRoots,
  diagnosticAppliesToRoot,
} from '../src/renderer/src/lib/stores/typst.svelte';
import {
  buildTypstTree,
  canDropTypstEntry,
  disambiguateTabPaths,
  filterTypstTree,
  formatAssetSize,
  isTypstImageAsset,
  isTypstPathInside,
  normalizeTypstChildPath,
  remapTypstPath,
  resolveTypstDocumentRoots,
  typstImageMimeType,
  typstMoveDestination,
} from '../src/renderer/src/lib/typst-tree';
import { rewriteTypstMovedPaths } from '../src/shared/typst-path-rewrite';

const TS = '2026-11-22T12:00:00.000Z';

describe('typst workspace tree helpers', () => {
  test('filters by name, keeping ancestors and the contents of matching folders', () => {
    const tree = buildTypstTree([
      { path: 'typst/chapters/intro.typ', name: 'intro', updatedAt: TS },
      { path: 'typst/chapters/methods.typ', name: 'methods', updatedAt: TS },
      { path: 'typst/main.typ', name: 'main', updatedAt: TS },
    ]);

    expect(filterTypstTree(tree, '  INTRO ')).toMatchObject([
      { name: 'chapters', children: [{ name: 'intro.typ' }] },
    ]);
    expect(filterTypstTree(tree, 'chap')).toEqual([tree[0]]);
    expect(filterTypstTree(tree, 'missing')).toEqual([]);
    expect(filterTypstTree(tree, ' ')).toBe(tree);
    expect(tree[0]).toMatchObject({
      children: [{ name: 'intro.typ' }, { name: 'methods.typ' }],
    });
  });

  test('places folders before files and assets and includes empty folders', () => {
    const tree = buildTypstTree(
      [
        { path: 'typst/zebra.typ', name: 'zebra', updatedAt: TS },
        { path: 'typst/main.typ', name: 'main', updatedAt: TS },
        { path: 'typst/chapters/intro.typ', name: 'intro', updatedAt: TS },
        {
          path: 'typst/chapters/methods.typ',
          name: 'methods',
          updatedAt: TS,
        },
        { path: 'typst/appendix/intro.typ', name: 'intro', updatedAt: TS },
      ],
      [
        {
          path: 'typst/figures/plot.png',
          name: 'plot.png',
          extension: '.png',
          sizeBytes: 1200,
          updatedAt: TS,
        },
        {
          path: 'typst/styles/apa.csl',
          name: 'apa.csl',
          extension: '.csl',
          sizeBytes: 4200,
          updatedAt: TS,
        },
        {
          path: 'typst/logo.svg',
          name: 'logo.svg',
          extension: '.svg',
          sizeBytes: 512,
          updatedAt: TS,
        },
      ],
      [
        { path: 'typst/empty-dir', name: 'empty-dir' },
        { path: 'typst/empty-dir/nested', name: 'nested' },
        { path: 'typst/chapters', name: 'chapters' },
        { path: 'typst/figures', name: 'figures' },
      ],
    );

    expect(tree.map((node) => `${node.kind}:${node.name}`)).toEqual([
      'folder:appendix',
      'folder:chapters',
      'folder:empty-dir',
      'folder:figures',
      'folder:styles',
      'asset:logo.svg',
      'typst:main.typ',
      'typst:zebra.typ',
    ]);

    const emptyDir = tree.find((node) => node.path === 'typst/empty-dir');
    expect(emptyDir?.kind).toBe('folder');
    if (emptyDir?.kind === 'folder') {
      expect(emptyDir.children).toEqual([
        {
          kind: 'folder',
          path: 'typst/empty-dir/nested',
          name: 'nested',
          children: [],
        },
      ]);
    }

    const figures = tree.find((node) => node.path === 'typst/figures');
    expect(figures?.kind).toBe('folder');
    if (figures?.kind === 'folder') {
      expect(figures.children[0]).toMatchObject({
        kind: 'asset',
        name: 'plot.png',
        isImage: true,
      });
    }

    const styles = tree.find((node) => node.path === 'typst/styles');
    expect(styles?.kind).toBe('folder');
    if (styles?.kind === 'folder') {
      expect(styles.children[0]).toMatchObject({
        kind: 'asset',
        name: 'apa.csl',
        isImage: false,
      });
    }
  });

  test('validates drag-and-drop move targets and rejects self, descendant, and no-op drops', () => {
    expect(canDropTypstEntry('typst/main.typ', 'typst/chapters')).toBe(true);
    expect(canDropTypstEntry('typst/chapters/intro.typ', 'typst')).toBe(true);
    expect(canDropTypstEntry('typst/chapters', 'typst/appendix')).toBe(true);
    // Reject dropping into own current parent (no-op)
    expect(canDropTypstEntry('typst/main.typ', 'typst')).toBe(false);
    expect(
      canDropTypstEntry('typst/chapters/intro.typ', 'typst/chapters'),
    ).toBe(false);
    // Reject self and descendant cycles
    expect(canDropTypstEntry('typst/chapters', 'typst/chapters')).toBe(false);
    expect(canDropTypstEntry('typst/chapters', 'typst/chapters/sub/deep')).toBe(
      false,
    );
    // Sibling prefix must not false-positive as descendant
    expect(canDropTypstEntry('typst/chap', 'typst/chapters')).toBe(true);

    expect(typstMoveDestination('typst/chapters/intro.typ', 'typst')).toBe(
      'typst/intro.typ',
    );
    expect(
      typstMoveDestination('typst/figures/fig.png', 'typst/chapters'),
    ).toBe('typst/chapters/fig.png');
  });

  test('remaps exact and nested paths cleanly without touching sibling prefixes', () => {
    expect(
      remapTypstPath('typst/chapters/intro.typ', 'typst/chapters', 'typst/sec'),
    ).toBe('typst/sec/intro.typ');
    expect(remapTypstPath('typst/a.typ', 'typst/a.typ', 'typst/b.typ')).toBe(
      'typst/b.typ',
    );
    expect(
      remapTypstPath(
        'typst/chapters2/intro.typ',
        'typst/chapters',
        'typst/sec',
      ),
    ).toBeNull();
    expect(isTypstPathInside('typst/chapters/a.typ', 'typst/chapters')).toBe(
      true,
    );
    expect(isTypstPathInside('typst/chapters2/a.typ', 'typst/chapters')).toBe(
      false,
    );
  });

  test('disambiguates duplicate tab filenames across folders with minimal distinguishing prefixes', () => {
    const labels = disambiguateTabPaths([
      'typst/main.typ',
      'typst/chapters/intro.typ',
      'typst/appendix/intro.typ',
      'typst/part1/sec/notes.typ',
      'typst/part2/sec/notes.typ',
      'typst/fig.png',
      'typst/figures/fig.png',
    ]);

    expect(labels.get('typst/main.typ')).toEqual({ dir: '', name: 'main.typ' });
    expect(labels.get('typst/chapters/intro.typ')).toEqual({
      dir: 'chapters',
      name: 'intro.typ',
    });
    expect(labels.get('typst/appendix/intro.typ')).toEqual({
      dir: 'appendix',
      name: 'intro.typ',
    });
    expect(labels.get('typst/part1/sec/notes.typ')).toEqual({
      dir: 'part1/sec',
      name: 'notes.typ',
    });
    expect(labels.get('typst/part2/sec/notes.typ')).toEqual({
      dir: 'part2/sec',
      name: 'notes.typ',
    });
    expect(labels.get('typst/fig.png')).toEqual({ dir: '', name: 'fig.png' });
    expect(labels.get('typst/figures/fig.png')).toEqual({
      dir: 'figures',
      name: 'fig.png',
    });
  });

  test('detects image assets, MIME types, and normalizes child paths', () => {
    expect(isTypstImageAsset('typst/figures/plot.PNG')).toBe(true);
    expect(isTypstImageAsset('typst/figures/diagram.svg')).toBe(true);
    expect(isTypstImageAsset('typst/figures/chart.pdf')).toBe(false);
    expect(isTypstImageAsset('typst/styles/apa.csl')).toBe(false);
    expect(typstImageMimeType('typst/figures/diagram.svg')).toBe(
      'image/svg+xml',
    );
    expect(typstImageMimeType('typst/figures/photo.jpg')).toBe('image/jpeg');

    expect(normalizeTypstChildPath('typst/chapters', 'intro', 'typst')).toBe(
      'typst/chapters/intro.typ',
    );
    expect(
      normalizeTypstChildPath('typst/chapters', 'intro.typ', 'typst'),
    ).toBe('typst/chapters/intro.typ');
    expect(normalizeTypstChildPath('typst', 'figures/raw', 'folder')).toBe(
      'typst/figures/raw',
    );
    expect(normalizeTypstChildPath('typst/figures', 'fig.png', 'asset')).toBe(
      'typst/figures/fig.png',
    );
    expect(formatAssetSize(512)).toBe('512 B');
    expect(formatAssetSize(2048)).toBe('2.0 KB');
  });

  test('derives document roots from both includes and imports, handling self-edges and cycles', () => {
    const files = [
      {
        path: 'typst/essay.typ',
        name: 'essay',
        updatedAt: TS,
        words: 10,
        otherWords: 0,
        citations: [],
        labels: [],
        includes: [],
        imports: ['typst/components/essay-layout.typ'],
      },
      {
        path: 'typst/report.typ',
        name: 'report',
        updatedAt: TS,
        words: 10,
        otherWords: 0,
        citations: [],
        labels: [],
        includes: ['typst/report.typ'],
        imports: ['typst/components/report-layout.typ'],
      },
      {
        path: 'typst/components/essay-layout.typ',
        name: 'essay-layout',
        updatedAt: TS,
        words: 0,
        otherWords: 0,
        citations: [],
        labels: [],
        includes: [],
        imports: ['typst/components/essay-title.typ'],
      },
      {
        path: 'typst/components/essay-title.typ',
        name: 'essay-title',
        updatedAt: TS,
        words: 0,
        otherWords: 0,
        citations: [],
        labels: [],
        includes: [],
        imports: [],
      },
      {
        path: 'typst/components/report-layout.typ',
        name: 'report-layout',
        updatedAt: TS,
        words: 0,
        otherWords: 0,
        citations: [],
        labels: [],
        includes: [],
        imports: [],
      },
    ];
    expect([...resolveTypstDocumentRoots(files)].sort()).toEqual([
      'typst/essay.typ',
      'typst/report.typ',
    ]);
    // Standalone files (including main.typ) are all equal document roots.
    expect(
      [
        ...resolveTypstDocumentRoots([
          { path: 'typst/zeta.typ' },
          { path: 'typst/main.typ' },
          { path: 'typst/alpha.typ' },
        ]),
      ].sort(),
    ).toEqual(['typst/alpha.typ', 'typst/main.typ', 'typst/zeta.typ']);
    // Cycle fallback picks alphabetically with no main.typ bias.
    expect([
      ...resolveTypstDocumentRoots([
        { path: 'typst/main.typ', includes: ['typst/a.typ'], imports: [] },
        { path: 'typst/a.typ', includes: ['typst/main.typ'], imports: [] },
      ]),
    ]).toEqual(['typst/a.typ']);
    // Sidebar tree nodes are equal peers with no special main flag.
    const tree = buildTypstTree(files);
    const essay = tree.find((node) => node.path === 'typst/essay.typ');
    const report = tree.find((node) => node.path === 'typst/report.typ');
    expect(essay?.kind).toBe('typst');
    expect(report?.kind).toBe('typst');
    expect(essay && 'isMain' in essay).toBe(false);
    expect(report && 'isMain' in report).toBe(false);
  });

  test('sorts main.typ alongside peers in either direction', () => {
    const files = ['main', 'a', 'z'].map((name) => ({
      path: `typst/${name}.typ`,
      name,
      updatedAt: TS,
      includes: [],
      imports: [],
      labels: [],
      citations: [],
      words: 0,
      otherWords: 0,
    }));
    expect(buildTypstTree(files).map((file) => file.name)).toEqual([
      'a.typ',
      'main.typ',
      'z.typ',
    ]);
    expect(
      buildTypstTree(files, [], [], 'descending').map((file) => file.name),
    ).toEqual(['z.typ', 'main.typ', 'a.typ']);
  });

  test('keeps diagnostics for shared files scoped to the traced manuscript', () => {
    const roots = new Set(['a.typ', 'b.typ']);
    const error = {
      severity: 'error' as const,
      file: 'shared.typ',
      message: 'missing variable',
    };
    const traced = { ...error, relatedPaths: ['section.typ', 'b.typ'] };
    expect(diagnosticAppliesToRoot(traced, 'a.typ', roots)).toBe(false);
    expect(diagnosticAppliesToRoot(traced, 'b.typ', roots)).toBe(true);
    expect(diagnosticAppliesToRoot(error, 'a.typ', roots)).toBe(true);
    expect(
      diagnosticAppliesToRoot(
        { ...error, relatedPaths: ['section.typ'] },
        'a.typ',
        roots,
      ),
    ).toBe(true);
  });

  test('orders preferred Typst roots from active previews, open previews, active editors, then other editors', () => {
    const panes = [
      {
        id: 'pane-1',
        activeId: 'typst:typst/shared/macros.typ',
        tabs: [
          {
            id: 'typst:typst/alpha.typ',
            instanceId: '1',
            kind: 'typst' as const,
            filePath: 'typst/alpha.typ',
            dirty: false,
            preview: false,
          },
          {
            id: 'typst:typst/shared/macros.typ',
            instanceId: '2',
            kind: 'typst' as const,
            filePath: 'typst/shared/macros.typ',
            dirty: false,
            preview: false,
          },
        ],
      },
      {
        id: 'pane-2',
        activeId: 'typst-preview:typst/beta.typ',
        tabs: [
          {
            id: 'typst-preview:typst/alpha.typ',
            instanceId: '3',
            kind: 'typst-preview' as const,
            filePath: 'typst/alpha.typ',
            dirty: false,
            preview: false,
          },
          {
            id: 'typst-preview:typst/beta.typ',
            instanceId: '4',
            kind: 'typst-preview' as const,
            filePath: 'typst/beta.typ',
            dirty: false,
            preview: false,
          },
          {
            id: 'typst:typst/gamma.typ',
            instanceId: '5',
            kind: 'typst' as const,
            filePath: 'typst/gamma.typ',
            dirty: false,
            preview: false,
          },
        ],
      },
    ];

    expect(collectPreferredTypstRoots(panes, 'pane-1')).toEqual([
      'typst/beta.typ',
      'typst/alpha.typ',
      'typst/shared/macros.typ',
      'typst/gamma.typ',
    ]);
    const visiblePreviews = [
      { ...panes[1], id: 'pane-1', activeId: 'typst-preview:typst/alpha.typ' },
      panes[1],
    ];
    expect(
      collectPreferredTypstRoots(visiblePreviews, 'pane-2').slice(0, 2),
    ).toEqual(['typst/beta.typ', 'typst/alpha.typ']);
  });

  test('rewrites relative and root-anchored Typst paths when files or folders move', () => {
    const source = [
      '// #import "components/main-layout.typ": ignored',
      '#import "components/main-layout.typ": paper',
      '#import "@preview/codly:1.0.0": *',
      '#include "./chapters/intro.typ"',
      '#image("assets/fig.png", width: 80%)',
      '#bibliography("../references.bib", style: "apa")',
      '#bibliography("/references.bib", style: "apa")',
      '#bibliography(("../references.bib", "local.bib"), style: "styles/custom.csl")',
      '#bibliography(("local.bib",).map(p => "dir/" + p))',
      '#obj.read("key")',
      '#obj\n  .read("key")',
      '#obj .image("x")',
      '#obj/*c*/.read("key")',
      '#obj /* c1 */ . /* c2 */ read("key")',
      '#obj // comment\n  .read("key")',
      '#{ obj\n  .read("key") }',
      '#foo.std.image("x")',
      '#std.image("assets/fig.png")',
      '#std\n  .image("assets/fig.png")',
      '#read("data.csv")',
      'See @smith2024. #image("assets/fig.png")',
      '#let logo =\n  image("assets/fig.png")',
      '#import\n  "components/main-layout.typ": *',
      '#import "/typst/components/main-layout.typ": helper',
    ].join('\n');

    // Moving a referenced component updates imports in referencing files.
    const afterComponentMove = rewriteTypstMovedPaths(
      source,
      'typst/main.typ',
      'typst/main.typ',
      'typst/components/main-layout.typ',
      'typst/shared/layout.typ',
    );
    expect(afterComponentMove).toContain(
      '// #import "components/main-layout.typ": ignored',
    );
    expect(afterComponentMove).toContain('#import "shared/layout.typ": paper');
    expect(afterComponentMove).toContain('#import\n  "shared/layout.typ": *');
    expect(afterComponentMove).toContain(
      '#import "/typst/shared/layout.typ": helper',
    );
    expect(afterComponentMove).toContain('#import "@preview/codly:1.0.0": *');
    expect(afterComponentMove).toContain(
      '#bibliography("../references.bib", style: "apa")',
    );
    expect(afterComponentMove).toContain(
      '#bibliography("/references.bib", style: "apa")',
    );

    // Moving the document into a nested folder updates all relative paths,
    // leaving packages, built-in citation styles, method calls, and root-anchored paths intact.
    const afterDocMove = rewriteTypstMovedPaths(
      source,
      'typst/main.typ',
      'typst/drafts/main.typ',
      'typst/main.typ',
      'typst/drafts/main.typ',
    );
    expect(afterDocMove).toContain(
      '#import "../components/main-layout.typ": paper',
    );
    expect(afterDocMove).toContain(
      '#import\n  "../components/main-layout.typ": *',
    );
    expect(afterDocMove).toContain('#include "../chapters/intro.typ"');
    expect(afterDocMove).toContain('#image("../assets/fig.png", width: 80%)');
    expect(afterDocMove).toContain(
      '#bibliography("../../references.bib", style: "apa")',
    );
    expect(afterDocMove).toContain(
      '#bibliography("/references.bib", style: "apa")',
    );
    expect(afterDocMove).toContain(
      '#bibliography(("../../references.bib", "../local.bib"), style: "../styles/custom.csl")',
    );
    expect(afterDocMove).toContain(
      '#bibliography(("local.bib",).map(p => "dir/" + p))',
    );
    expect(afterDocMove).toContain('#obj.read("key")');
    expect(afterDocMove).toContain('#obj\n  .read("key")');
    expect(afterDocMove).toContain('#obj .image("x")');
    expect(afterDocMove).toContain('#obj/*c*/.read("key")');
    expect(afterDocMove).toContain('#obj /* c1 */ . /* c2 */ read("key")');
    expect(afterDocMove).toContain('#obj // comment\n  .read("key")');
    expect(afterDocMove).toContain('#{ obj\n  .read("key") }');
    expect(afterDocMove).toContain('#foo.std.image("x")');
    expect(afterDocMove).toContain('#std.image("../assets/fig.png")');
    expect(afterDocMove).toContain('#std\n  .image("../assets/fig.png")');
    expect(afterDocMove).toContain('#read("../data.csv")');
    expect(afterDocMove).toContain(
      'See @smith2024. #image("../assets/fig.png")',
    );
    expect(afterDocMove).toContain('#let logo =\n  image("../assets/fig.png")');
    expect(afterDocMove).toContain(
      '#import "/typst/components/main-layout.typ": helper',
    );
  });

  test('clears stale previewStatus entries on move instead of remapping dead proxy URLs', () => {
    const statuses = {
      'typst/main.typ': {
        workspaceId: 'p1',
        path: 'typst/main.typ',
        status: 'ready' as const,
        url: 'http://127.0.0.1:4100/old-main',
      },
      'typst/other.typ': {
        workspaceId: 'p1',
        path: 'typst/other.typ',
        status: 'ready' as const,
        url: 'http://127.0.0.1:4100/other',
      },
      'typst/chapters/ch1.typ': {
        workspaceId: 'p1',
        path: 'typst/chapters/ch1.typ',
        status: 'ready' as const,
        url: 'http://127.0.0.1:4100/old-ch1',
      },
      'typst/chapters2/ch2.typ': {
        workspaceId: 'p1',
        path: 'typst/chapters2/ch2.typ',
        status: 'compiling' as const,
      },
    };

    // Renaming a file drops its dying preview URL rather than copying it onto newPath.
    const afterFileMove = clearMovedTypstPreviewStatus(
      statuses,
      'typst/main.typ',
      'typst/renamed.typ',
    );
    expect(afterFileMove['typst/main.typ']).toBeUndefined();
    expect(afterFileMove['typst/renamed.typ']).toBeUndefined();
    expect(afterFileMove['typst/other.typ']).toEqual(
      statuses['typst/other.typ'],
    );

    // Moving a folder drops nested preview statuses without touching sibling prefixes.
    const afterFolderMove = clearMovedTypstPreviewStatus(
      statuses,
      'typst/chapters',
      'typst/sections',
    );
    expect(afterFolderMove['typst/chapters/ch1.typ']).toBeUndefined();
    expect(afterFolderMove['typst/sections/ch1.typ']).toBeUndefined();
    expect(afterFolderMove['typst/chapters2/ch2.typ']).toEqual(
      statuses['typst/chapters2/ch2.typ'],
    );
    expect(afterFolderMove['typst/main.typ']).toEqual(
      statuses['typst/main.typ'],
    );

    // Moving onto a destination that had a stale status clears it too.
    const clearedDest = clearMovedTypstPreviewStatus(
      statuses,
      'typst/fresh.typ',
      'typst/main.typ',
    );
    expect(clearedDest['typst/main.typ']).toBeUndefined();

    // Unrelated moves return the original reference unchanged.
    expect(
      clearMovedTypstPreviewStatus(statuses, 'typst/unused.typ', 'typst/z.typ'),
    ).toBe(statuses);
  });
});

describe('typst workspace filesystem moves and image imports', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  test('rewrites local Typst imports on move and stores pasted images cleanly under assets/', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ziegel-typst-ws-'));
    dirs.push(root);
    const manager = new WorkspaceManager({
      registryDir: join(root, 'registry'),
    });
    await manager.createWorkspace(join(root, 'workspace'), 'Workspace');
    try {
      await manager.createTypstFile(
        'typst/main.typ',
        '#import "components/main-layout.typ": paper\n#show: paper\n',
        [
          {
            path: 'typst/components/main-layout.typ',
            content:
              '#import "main-title.typ": title-block\n#let paper(body) = [\n  #title-block()\n  #body\n  #bibliography("../../references.bib")\n]\n',
          },
          {
            path: 'typst/components/main-title.typ',
            content: '#let title-block() = [Title]\n',
          },
        ],
      );

      // Move main.typ into a subfolder -> imports update cleanly.
      await manager.createTypstFolder('typst/drafts');
      await manager.moveTypstEntry('typst/main.typ', 'typst/drafts/main.typ');
      expect(await manager.readTypstFile('typst/drafts/main.typ')).toContain(
        '#import "../components/main-layout.typ": paper',
      );

      // Rename the components folder -> main.typ updates, internal title import stays relative.
      await manager.moveTypstEntry('typst/components', 'typst/layout');
      expect(await manager.readTypstFile('typst/drafts/main.typ')).toContain(
        '#import "../layout/main-layout.typ": paper',
      );
      expect(
        await manager.readTypstFile('typst/layout/main-layout.typ'),
      ).toContain('#import "main-title.typ": title-block');

      // Clipboard images save cleanly under assets/ with sequential names.
      const png = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ]);
      const first = await manager.importTypstImage(
        'typst/drafts/main.typ',
        png,
      );
      const second = await manager.importTypstImage(
        'typst/drafts/main.typ',
        png,
      );
      expect(first).toBe('typst/drafts/assets/image-1.png');
      expect(second).toBe('typst/drafts/assets/image-2.png');

      // Moving a .typ file to a non-.typ extension skips rewriting it as Typst.
      await manager.createTypstFile(
        'typst/drafts/scratch.typ',
        '#import "../layout/main-layout.typ": paper\n',
      );
      await manager.moveTypstEntry(
        'typst/drafts/scratch.typ',
        'typst/scratch.txt',
      );
      expect(
        new TextDecoder().decode(
          await manager.readTypstAsset('typst/scratch.txt'),
        ),
      ).toContain('#import "../layout/main-layout.typ": paper');
    } finally {
      await manager.closeWorkspace();
    }
  });

  test('invalidates moved source, destination, and rewritten paths in VFS and commits rewrites transactionally', async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'ziegel-typst-vfs-')),
    );
    dirs.push(root);
    const invalidated: string[][] = [];
    const manager = new WorkspaceManager({
      registryDir: join(root, 'registry'),
      onTypstFilesCreated: (_workspaceId, _root, paths) => {
        invalidated.push(paths);
      },
    });
    const { path: workspaceRoot } = await manager.createWorkspace(
      join(root, 'workspace'),
      'Workspace',
    );
    try {
      await manager.createTypstFile('typst/standalone.typ', '= Standalone\n');
      await manager.createTypstFile(
        'typst/main.typ',
        '#import "components/layout.typ": paper\n#show: paper\n',
        [
          {
            path: 'typst/components/layout.typ',
            content: '#let paper(body) = [#body]\n',
          },
          {
            path: 'typst/chapters/ch1.typ',
            content: '#import "../components/layout.typ": paper\n',
          },
        ],
      );
      invalidated.length = 0;

      // Moving a file with no importers still invalidates both source and destination.
      await manager.moveTypstEntry('typst/standalone.typ', 'typst/renamed.typ');
      expect(invalidated).toHaveLength(1);
      expect(invalidated[0]).toEqual(
        expect.arrayContaining([
          join(workspaceRoot, 'typst/standalone.typ'),
          join(workspaceRoot, 'typst/renamed.typ'),
        ]),
      );
      invalidated.length = 0;

      // Moving a folder invalidates folder, nested files (old + new), and all rewritten importers.
      await manager.moveTypstEntry('typst/components', 'typst/theme');
      expect(invalidated).toHaveLength(1);
      expect(invalidated[0]).toEqual(
        expect.arrayContaining([
          join(workspaceRoot, 'typst/components'),
          join(workspaceRoot, 'typst/theme'),
          join(workspaceRoot, 'typst/components/layout.typ'),
          join(workspaceRoot, 'typst/theme/layout.typ'),
          join(workspaceRoot, 'typst/main.typ'),
          join(workspaceRoot, 'typst/chapters/ch1.typ'),
        ]),
      );
      // Both importers were updated cleanly via commitFiles with no leftover transaction journal.
      expect(await manager.readTypstFile('typst/main.typ')).toContain(
        '#import "theme/layout.typ": paper',
      );
      expect(await manager.readTypstFile('typst/chapters/ch1.typ')).toContain(
        '#import "../theme/layout.typ": paper',
      );
      expect(await readdir(join(workspaceRoot, '.ziegel'))).not.toContain(
        '.ziegel-file-transaction',
      );
    } finally {
      await manager.closeWorkspace();
    }
  });
});
