import { describe, expect, test } from 'bun:test';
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
  typstImageMimeType,
  typstMoveDestination,
} from '../src/renderer/src/lib/typst-tree';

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
});
