import type {
  TypstAssetSummary,
  TypstFileSummary,
  TypstFolderSummary,
} from '@ziegel/shared';
import { compareSidebarEntries, type SidebarSort } from './sidebar-sort';

const IMAGE_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

export interface TypstFolderNode {
  kind: 'folder';
  path: string;
  name: string;
  children: TypstTreeNode[];
}

export interface TypstFileNode {
  kind: 'typst';
  path: string;
  name: string;
  summary: TypstFileSummary;
  isMain: boolean;
}

export interface TypstAssetNode {
  kind: 'asset';
  path: string;
  name: string;
  extension: string;
  isImage: boolean;
  summary: TypstAssetSummary;
}

export type TypstTreeNode = TypstFolderNode | TypstFileNode | TypstAssetNode;

export function typstExtension(path: string): string {
  const base = path.split('/').at(-1) ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

export function isTypstImageAsset(path: string): boolean {
  return Object.hasOwn(IMAGE_MIME_TYPES, typstExtension(path));
}

export function typstImageMimeType(path: string): string {
  return IMAGE_MIME_TYPES[typstExtension(path)] ?? 'application/octet-stream';
}

export function typstParentFolder(path: string): string {
  const index = path.lastIndexOf('/');
  return index > 0 ? path.slice(0, index) : 'typst';
}

export function typstBasename(path: string): string {
  return path.split('/').at(-1) ?? path;
}

export function isTypstPathInside(path: string, target: string): boolean {
  return path === target || path.startsWith(`${target}/`);
}

export function remapTypstPath(
  path: string,
  from: string,
  to: string,
): string | null {
  if (path === from) return to;
  if (path.startsWith(`${from}/`)) return `${to}${path.slice(from.length)}`;
  return null;
}

export function canDropTypstEntry(
  sourcePath: string,
  targetFolder: string,
): boolean {
  if (!sourcePath || !targetFolder) return false;
  if (sourcePath === targetFolder) return false;
  if (targetFolder.startsWith(`${sourcePath}/`)) return false;
  if (typstParentFolder(sourcePath) === targetFolder) return false;
  return true;
}

export function typstMoveDestination(
  sourcePath: string,
  targetFolder: string,
): string {
  return `${targetFolder}/${typstBasename(sourcePath)}`;
}

export function normalizeTypstChildPath(
  parentFolder: string,
  rawName: string,
  mode: 'typst' | 'folder' | 'asset',
): string {
  const trimmed = rawName
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  const withoutPrefix =
    parentFolder === 'typst' ? trimmed.replace(/^typst\//i, '') : trimmed;
  if (mode === 'typst') {
    const clean = withoutPrefix.replace(/\.typ$/i, '');
    return `${parentFolder}/${clean}.typ`;
  }
  return `${parentFolder}/${withoutPrefix}`;
}

function compareNodes(
  left: TypstTreeNode,
  right: TypstTreeNode,
  sort: SidebarSort,
) {
  const leftFolder = left.kind === 'folder';
  const rightFolder = right.kind === 'folder';
  if (leftFolder !== rightFolder) return leftFolder ? -1 : 1;
  return (
    compareSidebarEntries(
      sort,
      left.name,
      right.name,
      leftFolder ? undefined : left.summary.updatedAt,
      rightFolder ? undefined : right.summary.updatedAt,
    ) || left.path.localeCompare(right.path)
  );
}

export function resolveTypstDocumentRoots(
  files: readonly (Pick<TypstFileSummary, 'path'> &
    Partial<Pick<TypstFileSummary, 'includes' | 'imports'>>)[],
): Set<string> {
  const known = new Set(files.map((file) => file.path));
  const referenced = new Set<string>();
  let hasEdges = false;
  for (const file of files) {
    for (const target of [...(file.includes ?? []), ...(file.imports ?? [])]) {
      if (target !== file.path && known.has(target)) {
        referenced.add(target);
        hasEdges = true;
      }
    }
  }
  if (!hasEdges) {
    return known.has('typst/main.typ')
      ? new Set(['typst/main.typ'])
      : new Set();
  }
  const roots = new Set<string>();
  for (const path of known) {
    if (!referenced.has(path)) roots.add(path);
  }
  if (roots.size === 0 && known.size > 0) {
    const fallback = known.has('typst/main.typ')
      ? 'typst/main.typ'
      : [...known].sort()[0];
    if (fallback) roots.add(fallback);
  }
  return roots;
}

export function buildTypstTree(
  files: readonly TypstFileSummary[],
  assets: readonly TypstAssetSummary[] = [],
  folders: readonly TypstFolderSummary[] = [],
  sort: SidebarSort = 'ascending',
  documentRoots?: ReadonlySet<string>,
): TypstTreeNode[] {
  const roots = documentRoots ?? resolveTypstDocumentRoots(files);
  const rootChildren: TypstTreeNode[] = [];
  const folderMap = new Map<string, TypstFolderNode>();

  function ensureFolder(folderPath: string): TypstFolderNode {
    const existing = folderMap.get(folderPath);
    if (existing) return existing;
    const parent = typstParentFolder(folderPath);
    const node: TypstFolderNode = {
      kind: 'folder',
      path: folderPath,
      name: typstBasename(folderPath),
      children: [],
    };
    folderMap.set(folderPath, node);
    if (parent === 'typst') {
      rootChildren.push(node);
    } else {
      ensureFolder(parent).children.push(node);
    }
    return node;
  }

  function containerFor(entryPath: string): TypstTreeNode[] {
    const parent = typstParentFolder(entryPath);
    if (parent === 'typst') return rootChildren;
    return ensureFolder(parent).children;
  }

  for (const folder of folders) {
    if (!folder.path.startsWith('typst/')) continue;
    ensureFolder(folder.path);
  }

  for (const file of files) {
    if (!file.path.startsWith('typst/')) continue;
    containerFor(file.path).push({
      kind: 'typst',
      path: file.path,
      name: typstBasename(file.path),
      summary: file,
      isMain: roots.has(file.path),
    });
  }

  for (const asset of assets) {
    if (!asset.path.startsWith('typst/')) continue;
    containerFor(asset.path).push({
      kind: 'asset',
      path: asset.path,
      name: asset.name || typstBasename(asset.path),
      extension: asset.extension || typstExtension(asset.path),
      isImage: isTypstImageAsset(asset.path),
      summary: asset,
    });
  }

  function sortTree(nodes: TypstTreeNode[]) {
    nodes.sort((a, b) => compareNodes(a, b, sort));
    for (const node of nodes) {
      if (node.kind === 'folder') sortTree(node.children);
    }
  }

  sortTree(rootChildren);
  return rootChildren;
}

export function filterTypstTree(
  nodes: TypstTreeNode[],
  query: string,
): TypstTreeNode[] {
  const term = query.trim().toLowerCase();
  if (!term) return nodes;

  function filter(entries: TypstTreeNode[]): TypstTreeNode[] {
    const matches: TypstTreeNode[] = [];
    for (const entry of entries) {
      if (entry.name.toLowerCase().includes(term)) {
        matches.push(entry);
      } else if (entry.kind === 'folder') {
        const children = filter(entry.children);
        if (children.length) matches.push({ ...entry, children });
      }
    }
    return matches;
  }

  return filter(nodes);
}

export interface DisambiguatedTabLabel {
  /** Empty string when basename alone is unique across open tabs. */
  dir: string;
  name: string;
}

/**
 * Computes the shortest distinguishing directory prefix under `typst/` for
 * open Typst/asset tabs that share the same basename (e.g. `chapters/intro.typ`
 * vs `appendix/intro.typ`), while leaving unique basenames unprefixed.
 */
export function disambiguateTabPaths(
  paths: readonly string[],
): Map<string, DisambiguatedTabLabel> {
  const unique = [...new Set(paths)];
  const byName = new Map<string, string[]>();
  for (const path of unique) {
    const name = typstBasename(path);
    const group = byName.get(name) ?? [];
    group.push(path);
    byName.set(name, group);
  }

  const labels = new Map<string, DisambiguatedTabLabel>();
  for (const [name, group] of byName) {
    if (group.length === 1) {
      labels.set(group[0], { dir: '', name });
      continue;
    }
    const dirPartsByPath = new Map<string, string[]>();
    for (const path of group) {
      const relative = path.startsWith('typst/')
        ? path.slice('typst/'.length)
        : path;
      const parts = relative.split('/');
      parts.pop();
      dirPartsByPath.set(path, parts);
    }

    for (const path of group) {
      const parts = dirPartsByPath.get(path) ?? [];
      if (parts.length === 0) {
        labels.set(path, { dir: '', name });
        continue;
      }
      let chosen = parts.join('/');
      for (let depth = 1; depth <= parts.length; depth++) {
        const candidate = parts.slice(-depth).join('/');
        const collides = group.some((other) => {
          if (other === path) return false;
          const otherParts = dirPartsByPath.get(other) ?? [];
          return otherParts.slice(-depth).join('/') === candidate;
        });
        if (!collides) {
          chosen = candidate;
          break;
        }
      }
      labels.set(path, { dir: chosen, name });
    }
  }
  return labels;
}

export function formatAssetSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
