import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, extname, resolve } from 'node:path';
import {
  buildSourceLink,
  generateBibtex,
  generateCitekey,
  isValidCitekey,
  optionalSourceTextFields,
  parseBibtex,
  parseCslJson,
  parseRis,
  parseSourceAuthor,
  pdfPageLabel,
  pickEditableSourceFields,
  type SourceAttachment,
  type SourceItem,
  type SourceType,
  sourceTypeLabels,
  stripUndefined,
  WORKSPACE_AGENTS_MD,
  WORKSPACE_FORMAT_VERSION,
  type WorkspaceData,
} from '@ziegel/shared/cli';
import { hasPdfMagic } from '@ziegel/shared/identifiers';
import { fileInfo, workspacePath } from '@ziegel/shared/workspace-files';
import {
  booleanFlag,
  type FlagSchema,
  intFlag,
  noPositionals,
  type ParsedArgs,
  parseCommandArgs,
  stringFlag,
  stringListFlag,
} from './args';
import { readPdfLabels } from './pdf';
import { resolveCollection, resolveSource } from './resolve';
import {
  CliError,
  type CliIo,
  type CliSourceUpdateFields,
  type GlobalOptions,
} from './types';
import type { Workspace } from './workspace';
import {
  acquireWorkspaceLock,
  saveChanges,
  sortedUnique,
} from './workspace-fs';

export function emit(
  io: CliIo,
  globals: GlobalOptions,
  payload: unknown,
  renderHuman: () => string,
) {
  const text = globals.json ? JSON.stringify(payload, null, 2) : renderHuman();
  io.stdout(text.endsWith('\n') ? text : `${text}\n`);
}

