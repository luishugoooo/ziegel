import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, rmdir } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import {
  type CanvasFile,
  parseCanvasFile,
  serializeCanvasFile,
} from '@ziegel/canvas';
import {
  annotationReferences,
  findNoteLinks,
  inLiteralMarkdown,
  noteIdentityHeader,
  noteMarkdown,
} from '@ziegel/editor/markdown/syntax';
import {
  analyzeTypstFile,
  applyEdits,
  collectTypstSyntaxTokens,
  findTypstSupplementClose,
  isTypstMemberAccessGap,
  parseTypstCallArguments,
  quoteTypstString,
  type TextEdit,
  type TypstToken,
  unquoteTypstString,
} from '@ziegel/editor/typst/syntax';
import {
  buildSourceLink,
  type Collection,
  formatHighlightEmbed,
  generateBibtex,
  parseZiegelUrl,
  type SourceHighlight,
  type SourceItem,
  scanHighlightEmbeds,
} from '@ziegel/shared';
import type {
  CopyCollectionPlacement,
  CopyToWorkspaceInput,
  CopyToWorkspaceResult,
  TypstImportItem,
} from '../../shared/ipc';
import type { WorkspaceMutationPayload } from '../workspace-events';
import {
  assertNoSymlinksInTree,
  computeFileSha256,
  type FileChange,
  fileInfo,
  sibling,
  workspacePath,
} from '../workspace-files';
import { copyFileWithReflink } from './attachment-store';
import { listFiles } from './note-service';
import { SourceCopySession } from './source-copy';
import {
  availableCaseInsensitiveCopyPath,
  findById,
  now,
  type OpenWorkspace,
  readIfPresent,
  requiredName,
  sortedUniqueIds,
  type WorkspaceCommands,
  WorkspaceDraft,
} from './workspace-store';

export interface CopyToWorkspaceOptions {
  resolve(id: string): Promise<OpenWorkspace>;
  createManagedUnactivated(name: string): Promise<OpenWorkspace>;
  registerManagedWorkspace(workspace: OpenWorkspace): Promise<void>;
  assertDestinationWritable?(
    workspace: OpenWorkspace,
  ): Promise<string[] | undefined>;
  cachedCopyBlob?(
    workspacePath: string,
    path: string,
  ): Promise<string | undefined>;
  pdfAttached(workspaceId: string, sourceId: string): void;
}

const TYPST_PATH_CALLS = new Set([
  'image',
  '#image',
  'bibliography',
  '#bibliography',
  'read',
  '#read',
  'csv',
  '#csv',
  'json',
  '#json',
  'yaml',
  '#yaml',
  'toml',
  '#toml',
  'xml',
  '#xml',
  'cbor',
  '#cbor',
]);

const EXACT_TYPST_REFERENCE_KEY =
  /^[\p{L}\p{N}_](?:[\p{L}\p{N}_:.+/-]*[\p{L}\p{N}_])?$/u;

function posixDirname(path: string): string {
  const index = path.lastIndexOf('/');
  return index <= 0 ? '' : path.slice(0, index);
}

function posixRelative(fromDir: string, toPath: string): string {
  const fromParts = fromDir ? fromDir.split('/').filter(Boolean) : [];
  const toParts = toPath.split('/').filter(Boolean);
  let common = 0;
  while (
    common < fromParts.length &&
    common < toParts.length &&
    fromParts[common] === toParts[common]
  ) {
    common++;
  }
  const up = Array.from({ length: fromParts.length - common }, () => '..');
  return [...up, ...toParts.slice(common)].join('/') || '.';
}

function relativeDocumentPath(fromFile: string, toFile: string): string {
  return posixRelative(posixDirname(fromFile), toFile);
}

function resolveNoteImagePath(
  notePath: string,
  href: string,
): string | undefined {
  if (/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(href)) return undefined;
  try {
    const decoded = decodeURIComponent(href);
    const parts = decoded.startsWith('notes/assets/')
      ? []
      : notePath.split('/').slice(0, -1);
    for (const part of decoded.split('/')) {
      if (part === '..') {
        if (!parts.length) return undefined;
        parts.pop();
      } else if (part && part !== '.') {
        parts.push(part);
      }
    }
    const path = parts.join('/');
    if (/^notes\/assets\/[^/\\]+\.png$/i.test(path)) return path;
  } catch {
    // Malformed percent escapes are not local asset paths.
  }
  return undefined;
}

interface NoteImageMatch {
  from: number;
  to: number;
  hasAngleBrackets: boolean;
  assetPath: string;
}

function scanNoteImageMatches(
  notePath: string,
  body: string,
): NoteImageMatch[] {
  if (!body.includes('![')) return [];
  const matches: NoteImageMatch[] = [];
  const tree = noteMarkdown.language.parser.parse(body);
  tree.iterate({
    enter(node) {
      if (node.name !== 'Image') return;
      const urlNode = node.node.getChild('URL');
      if (!urlNode) return false;
      const raw = body.slice(urlNode.from, urlNode.to);
      const hasAngleBrackets = raw.startsWith('<') && raw.endsWith('>');
      const target = hasAngleBrackets ? raw.slice(1, -1) : raw;
      const assetPath = resolveNoteImagePath(notePath, target);
      if (assetPath) {
        matches.push({
          from: urlNode.from,
          to: urlNode.to,
          hasAngleBrackets,
          assetPath,
        });
      }
      return false;
    },
  });
  return matches;
}

function collectCollectionSubtree(
  all: readonly Collection[],
  rootIds: readonly string[],
  label: string,
): { ordered: Collection[]; subtreeIds: Set<string> } {
  const byId = new Map(all.map((collection) => [collection.id, collection]));
  const childrenByParent = new Map<string, Collection[]>();
  for (const collection of all) {
    if (!collection.parentId || collection.parentId === collection.id) continue;
    let list = childrenByParent.get(collection.parentId);
    if (!list) {
      list = [];
      childrenByParent.set(collection.parentId, list);
    }
    list.push(collection);
  }
  const ordered: Collection[] = [];
  const subtreeIds = new Set<string>();
  const visit = (collection: Collection) => {
    if (subtreeIds.has(collection.id)) return;
    subtreeIds.add(collection.id);
    ordered.push(collection);
    for (const child of childrenByParent.get(collection.id) ?? []) {
      visit(child);
    }
  };
  const selected = new Set(rootIds);
  for (const id of selected) {
    const found = byId.get(id);
    if (!found) throw new Error(`${label} not found.`);
    // Visit selected ancestors first even when their children were selected first.
    let root = found;
    const seen = new Set<string>();
    for (let parent = found.parentId; parent && !seen.has(parent); ) {
      seen.add(parent);
      const ancestor = byId.get(parent);
      if (!ancestor) break;
      if (selected.has(parent)) root = ancestor;
      parent = ancestor.parentId;
    }
    visit(root);
  }
  return { ordered, subtreeIds };
}

function recreateCollectionHierarchy(
  targetList: Collection[],
  ordered: readonly Collection[],
  subtreeIds: ReadonlySet<string>,
  kind: 'source' | 'note',
  mutations: WorkspaceMutationPayload[],
): { idMap: Map<string, string>; createdCount: number } {
  const idMap = new Map<string, string>();
  const claimed = new Set<string>();
  let createdCount = 0;
  for (const collection of ordered) {
    const destParentId =
      collection.parentId && subtreeIds.has(collection.parentId)
        ? (idMap.get(collection.parentId) ?? null)
        : null;
    const existing = targetList.find(
      (entry) =>
        (entry.parentId ?? null) === destParentId &&
        entry.name === collection.name &&
        !claimed.has(entry.id),
    );
    if (existing) {
      claimed.add(existing.id);
      idMap.set(collection.id, existing.id);
      continue;
    }
    const created: Collection = {
      id: randomUUID(),
      name: collection.name,
      parentId: destParentId,
      createdAt: now(),
    };
    targetList.push(created);
    claimed.add(created.id);
    idMap.set(collection.id, created.id);
    createdCount++;
    mutations.push({
      type: 'collection:upserted',
      kind,
      collection: structuredClone(created),
    });
  }
  return { idMap, createdCount };
}

function resolveTypstTargetPath(
  baseFile: string,
  rawTarget: string,
): string | null {
  const normalized = rawTarget.replace(/\\/g, '/');
  const rootAnchored = normalized.startsWith('/');
  const parts = rootAnchored
    ? []
    : posixDirname(baseFile).split('/').filter(Boolean);
  for (const segment of normalized.replace(/^\/+/, '').split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.length ? parts.join('/') : null;
}

function extractTypstStringTargets(
  argTokens: readonly TypstToken[],
  allowTuple: boolean,
): TypstToken[] {
  if (argTokens.length === 1 && argTokens[0].name === 'string') {
    return [argTokens[0]];
  }
  if (
    !allowTuple ||
    argTokens.length < 3 ||
    argTokens[0].text !== '(' ||
    argTokens.at(-1)?.text !== ')'
  ) {
    return [];
  }
  const strings: TypstToken[] = [];
  let expectString = true;
  for (let i = 1; i < argTokens.length - 1; i++) {
    const tok = argTokens[i];
    if (expectString) {
      if (tok.name !== 'string') return [];
      strings.push(tok);
      expectString = false;
    } else if (tok.name === 'punctuation' && tok.text === ',') {
      expectString = true;
    } else {
      return [];
    }
  }
  return strings;
}

function walkTypstPathTokens(
  content: string,
  visitor: (
    tok: TypstToken,
    info: { kind: 'import-include' | 'call'; requireFileLike: boolean },
  ) => void,
) {
  const tokens = collectTypstSyntaxTokens(content);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (
      tok.name === 'keyword' &&
      (tok.text === '#import' ||
        tok.text === 'import' ||
        tok.text === '#include' ||
        tok.text === 'include')
    ) {
      const next = tokens[i + 1];
      if (next?.name === 'string') {
        visitor(next, { kind: 'import-include', requireFileLike: false });
      }
      continue;
    }
    if (
      tok.name === 'variableName.function' &&
      TYPST_PATH_CALLS.has(tok.text) &&
      tokens[i + 1]?.text === '('
    ) {
      const prev = tokens[i - 1];
      const isMethodCall =
        !tok.text.startsWith('#') &&
        prev !== undefined &&
        isTypstMemberAccessGap(content, prev.to, tok.from);
      if (isMethodCall) {
        const isStdBuiltin =
          prev.text === '#std' ||
          (prev.text === 'std' &&
            !(
              i >= 2 &&
              isTypstMemberAccessGap(content, tokens[i - 2].to, prev.from)
            ));
        if (!isStdBuiltin) continue;
      }
      const isBib = tok.text === 'bibliography' || tok.text === '#bibliography';
      const args = parseTypstCallArguments(tokens, i + 1);
      const firstPositional = args.find((arg) => !arg.name);
      if (firstPositional) {
        const argTokens = tokens.slice(
          firstPositional.valueStartIdx,
          firstPositional.endIdx + 1,
        );
        for (const str of extractTypstStringTargets(argTokens, isBib)) {
          visitor(str, { kind: 'call', requireFileLike: false });
        }
      }
      if (isBib) {
        let styleArg: (typeof args)[number] | undefined;
        for (const arg of args) {
          if (arg.name === 'style') styleArg = arg;
        }
        if (
          styleArg &&
          styleArg.valueStartIdx === styleArg.endIdx &&
          tokens[styleArg.valueStartIdx].name === 'string'
        ) {
          visitor(tokens[styleArg.valueStartIdx], {
            kind: 'call',
            requireFileLike: true,
          });
        }
      }
    }
  }
}

function extractTypstLocalReferences(
  filePath: string,
  content: string,
): { typstFiles: string[]; assets: string[] } {
  const typstFiles = new Set<string>();
  const assets = new Set<string>();
  walkTypstPathTokens(content, (tok, info) => {
    const raw = unquoteTypstString(tok.text)?.trim();
    if (!raw || raw.startsWith('@') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
      return;
    }
    if (info.requireFileLike && !raw.includes('/') && !/\.csl$/i.test(raw)) {
      return;
    }
    const resolved = resolveTypstTargetPath(filePath, raw);
    if (!resolved?.startsWith('typst/')) return;
    if (posix.extname(resolved).toLowerCase() === '.typ') {
      typstFiles.add(resolved);
    } else {
      assets.add(resolved);
    }
  });
  return { typstFiles: [...typstFiles], assets: [...assets] };
}