export async function runCreateCommand(
  args: readonly string[],
  globals: GlobalOptions,
  io: CliIo,
) {
  const parsed = parseCommandArgs(args, { name: { type: 'string' } });
  if (parsed.positionals.length !== 1 || globals.workspace)
    throw new CliError('Usage: ziegel create <directory> [--name <name>]', 2);
  const path = resolve(io.cwd, parsed.positionals[0]);
  const name = (stringFlag(parsed, 'name') ?? basename(path)).trim();
  if (!name) throw new CliError('Provide a workspace name.', 2);
  await mkdir(path, { recursive: true });
  const root = await realpath(path);
  const agents = await workspacePath(root, 'AGENTS.md');
  const bibliography = await workspacePath(root, 'references.bib');
  if (await fileInfo(bibliography))
    throw new CliError('Already exists: references.bib', 1, 'WORKSPACE_EXISTS');
  await mkdir(
    await workspacePath(root, '.ziegel', undefined, { directory: true }),
    { recursive: true },
  );
  const releaseLock = await acquireWorkspaceLock(root);
  try {
    for (const file of ['.ziegel/workspace.json', 'references.bib'])
      if (await fileInfo(await workspacePath(root, file)))
        throw new CliError(`Already exists: ${file}`, 1, 'WORKSPACE_EXISTS');
    const now = new Date().toISOString();
    const data: WorkspaceData = {
      meta: {
        id: randomUUID(),
        name,
        createdAt: now,
        updatedAt: now,
        version: WORKSPACE_FORMAT_VERSION,
      },
      collections: [],
      noteCollections: [],
      noteCollectionIds: {},
      sources: [],
    };
    for (const dir of ['.ziegel/sources', 'sources', 'notes', 'typst'])
      await mkdir(
        await workspacePath(root, dir, undefined, { directory: true }),
        {
          recursive: true,
        },
      );
    await saveChanges(root, data, { metadata: true, bibliography: true });
    try {
      await writeFile(agents, WORKSPACE_AGENTS_MD, { flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    emit(
      io,
      globals,
      { workspace: { ...data.meta, path: root } },
      () => `Created ${name} at ${root}`,
    );
  } finally {
    await releaseLock();
  }
}

const textFields = ['title', 'citekey', ...optionalSourceTextFields] as const;
function fieldFlag(key: string) {
  return key === 'version'
    ? 'source-version'
    : key === 'arxivId'
      ? 'arxiv'
      : key === 'openAlexId'
        ? 'openalex'
        : key;
}
const contributors = [
  ['author', 'authors'],
  ['editor', 'editors'],
  ['translator', 'translators'],
] as const;
export const metadataFlags: FlagSchema = {
  ...Object.fromEntries(
    textFields.map((key) => [fieldFlag(key), { type: 'string' as const }]),
  ),
  ...Object.fromEntries(
    contributors.map(([key]) => [
      key,
      { type: 'string' as const, multiple: true },
    ]),
  ),
  type: { type: 'string' },
};
export function metadata(parsed: ParsedArgs) {
  const changes: CliSourceUpdateFields = {};
  for (const key of textFields) {
    const value = stringFlag(parsed, fieldFlag(key))?.trim();
    if (value !== undefined) changes[key] = value;
  }
  if (changes.citekey !== undefined && !isValidCitekey(changes.citekey))
    throw new CliError(
      'Invalid citation key. Use letters, digits, periods, underscores, colons or hyphens.',
      2,
    );
  if (changes.title === '') throw new CliError('Title cannot be empty.', 2);
  for (const [key, field] of contributors) {
    const names = stringListFlag(parsed, key);
    if (names.length)
      changes[field] =
        names.length === 1 && names[0] === ''
          ? []
          : names.map((name) => {
              const author = parseSourceAuthor(name);
              if (!author) throw new CliError(`Invalid --${key}`, 2);
              return author;
            });
  }
  const type = stringFlag(parsed, 'type');
  if (type !== undefined) {
    if (!Object.hasOwn(sourceTypeLabels, type))
      throw new CliError(
        `Valid types: ${Object.keys(sourceTypeLabels).join(', ')}`,
        2,
      );
    changes.type = type as SourceType;
  }
  return changes;
}

async function readPdf(path: string) {
  const info = await stat(path);
  if (!info.isFile() || info.size > 100 * 1024 * 1024)
    throw new CliError('Choose a PDF file up to 100 MiB.', 2);
  const bytes = await readFile(path);
  if (!hasPdfMagic(bytes))
    throw new CliError(`Missing PDF header: ${path}`, 1, 'INVALID_PDF');
  const attachment: SourceAttachment = {
    kind: 'pdf',
    name: basename(path),
    path: `sources/${randomUUID()}.pdf`,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  return { attachment, bytes };
}

async function lookup(input: string) {
  if (!input.trim())
    throw new CliError(
      'Provide a DOI, ISBN, arXiv ID, PMID, URL or BibTeX entry.',
      2,
    );
  const { resolveIdentifierOrUrl } = await import('@ziegel/shared');
  try {
    return await resolveIdentifierOrUrl(input);
  } catch (error) {
    throw new CliError(
      error instanceof Error ? error.message : 'Metadata lookup failed.',
      1,
      'LOOKUP_FAILED',
    );
  }
}

export async function runLookupCommand(
  args: readonly string[],
  globals: GlobalOptions,
  io: CliIo,
) {
  const parsed = parseCommandArgs(args, {});
  const result = await lookup(parsed.positionals.join(' '));
  emit(io, globals, result, () => JSON.stringify(result.source, null, 2));
}

export async function addSources(
  action: string,
  args: readonly string[],
  globals: GlobalOptions,
  io: CliIo,
  workspace: Workspace,
) {
  const parsed = parseCommandArgs(args, {
    ...(action === 'add'
      ? {
          ...metadataFlags,
          pdf: { type: 'string' as const },
          lookup: { type: 'string' as const },
        }
      : {}),
    tag: { type: 'string', multiple: true },
    collection: { type: 'string', multiple: true },
  });
  const { data } = await workspace.load(false);
  const collectionIds = sortedUnique(
    stringListFlag(parsed, 'collection').map(
      (c) => resolveCollection(data.collections, c).id,
    ),
  );
  const tags = stringListFlag(parsed, 'tag')
    .map((t) => t.trim())
    .filter(Boolean);
  let fields: Partial<SourceItem>[];
  let pdf: Awaited<ReturnType<typeof readPdf>> | undefined;
  if (action === 'import') {
    if (parsed.positionals.length !== 1)
      throw new CliError(
        'Usage: ziegel sources import <file.bib|.ris|.json|.pdf>',
        2,
      );
    const path = resolve(io.cwd, parsed.positionals[0]);
    const ext = extname(path).toLowerCase();
    if (ext === '.pdf') {
      pdf = await readPdf(path);
      fields = [{ title: basename(path, extname(path)) }];
    } else {
      const parser =
        ext === '.bib'
          ? parseBibtex
          : ext === '.ris'
            ? parseRis
            : ext === '.json'
              ? parseCslJson
              : null;
      if (!parser)
        throw new CliError(
          'Expected BibTeX (.bib), RIS (.ris), CSL-JSON (.json) or PDF (.pdf).',
          2,
        );
      fields = parser(await readFile(path, 'utf8')).map(
        (entry) => entry.source,
      );
      if (!fields.length) throw new CliError(`No references found in ${path}`);
    }
  } else {
    const identifier = stringFlag(parsed, 'lookup');
    const input = {
      ...(identifier !== undefined ? (await lookup(identifier)).source : {}),
      ...metadata(parsed),
    };
    if (input.title) noPositionals(parsed);
    input.title ??= parsed.positionals.join(' ').trim();
    const path = stringFlag(parsed, 'pdf');
    if (path) pdf = await readPdf(resolve(io.cwd, path));
    if (!input.title && path) input.title = basename(path, extname(path));
    fields = [input];
  }
  const used = new Set(data.sources.map((s) => s.citekey));
  const timestamp = new Date().toISOString();
  const sources = fields.map((field, i): SourceItem => {
    const title = field.title?.trim();
    if (!title)
      throw new CliError(
        `Missing title for source ${i + 1}. Provide --title or a titled reference.`,
        2,
      );
    const citekey = field.citekey?.trim() || generateCitekey(field, used);
    if (!isValidCitekey(citekey))
      throw new CliError(`Invalid citation key: ${citekey}`, 2);
    if (used.has(citekey))
      throw new CliError(
        `Citation key already in use: ${citekey}`,
        1,
        'DUPLICATE_CITEKEY',
      );
    used.add(citekey);
    return stripUndefined({
      ...pickEditableSourceFields(field),
      id: randomUUID(),
      title,
      citekey,
      type: field.type ?? 'misc',
      authors: field.authors ?? [],
      tags: sortedUnique([...(field.tags ?? []), ...tags]),
      collectionIds,
      attachments: pdf ? [pdf.attachment] : [],
      highlights: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  });
  const created = await workspace.addSources(sources, pdf?.bytes);
  emit(
    io,
    globals,
    {
      mode: workspace.mode,
      ...(action === 'add'
        ? { source: created[0] }
        : { count: created.length, sources: created }),
    },
    () =>
      created
        .map((s) => `Added @${s.citekey} — ${s.title} (${s.id})`)
        .join('\n'),
  );
}

export async function manageSource(
  action: string,
  args: readonly string[],
  globals: GlobalOptions,
  io: CliIo,
  workspace: Workspace,
) {
  const parsed = parseCommandArgs(
    args,
    action === 'delete' ? { yes: { type: 'boolean' } } : {},
  );
  const { data } = await workspace.load(false);
  if (parsed.positionals.length !== (action === 'attach' ? 2 : 1))
    throw new CliError(
      'Usage: ziegel sources ' +
        action +
        ' <source> ' +
        (action === 'attach' ? '<file.pdf>' : '--yes'),
      2,
    );
  const source = resolveSource(data.sources, parsed.positionals[0]);
  if (action === 'attach') {
    const { attachment, bytes } = await readPdf(
      resolve(io.cwd, parsed.positionals[1]),
    );
    if (source.attachments.some((a) => a.sha256 === attachment.sha256))
      throw new CliError(
        'This PDF is already attached.',
        1,
        'DUPLICATE_ATTACHMENT',
      );
    const updated = await workspace.attachPdf(source, attachment, bytes);
    emit(
      io,
      globals,
      { mode: workspace.mode, source: updated },
      () => `Attached ${attachment.name} to @${source.citekey}`,
    );
  } else {
    if (
      ![source.id, source.citekey, `@${source.citekey}`].includes(
        parsed.positionals[0],
      )
    )
      throw new CliError('Delete by exact ID or citekey only.', 2);
    if (!booleanFlag(parsed, 'yes'))
      throw new CliError(
        `Pass --yes to delete @${source.citekey}, ${source.attachments.length} attachment(s) and ${source.highlights.length} highlight(s). Notes are kept.`,
        2,
      );
    await workspace.bulkSources({ kind: 'delete', ids: [source.id] });
    emit(
      io,
      globals,
      { mode: workspace.mode, deletedId: source.id, citekey: source.citekey },
      () => `Deleted @${source.citekey}`,
    );
  }
}

export async function runTagsCommand(
  action: string | undefined,
  args: readonly string[],
  globals: GlobalOptions,
  io: CliIo,
  workspace: Workspace,
) {
  const parsed = parseCommandArgs(args, {});
  const { data } = await workspace.load(false);
  const counts = new Map<string, number>();
  for (const source of data.sources)
    for (const tag of new Set(source.tags))
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
  if (action === 'list') {
    noPositionals(parsed);
    const tags = [...counts]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([tag, count]) => ({ tag, count }));
    emit(
      io,
      globals,
      { mode: workspace.mode, count: tags.length, tags },
      () => tags.map((t) => `${t.tag} (${t.count})`).join('\n') || 'No tags.',
    );
    return;
  }
  const [tag, replacement] = parsed.positionals.map((v) => v.trim());
  if (
    !tag ||
    parsed.positionals.length !== (action === 'rename' ? 2 : 1) ||
    (action === 'rename' && !replacement)
  )
    throw new CliError(
      'Usage: ziegel tags rename <old> <new> | tags delete <tag>',
      2,
    );
  if (!counts.has(tag)) throw new CliError(`Tag not found: ${tag}`);
  const updated = await workspace.bulkSources({
    kind: 'renameTag',
    tag,
    replacement: replacement ?? null,
  });
  emit(
    io,
    globals,
    { mode: workspace.mode, tag, replacement, updated },
    () => `Updated ${updated} source(s).`,
  );
}

export async function runCiteCommand(
  args: readonly string[],
  globals: GlobalOptions,
  io: CliIo,
  workspace: Workspace,
) {
  const parsed = parseCommandArgs(args, {
    page: { type: 'string', short: 'p' },
    format: { type: 'string', short: 'f' },
    highlight: { type: 'string' },
  });
  const { data } = await workspace.load(false);
  const source = resolveSource(data.sources, parsed.positionals.join(' '));
  const id = stringFlag(parsed, 'highlight');
  const highlight = source.highlights.find((h) => h.id === id);
  if (id && !highlight) throw new CliError(`Highlight not found: ${id}`);
  if (id && stringFlag(parsed, 'page') !== undefined)
    throw new CliError('Choose --page or --highlight.', 2);
  const anchor = highlight?.anchor;
  const page =
    intFlag(parsed, 'page') ??
    (anchor?.kind === 'pdf' ? anchor.page : undefined);
  const file = source.attachments.find((a) =>
    highlight ? a.sha256 === highlight.attachmentSha256 : a.kind === 'pdf',
  );
  const labels =
    page && file?.kind === 'pdf'
      ? await readPdfLabels(workspace, file)
      : undefined;
  const label = page ? pdfPageLabel(page, labels) : undefined;
  const key = `@${source.citekey}`;
  const formats = {
    markdown: `[${key}${label ? `, p. ${label}` : ''}]`,
    typst: key + (label ? `[p. ${label}]` : ''),
    link: buildSourceLink(source.id, {
      workspaceId: data.meta.id,
      page,
      highlightId: id,
      attachmentSha256:
        highlight?.attachmentSha256 ?? (page ? file?.sha256 : undefined),
    }),
    bibtex: generateBibtex([source]),
  };
  const format = stringFlag(parsed, 'format') ?? 'markdown';
  if (!Object.hasOwn(formats, format))
    throw new CliError('Choose markdown, typst, link or bibtex.', 2);
  const citation = formats[format as keyof typeof formats];
  emit(
    io,
    globals,
    {
      sourceId: source.id,
      citekey: source.citekey,
      format,
      page,
      label,
      citation,
      ...formats,
    },
    () => citation,
  );
}