function rewriteTypstCopiedPaths(
  content: string,
  oldFilePath: string,
  newFilePath: string,
  pathMap: ReadonlyMap<string, string>,
): string {
  const oldDir = posixDirname(oldFilePath);
  const newDir = posixDirname(newFilePath);
  const dirChanged = oldDir !== newDir;
  const edits: TextEdit[] = [];

  walkTypstPathTokens(content, (tok, info) => {
    const raw = unquoteTypstString(tok.text);
    if (!raw || raw.startsWith('@') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
      return;
    }
    if (info.requireFileLike && !raw.includes('/') && !/\.csl$/i.test(raw)) {
      return;
    }
    const oldTarget = resolveTypstTargetPath(oldFilePath, raw);
    if (!oldTarget) return;
    const newTarget = pathMap.get(oldTarget) ?? oldTarget;
    const targetMoved = newTarget !== oldTarget;
    if (!targetMoved && !dirChanged) return;

    let nextRaw: string;
    if (raw.startsWith('/')) {
      if (!targetMoved) return;
      nextRaw = `/${newTarget}`;
    } else {
      let rel = posixRelative(newDir, newTarget);
      if (raw.startsWith('./') && !rel.startsWith('.')) rel = `./${rel}`;
      nextRaw = rel;
    }
    if (nextRaw === raw) return;
    edits.push({
      from: tok.from,
      to: tok.to,
      insert: quoteTypstString(nextRaw),
    });
  });

  return edits.length ? applyEdits(content, edits) : content;
}

function rewriteTypstCitationMap(
  typst: string,
  keyMap: ReadonlyMap<string, string>,
  localLabels: ReadonlySet<string>,
): string {
  const changed = new Map<string, string>();
  for (const [fromKey, toKey] of keyMap) {
    if (fromKey && toKey && fromKey !== toKey && typst.includes(fromKey)) {
      changed.set(fromKey, toKey);
    }
  }
  if (!changed.size) return typst;

  const tokens = collectTypstSyntaxTokens(typst);
  const edits: TextEdit[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.name === 'labelName' && tok.text.startsWith('@')) {
      const fromKey = tok.text.slice(1);
      const toKey = changed.get(fromKey);
      if (!toKey || localLabels.has(fromKey)) continue;
      const refReplacement = EXACT_TYPST_REFERENCE_KEY.test(toKey)
        ? `@${toKey}`
        : `#ref(<${toKey}>)`;
      const close =
        refReplacement.startsWith('#ref') && tokens[i + 1]?.from === tok.to
          ? findTypstSupplementClose(tokens, i + 1)
          : -1;
      if (close !== -1) {
        const end = tokens[close].to;
        edits.push({
          from: tok.from,
          to: tok.to,
          insert: `#ref(<${toKey}>, supplement: `,
        });
        edits.push({ from: end, to: end, insert: ')' });
      } else {
        edits.push({ from: tok.from, to: tok.to, insert: refReplacement });
      }
      continue;
    }

    if (tok.name !== 'variableName.function') continue;
    const isCite = tok.text === 'cite' || tok.text === '#cite';
    const isRef = tok.text === 'ref' || tok.text === '#ref';
    const isQuote = tok.text === 'quote' || tok.text === '#quote';
    if (!isCite && !isRef && !isQuote) continue;
    if (tokens[i + 1]?.text !== '(') continue;

    const previous = tokens[i - 1];
    if (
      previous &&
      !tok.text.startsWith('#') &&
      isTypstMemberAccessGap(typst, previous.to, tok.from)
    )
      continue;
    const args = parseTypstCallArguments(tokens, i + 1);
    if (isQuote) {
      for (const arg of args) {
        if (arg.name !== 'attribution' || arg.valueStartIdx !== arg.endIdx) {
          continue;
        }
        const valueTok = tokens[arg.valueStartIdx];
        if (
          (valueTok.name === 'tagName_atom' || valueTok.name === 'tagName') &&
          valueTok.text.length > 2
        ) {
          const fromKey = valueTok.text.slice(1, -1);
          const toKey = changed.get(fromKey);
          if (toKey && !localLabels.has(fromKey)) {
            edits.push({
              from: valueTok.from,
              to: valueTok.to,
              insert: `<${toKey}>`,
            });
          }
        }
      }
      continue;
    }

    const firstPositional = args.find(
      (entry) => !entry.name || entry.name === 'key' || entry.name === 'target',
    );
    const argTokens = firstPositional
      ? tokens.slice(firstPositional.valueStartIdx, firstPositional.endIdx + 1)
      : [];
    const [arg, open, key, close] = argTokens;
    if (
      argTokens.length === 1 &&
      (arg.name === 'tagName_atom' || arg.name === 'tagName') &&
      arg.text.length > 2
    ) {
      const fromKey = arg.text.slice(1, -1);
      const toKey = changed.get(fromKey);
      if (toKey && (isCite || !localLabels.has(fromKey))) {
        edits.push({ from: arg.from, to: arg.to, insert: `<${toKey}>` });
      }
      continue;
    }
    if (
      argTokens.length === 4 &&
      arg.name === 'variableName.function' &&
      arg.text === 'label' &&
      open.text === '(' &&
      key.name === 'string' &&
      close.text === ')'
    ) {
      const fromKey = unquoteTypstString(key.text);
      const toKey = fromKey ? changed.get(fromKey) : undefined;
      if (fromKey && toKey && (isCite || !localLabels.has(fromKey))) {
        edits.push({
          from: key.from,
          to: key.to,
          insert: quoteTypstString(toKey),
        });
      }
    }
  }

  return edits.length ? applyEdits(typst, edits) : typst;
}

async function availableTypstPath(
  destRoot: string,
  desiredPath: string,
  kind: 'typst' | 'typstFile' | 'typstFolder',
  usedLower: Set<string>,
): Promise<{ path: string; absolute: string }> {
  const isFolder = kind === 'typstFolder';
  const extension = isFolder ? '' : posix.extname(desiredPath);
  const stem = extension
    ? desiredPath.slice(0, -extension.length)
    : desiredPath;
  for (let attempt = 0; ; attempt++) {
    const candidate =
      attempt === 0
        ? desiredPath
        : `${stem}-copy${attempt === 1 ? '' : `-${attempt}`}${extension}`;
    const absolute = await workspacePath(destRoot, candidate, 'typstPath');
    const key = absolute.toLowerCase();
    if (usedLower.has(key) || (await fileInfo(absolute))) continue;
    usedLower.add(key);
    return { path: candidate, absolute };
  }
}

async function stageLocalFileCopy(
  sourceAbsolute: string,
  destAbsolute: string,
  stagedPaths: string[],
  ensureFolder: (absolute: string) => Promise<void>,
): Promise<string> {
  const ext = posix.extname(destAbsolute) || '.tmp';
  const temporary = sibling(destAbsolute, ext);
  await ensureFolder(dirname(destAbsolute));
  stagedPaths.push(temporary);
  await copyFileWithReflink(sourceAbsolute, temporary, true);
  return temporary;
}

function noteSourceLinks(body: string) {
  if (!/ziegel:\/\/source\//i.test(body)) return [];
  const tree = noteMarkdown.language.parser.parse(body);
  const wikiLinks = findNoteLinks(body, tree);
  return Array.from(
    body.matchAll(/ziegel:\/\/source\/[^\s<>"')`\]]+/gi),
  ).flatMap((match) => {
    const from = match.index;
    const node = tree.resolveInner(from, 1);
    if (
      node.name !== 'URL' &&
      !node.parent?.type.is('Autolink') &&
      inLiteralMarkdown(tree, from)
    )
      return [];
    if (wikiLinks.some((link) => from >= link.from && from < link.to))
      return [];
    const parsed = parseZiegelUrl(match[0]);
    return parsed ? [{ from, to: from + match[0].length, parsed }] : [];
  });
}

function rewriteCopiedNoteMarkdown(
  body: string,
  options: {
    originNotePath: string;
    destNotePath: string;
    originWorkspaceId: string;
    destWorkspaceId: string;
    originSourcesByCitekey: ReadonlyMap<string, SourceItem>;
    citekeyMap: ReadonlyMap<string, string>;
    sourceIdMap: ReadonlyMap<string, SourceItem>;
    highlightIdMap: ReadonlyMap<string, string>;
    assetPathMap: ReadonlyMap<string, string>;
  },
): string {
  const edits: TextEdit[] = [];

  for (const embed of scanHighlightEmbeds(body)) {
    const replacement = options.highlightIdMap.get(embed.id);
    if (replacement && replacement !== embed.id) {
      edits.push({
        from: embed.start,
        to: embed.end,
        insert: formatHighlightEmbed(replacement),
      });
    }
  }

  for (const ref of annotationReferences(
    body,
    options.originSourcesByCitekey,
  )) {
    if ('link' in ref) continue;
    for (const item of ref.items) {
      const replacement = options.citekeyMap.get(item.citekey);
      if (replacement && replacement !== item.citekey) {
        edits.push({
          from: item.keyFrom + 1,
          to: item.keyTo,
          insert: replacement,
        });
      }
    }
  }

  const noteDirChanged =
    posixDirname(options.originNotePath) !== posixDirname(options.destNotePath);
  for (const match of scanNoteImageMatches(options.originNotePath, body)) {
    const destAssetPath = options.assetPathMap.get(match.assetPath);
    if (!destAssetPath) continue;
    if (destAssetPath !== match.assetPath || noteDirChanged) {
      const rel = relativeDocumentPath(options.destNotePath, destAssetPath)
        .split('/')
        .map((part) =>
          encodeURIComponent(part)
            .replaceAll('(', '%28')
            .replaceAll(')', '%29'),
        )
        .join('/');
      edits.push({
        from: match.from,
        to: match.to,
        insert: match.hasAngleBrackets ? `<${rel}>` : rel,
      });
    }
  }

  for (const { from, to, parsed } of noteSourceLinks(body)) {
    if (parsed.workspaceId && parsed.workspaceId !== options.originWorkspaceId)
      continue;
    const destSource = options.sourceIdMap.get(parsed.sourceId);
    if (!destSource) continue;
    const highlightId = parsed.highlightId
      ? options.highlightIdMap.get(parsed.highlightId)
      : undefined;
    const highlight = highlightId
      ? destSource.highlights.find(({ id }) => id === highlightId)
      : undefined;
    edits.push({
      from,
      to,
      insert: buildSourceLink(destSource.id, {
        workspaceId: parsed.workspaceId ? options.destWorkspaceId : undefined,
        page: parsed.page,
        attachmentSha256: parsed.attachmentSha256
          ? (highlight?.attachmentSha256 ?? parsed.attachmentSha256)
          : undefined,
        highlightId: highlightId ?? parsed.highlightId,
      }),
    });
  }
  return edits.length ? applyEdits(body, edits) : body;
}

export function copyToWorkspace(
  commands: WorkspaceCommands,
  options: CopyToWorkspaceOptions,
  input: CopyToWorkspaceInput,
): Promise<CopyToWorkspaceResult> {
  return commands.run(async () => {
    const origin = commands.active();
    let createdWorkspace = false;
    let destination: OpenWorkspace;

    if (input.destination.kind === 'new') {
      destination = await options.createManagedUnactivated(
        requiredName(input.destination.name),
      );
      createdWorkspace = true;
    } else {
      if (input.destination.workspaceId === origin.data.meta.id) {
        throw new Error('Choose a different destination workspace.');
      }
      destination = await options.resolve(input.destination.workspaceId);
    }

    let committed = false;
    let session: SourceCopySession | undefined;
    const extraStagedPaths: string[] = [];
    const createdFolders = new Set<string>();
    const ensureFolder = async (absolute: string) => {
      const first = await mkdir(absolute, { recursive: true });
      if (!first) return;
      for (let dir = absolute; ; dir = dirname(dir)) {
        createdFolders.add(dir);
        if (dir === first || dirname(dir) === dir) break;
      }
    };
    const blobPath = async (path: string, kind: 'assets' | 'typstFile') => {
      const absolute = await workspacePath(origin.path, path, kind);
      if ((await fileInfo(absolute))?.isFile()) return absolute;
      return options.cachedCopyBlob?.(origin.path, path);
    };

    try {
      commands.assertWritable(destination);
      const reservedPaths = createdWorkspace
        ? []
        : ((await options.assertDestinationWritable?.(destination)) ?? []);
      const reserved = reservedPaths.map((path) =>
        join(destination.path, path).toLowerCase(),
      );

      const draft = new WorkspaceDraft(destination);
      session = await SourceCopySession.create(
        origin,
        destination,
        draft,
        options.cachedCopyBlob,
        reservedPaths,
      );
      const extraFiles: FileChange[] = [];
      const extraMutations: WorkspaceMutationPayload[] = [];
      const emptyFolderAbsolutes: string[] = [];

      let copiedCollections = 0;
      let copiedNotes = 0;
      let copiedNoteCollections = 0;
      let copiedNoteAssets = 0;
      let copiedTypstFiles = 0;
      let copiedTypstAssets = 0;
      let copiedTypstFolders = 0;
      const resultNotePaths: string[] = [];
      const resultTypstPaths: string[] = [];

      const { selection } = input;

      if (selection.kind === 'sources') {
        const directSourceIds = [...new Set(selection.sourceIds ?? [])];
        const rootCollectionIds = [...new Set(selection.collectionIds ?? [])];
        if (!directSourceIds.length && !rootCollectionIds.length) {
          throw new Error('Select at least one source or collection to copy.');
        }

        const placement: CopyCollectionPlacement =
          selection.collectionPlacement ??
          (rootCollectionIds.length ? { mode: 'recreate' } : { mode: 'root' });
        const includeHighlights = selection.includeHighlights ?? false;

        let collectionMap = new Map<string, string>();
        let subtreeIds = new Set<string>();
        if (rootCollectionIds.length) {
          const collected = collectCollectionSubtree(
            origin.data.collections,
            rootCollectionIds,
            'Collection',
          );
          subtreeIds = collected.subtreeIds;
          if (placement.mode === 'recreate') {
            const recreated = recreateCollectionHierarchy(
              draft.data.collections,
              collected.ordered,
              subtreeIds,
              'source',
              extraMutations,
            );
            collectionMap = recreated.idMap;
            copiedCollections = recreated.createdCount;
          }
        }
        if (placement.mode === 'target') {
          findById(
            draft.data.collections,
            placement.collectionId,
            'Collection',
          );
        }

        const orderedSourceIds: string[] = [];
        const seenSources = new Set<string>();
        const addSourceId = (id: string) => {
          if (seenSources.has(id)) return;
          seenSources.add(id);
          orderedSourceIds.push(id);
        };
        for (const id of directSourceIds) {
          findById(origin.data.sources, id, 'Source');
          addSourceId(id);
        }
        if (subtreeIds.size) {
          for (const source of origin.data.sources) {
            if (source.collectionIds.some((id) => subtreeIds.has(id))) {
              addSourceId(source.id);
            }
          }
        }

        for (const sourceId of orderedSourceIds) {
          const original = findById(origin.data.sources, sourceId, 'Source');
          let destCollectionIds: string[] = [];
          if (placement.mode === 'target') {
            destCollectionIds = [placement.collectionId];
          } else if (placement.mode === 'recreate' && subtreeIds.size) {
            destCollectionIds = original.collectionIds
              .filter((id) => subtreeIds.has(id))
              .map((id) => collectionMap.get(id))
              .filter((id): id is string => Boolean(id));
          }
          await session.ensureSource(sourceId, {
            collectionIds: destCollectionIds,
            highlightMode: includeHighlights ? 'all' : 'none',
            addCollectionsToDuplicates: true,
            preserveOriginalCitekey: true,
          });
        }
      } else if (selection.kind === 'notes') {
        const directNotePaths = [...new Set(selection.notePaths ?? [])];
        const rootNoteCollectionIds = [
          ...new Set(selection.noteCollectionIds ?? []),
        ];
        if (!directNotePaths.length && !rootNoteCollectionIds.length) {
          throw new Error('Select at least one note or collection to copy.');
        }

        const placement: CopyCollectionPlacement =
          selection.collectionPlacement ??
          (rootNoteCollectionIds.length
            ? { mode: 'recreate' }
            : { mode: 'root' });
        const includeCitedSources = selection.includeCitedSources ?? true;
        const includeAllSourceHighlights =
          selection.includeAllSourceHighlights ?? false;

        let noteCollectionMap = new Map<string, string>();
        let subtreeIds = new Set<string>();
        if (rootNoteCollectionIds.length) {
          const collected = collectCollectionSubtree(
            origin.data.noteCollections,
            rootNoteCollectionIds,
            'Note collection',
          );
          subtreeIds = collected.subtreeIds;
          if (placement.mode === 'recreate') {
            const recreated = recreateCollectionHierarchy(
              draft.data.noteCollections,
              collected.ordered,
              subtreeIds,
              'note',
              extraMutations,
            );
            noteCollectionMap = recreated.idMap;
            copiedNoteCollections = recreated.createdCount;
          }
        }
        if (placement.mode === 'target') {
          findById(
            draft.data.noteCollections,
            placement.collectionId,
            'Note collection',
          );
        }

        const orderedNotePaths: string[] = [];
        const seenNotes = new Set<string>();
        const addNotePath = (path: string) => {
          if (seenNotes.has(path)) return;
          seenNotes.add(path);
          orderedNotePaths.push(path);
        };
        for (const path of directNotePaths) addNotePath(path);
        if (subtreeIds.size) {
          for (const path of await listFiles(origin.path)) {
            const ids = origin.data.noteCollectionIds[path] ?? [];
            if (ids.some((id) => subtreeIds.has(id))) {
              addNotePath(path);
            }
          }
        }

        const originSourcesByCitekey = new Map(
          origin.data.sources.map((source) => [source.citekey, source]),
        );
        const originHighlightOwner = new Map<
          string,
          { source: SourceItem; highlight: SourceHighlight }
        >();
        for (const source of origin.data.sources) {
          for (const highlight of source.highlights) {
            originHighlightOwner.set(highlight.id, { source, highlight });
          }
        }

        const loadedNotes: Array<{
          path: string;
          body: string;
          canvas?: CanvasFile;
        }> = [];
        const embeddedHighlightsBySource = new Map<string, Set<string>>();
        const citedSourceIds = new Set<string>();
        const referencedAssets = new Set<string>();

        for (const notePath of orderedNotePaths) {
          const isCanvas = posix.extname(notePath).toLowerCase() === '.zcanvas';
          const absolute = await workspacePath(
            origin.path,
            notePath,
            isCanvas ? 'canvas' : 'notes',
          );
          const raw = await readIfPresent(absolute);
          if (raw === undefined) {
            throw new Error(`Note not found: ${notePath}`);
          }
          const canvas = isCanvas ? parseCanvasFile(raw) : undefined;
          const body = canvas ? '' : raw.slice(noteIdentityHeader(raw).length);
          loadedNotes.push({ path: notePath, body, canvas });

          const highlights = canvas
            ? canvas.items.map((item) => item.highlightId)
            : scanHighlightEmbeds(body).map((embed) => embed.id);
          for (const id of highlights) {
            const owner = originHighlightOwner.get(id);
            if (!owner) continue;
            let set = embeddedHighlightsBySource.get(owner.source.id);
            if (!set) {
              set = new Set();
              embeddedHighlightsBySource.set(owner.source.id, set);
            }
            set.add(id);
          }

          for (const { parsed } of noteSourceLinks(body)) {
            if (
              parsed.workspaceId &&
              parsed.workspaceId !== origin.data.meta.id
            )
              continue;
            const source = origin.data.sources.find(
              (entry) => entry.id === parsed.sourceId,
            );
            if (!source) continue;
            if (parsed.highlightId) {
              const owner = originHighlightOwner.get(parsed.highlightId);
              if (owner && owner.source.id === source.id) {
                let set = embeddedHighlightsBySource.get(source.id);
                if (!set) {
                  set = new Set();
                  embeddedHighlightsBySource.set(source.id, set);
                }
                set.add(parsed.highlightId);
              }
            }
            if (includeCitedSources) citedSourceIds.add(source.id);
          }

          if (includeCitedSources) {
            for (const ref of annotationReferences(
              body,
              originSourcesByCitekey,
            )) {
              if ('link' in ref) continue;
              for (const item of ref.items) {
                const source = originSourcesByCitekey.get(item.citekey);
                if (source) citedSourceIds.add(source.id);
              }
            }
          }

          for (const img of scanNoteImageMatches(notePath, body)) {
            referencedAssets.add(img.assetPath);
          }
        }

        // Copy sources with embedded highlights first (embedded-only by default).
        for (const [sourceId, highlightIds] of embeddedHighlightsBySource) {
          await session.ensureSource(sourceId, {
            highlightMode: includeAllSourceHighlights
              ? 'all'
              : { onlyIds: highlightIds },
            mapNonExactDuplicateCitekey: true,
            preserveOriginalCitekey: true,
          });
        }
        // Copy remaining cited sources.
        for (const sourceId of citedSourceIds) {
          if (embeddedHighlightsBySource.has(sourceId)) continue;
          await session.ensureSource(sourceId, {
            highlightMode: includeAllSourceHighlights ? 'all' : 'none',
            mapNonExactDuplicateCitekey: true,
            preserveOriginalCitekey: true,
          });
        }

        // Copy referenced notes/assets/*.png files.
        const destAssetsDir = await workspacePath(
          destination.path,
          'notes/assets',
          undefined,
          { directory: true },
        );
        const usedAssetPaths = new Set(
          ((await fileInfo(destAssetsDir))
            ? await readdir(destAssetsDir)
            : []
          ).map((name) => join(destAssetsDir, name).toLowerCase()),
        );
        for (const path of reserved) usedAssetPaths.add(path);
        const assetPathMap = new Map<string, string>();
        for (const assetPath of referencedAssets) {
          const originAssetAbs = await blobPath(assetPath, 'assets');
          if (!originAssetAbs) continue;
          const originHash = await computeFileSha256(originAssetAbs);
          const candidateDestAbs = await workspacePath(
            destination.path,
            assetPath,
            'assets',
          );
          if ((await fileInfo(candidateDestAbs))?.isFile()) {
            const destHash = await computeFileSha256(candidateDestAbs);
            if (destHash === originHash) {
              assetPathMap.set(assetPath, assetPath);
              continue;
            }
          }
          const target = await availableCaseInsensitiveCopyPath(
            destination.path,
            assetPath,
            'assets',
            usedAssetPaths,
            'copy',
          );
          const staged = await stageLocalFileCopy(
            originAssetAbs,
            target.absolute,
            extraStagedPaths,
            ensureFolder,
          );
          extraFiles.push({ path: target.absolute, staged });
          extraMutations.push({
            type: 'note:imageImported',
            path: target.path,
          });
          assetPathMap.set(assetPath, target.path);
          copiedNoteAssets++;
        }

        // Copy notes with collision-safe paths and rewritten references.
        const usedNotePaths = new Set(
          (await listFiles(destination.path)).map((path) =>
            join(destination.path, path).toLowerCase(),
          ),
        );
        for (const path of reserved) usedNotePaths.add(path);
        for (const { path: originNotePath, body, canvas } of loadedNotes) {
          const target = await availableCaseInsensitiveCopyPath(
            destination.path,
            originNotePath,
            canvas ? 'canvas' : 'notes',
            usedNotePaths,
            'copy',
          );
          const highlightIdMap = session.highlightIdMap;
          const rewritten = canvas
            ? serializeCanvasFile({
                ...canvas,
                id: randomUUID(),
                items: canvas.items.map((item) => ({
                  ...item,
                  highlightId:
                    highlightIdMap.get(item.highlightId) ?? item.highlightId,
                })),
              })
            : rewriteCopiedNoteMarkdown(body, {
                originNotePath,
                destNotePath: target.path,
                originWorkspaceId: origin.data.meta.id,
                destWorkspaceId: destination.data.meta.id,
                originSourcesByCitekey,
                citekeyMap: session.keys,
                sourceIdMap: session.sourceIdMap,
                highlightIdMap: session.highlightIdMap,
                assetPathMap,
              });

          let destCollectionIds: string[] = [];
          if (placement.mode === 'target') {
            destCollectionIds = [placement.collectionId];
          } else if (placement.mode === 'recreate' && subtreeIds.size) {
            destCollectionIds = sortedUniqueIds(
              (origin.data.noteCollectionIds[originNotePath] ?? [])
                .filter((id) => subtreeIds.has(id))
                .map((id) => noteCollectionMap.get(id))
                .filter((id): id is string => Boolean(id)),
            );
          }
          if (destCollectionIds.length) {
            draft.data.noteCollectionIds[target.path] = destCollectionIds;
          }
          extraFiles.push({ path: target.absolute, content: rewritten });
          extraMutations.push({
            type: 'note:written',
            path: target.path,
            content: rewritten,
            created: true,
            ...(destCollectionIds.length
              ? { collectionIds: destCollectionIds }
              : {}),
          });
          resultNotePaths.push(target.path);
          copiedNotes++;
        }
      } else {
        // Typst file or folder copy.
        const includeCitedSources = selection.includeCitedSources ?? true;
        const includeHighlights = selection.includeHighlights ?? false;
        const originEntryAbs = await workspacePath(
          origin.path,
          selection.path,
          'typstPath',
        );
        const entryInfo = await fileInfo(originEntryAbs);
        if (!entryInfo) {
          throw new Error(`File not found: ${selection.path}`);
        }

        const isFolder = entryInfo.isDirectory();
        const originFolders = new Set<string>();
        const originTypstContent = new Map<string, string>();
        const originAssets = new Set<string>();
        const typstQueue: string[] = [];

        if (isFolder) {
          await assertNoSymlinksInTree(originEntryAbs, selection.path);
          originFolders.add(selection.path);
          const walkFolder = async (prefix: string) => {
            const entries = await readdir(join(origin.path, prefix), {
              withFileTypes: true,
            });
            for (const entry of entries) {
              if (entry.name.startsWith('.ziegel-')) continue;
              const childPath = `${prefix}/${entry.name}`;
              if (entry.isDirectory()) {
                originFolders.add(childPath);
                await walkFolder(childPath);
              } else if (entry.isFile()) {
                if (posix.extname(entry.name).toLowerCase() === '.typ') {
                  typstQueue.push(childPath);
                } else {
                  originAssets.add(childPath);
                }
              }
            }
          };
          await walkFolder(selection.path);
        } else if (posix.extname(selection.path).toLowerCase() === '.typ') {
          typstQueue.push(selection.path);
        } else {
          originAssets.add(selection.path);
        }

        // BFS walk of #include / #import graph and referenced local assets.
        const visitedTypst = new Set<string>();
        while (typstQueue.length > 0) {
          const currentPath = typstQueue.shift() as string;
          if (visitedTypst.has(currentPath)) continue;
          const abs = await workspacePath(origin.path, currentPath, 'typst');
          if (!(await fileInfo(abs))?.isFile()) continue;
          visitedTypst.add(currentPath);
          const text = await readFile(abs, 'utf8');
          originTypstContent.set(currentPath, text);

          const refs = extractTypstLocalReferences(currentPath, text);
          for (const dep of refs.typstFiles) {
            if (!visitedTypst.has(dep)) typstQueue.push(dep);
          }
          for (const assetPath of refs.assets) {
            originAssets.add(assetPath);
          }
        }

        // Collect all citations across the Typst document graph (excluding local labels).
        const originSourcesByCitekey = new Map(
          origin.data.sources.map((source) => [source.citekey, source]),
        );
        const allLabels = new Set<string>();
        const rawCitedKeys = new Set<string>();
        const explicitCites = new Set<string>();
        for (const [filePath, text] of originTypstContent) {
          const analysis = analyzeTypstFile(filePath, text);
          for (const label of analysis.labels) allLabels.add(label);
          for (const citation of analysis.citations) {
            rawCitedKeys.add(citation.key);
            if (citation.kind === 'cite') explicitCites.add(citation.key);
          }
        }
        if (includeCitedSources) {
          for (const key of rawCitedKeys) {
            if (allLabels.has(key) && !explicitCites.has(key)) continue;
            const source = originSourcesByCitekey.get(key);
            if (!source) continue;
            await session.ensureSource(source.id, {
              highlightMode: includeHighlights ? 'all' : 'none',
              mapNonExactDuplicateCitekey: true,
              preserveOriginalCitekey: true,
            });
          }
        }

        // Reserve siblings once per directory, including names still awaiting
        // download. A file can also block an entire dependency directory.
        const usedTypstPaths = new Set(reserved);
        const scanned = new Set<string>();
        const pathMap = new Map<string, string>([['typst', 'typst']]);
        const candidateFor = async (path: string): Promise<string> => {
          const parent = await mapFolder(posixDirname(path));
          if (!scanned.has(parent)) {
            const directory = await workspacePath(
              destination.path,
              parent,
              'typstRootOrFolder',
            );
            if (await fileInfo(directory)) {
              for (const name of await readdir(directory)) {
                usedTypstPaths.add(join(directory, name).toLowerCase());
              }
            }
            scanned.add(parent);
          }
          return `${parent}/${posix.basename(path)}`;
        };
        const mapFolder = async (path: string): Promise<string> => {
          const mapped = pathMap.get(path);
          if (mapped) return mapped;
          const candidate = await candidateFor(path);
          const absolute = await workspacePath(
            destination.path,
            candidate,
            'typstPath',
          );
          if (
            !originFolders.has(path) &&
            (await fileInfo(absolute))?.isDirectory()
          ) {
            pathMap.set(path, candidate);
            return candidate;
          }
          const target = await availableTypstPath(
            destination.path,
            candidate,
            'typstFolder',
            usedTypstPaths,
          );
          pathMap.set(path, target.path);
          if (originFolders.has(path)) {
            emptyFolderAbsolutes.push(target.absolute);
            extraMutations.push({
              type: 'typst:folderCreated',
              path: target.path,
            });
            copiedTypstFolders++;
          }
          return target.path;
        };
        for (const path of originFolders) await mapFolder(path);

        const filesToWrite: Array<{
          originPath: string;
          destPath: string;
          destAbs: string;
        }> = [];
        const assetsToCopy: Array<{
          originAssetAbs: string;
          destPath: string;
          destAbs: string;
        }> = [];
        for (const [originPath, content] of originTypstContent) {
          const candidate = await candidateFor(originPath);
          const candidateAbs = await workspacePath(
            destination.path,
            candidate,
            'typstPath',
          );
          if (
            originPath !== selection.path &&
            (await fileInfo(candidateAbs))?.isFile()
          ) {
            const existingContent = await readFile(candidateAbs, 'utf8');
            const citeRewritten = rewriteTypstCitationMap(
              content,
              session.keys,
              allLabels,
            );
            const refs = extractTypstLocalReferences(originPath, content);
            if (
              existingContent === citeRewritten &&
              !refs.typstFiles.length &&
              !refs.assets.length
            ) {
              pathMap.set(originPath, candidate);
              continue;
            }
          }
          const target = await availableTypstPath(
            destination.path,
            candidate,
            'typst',
            usedTypstPaths,
          );
          pathMap.set(originPath, target.path);
          filesToWrite.push({
            originPath,
            destPath: target.path,
            destAbs: target.absolute,
          });
        }

        for (const path of originAssets) {
          const originAssetAbs = await blobPath(path, 'typstFile');
          if (!originAssetAbs) continue;
          const candidate = await candidateFor(path);
          const candidateAbs = await workspacePath(
            destination.path,
            candidate,
            'typstPath',
          );
          if (
            path !== selection.path &&
            (await fileInfo(candidateAbs))?.isFile()
          ) {
            const [originHash, destHash] = await Promise.all([
              computeFileSha256(originAssetAbs),
              computeFileSha256(candidateAbs),
            ]);
            if (originHash === destHash) {
              pathMap.set(path, candidate);
              continue;
            }
          }
          const target = await availableTypstPath(
            destination.path,
            candidate,
            'typstFile',
            usedTypstPaths,
          );
          pathMap.set(path, target.path);
          assetsToCopy.push({
            originAssetAbs,
            destPath: target.path,
            destAbs: target.absolute,
          });
        }

        for (const { originPath, destPath, destAbs } of filesToWrite) {
          const raw = originTypstContent.get(originPath) ?? '';
          const withPaths = rewriteTypstCopiedPaths(
            raw,
            originPath,
            destPath,
            pathMap,
          );
          const finalContent = rewriteTypstCitationMap(
            withPaths,
            session.keys,
            allLabels,
          );
          extraFiles.push({ path: destAbs, content: finalContent });
          extraMutations.push({
            type: 'typst:fileWritten',
            path: destPath,
            content: finalContent,
            created: true,
          });
          resultTypstPaths.push(destPath);
          copiedTypstFiles++;
        }

        const importedAssetItems: TypstImportItem[] = [];
        for (const { originAssetAbs, destPath, destAbs } of assetsToCopy) {
          const staged = await stageLocalFileCopy(
            originAssetAbs,
            destAbs,
            extraStagedPaths,
            ensureFolder,
          );
          extraFiles.push({ path: destAbs, staged });
          importedAssetItems.push({ path: destPath, kind: 'asset' });
          resultTypstPaths.push(destPath);
          copiedTypstAssets++;
        }
        if (importedAssetItems.length) {
          extraMutations.push({
            type: 'typst:filesImported',
            items: importedAssetItems,
          });
        }
      }

      session.rewriteCopiedAnnotations();

      const allFiles = [...session.files, ...extraFiles];
      const allMutations: WorkspaceMutationPayload[] = [
        ...extraMutations,
        ...session.sourceMutations(),
      ];

      const hasWork =
        allFiles.length > 0 ||
        allMutations.length > 0 ||
        draft.upserts.size > 0 ||
        emptyFolderAbsolutes.length > 0;

      if (hasWork) {
        if (session.copied.length > 0 || selection.kind === 'typst') {
          allFiles.push({
            path: await workspacePath(destination.path, 'references.bib'),
            content: generateBibtex(draft.data.sources),
          });
        }
        for (const folderAbs of emptyFolderAbsolutes)
          await ensureFolder(folderAbs);
        for (const dir of new Set(extraFiles.map(({ path }) => dirname(path))))
          await ensureFolder(dir);
        await commands.commit(destination, draft, allFiles, {
          updatedPdfHashes: session.updatedPdfHashes,
          mutations: allMutations,
        });
        for (const sourceId of session.copiedPdfSourceIdsWithoutCache) {
          options.pdfAttached(destination.data.meta.id, sourceId);
        }
      }

      if (createdWorkspace) {
        await options.registerManagedWorkspace(destination);
      }
      committed = true;

      return {
        destinationWorkspaceId: destination.data.meta.id,
        destinationWorkspaceName: destination.data.meta.name,
        createdWorkspace,
        copiedSources: session.copied.length,
        skippedSources: session.skipped.length,
        copiedCollections,
        copiedNotes,
        copiedNoteCollections,
        copiedNoteAssets,
        copiedHighlights: session.copiedHighlightsCount,
        copiedTypstFiles,
        copiedTypstAssets,
        copiedTypstFolders,
        ...(resultNotePaths.length ? { notePaths: resultNotePaths } : {}),
        ...(resultTypstPaths.length ? { typstPaths: resultTypstPaths } : {}),
      };
    } catch (error) {
      if (createdWorkspace && !committed) {
        await rm(destination.path, { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
      throw error;
    } finally {
      await session?.cleanupStaged();
      await Promise.allSettled(
        extraStagedPaths.map((path) => rm(path, { force: true })),
      );
      if (!committed && !createdWorkspace) {
        for (const dir of [...createdFolders].sort(
          (a, b) => b.length - a.length,
        )) {
          await rmdir(dir).catch(() => {});
        }
      }
    }
  });
}
