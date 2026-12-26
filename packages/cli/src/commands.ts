import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type FilterField,
  type FilterOperator,
  type FilterRule,
  filterFields,
  formatHighlightEmbed,
  generateBibtex,
  highlightsInReadingOrder,
  isSmartCollection,
  noteFromSourceMarkdown,
  operatorsFor,
  PROJECT_AGENTS_MD,
  PROJECT_AGENTS_MD_HEADING,
  type ProjectData,
  primaryAttachment,
  type SemanticSearchHit,
  SemanticSearchIndex,
  type SmartCollection,
  type SourceHighlight,
  type SourceItem,
  type SourceType,
  sourceAttachments,
  sourceTypeLabels,
} from '@ziegel/shared/cli';
import {
  booleanFlag,
  intFlag,
  type ParsedArgs,
  parseCommandArgs,
  stringFlag,
  stringListFlag,
} from './args';
import {
  computePdfHighlightAnchor,
  extractDocumentPassages,
  normalizeHighlightColor,
  parseHighlightRectFlag,
  readPdfPageBoxes,
} from './pdf-anchor';
import {
  atomicWrite,
  canonicalProjectRoot,
  findNearestProjectRoot,
  validateNoteRelativePath,
} from './project-fs';
import {
  evaluateSmartCollection,
  filterSources,
  formatSourceAuthors,
  isSourceRead,
  matchesSourceQuery,
  resolveCollection,
  resolveNote,
  resolveSmartCollection,
  resolveSource,
} from './resolve';
import {
  CliError,
  type CliHighlightInput,
  type CliHighlightUpdateFields,
  type CliIo,
  type CliSourceUpdateFields,
  type GlobalOptions,
} from './types';
import { ProjectWorkspace } from './workspace';

function emit(
  io: CliIo,
  globals: GlobalOptions,
  payload: unknown,
  renderHuman: () => string,
): void {
  if (globals.json) {
    io.stdout(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    const text = renderHuman();
    io.stdout(text.endsWith('\n') ? text : `${text}\n`);
  }
}

function formatSourceSummaryLine(
  source: SourceItem,
  collectionsById: ReadonlyMap<string, string>,
): string {
  const authors = formatSourceAuthors(source);
  const metaParts = [
    source.citekey,
    source.year,
    authors,
    source.tags.length ? `[${source.tags.join(', ')}]` : '',
    source.collectionIds.length
      ? `(${source.collectionIds.map((id) => collectionsById.get(id) ?? id).join(', ')})`
      : '',
  ].filter(Boolean);
  const readMarker = isSourceRead(source) ? '✓' : '·';
  return `${readMarker} ${source.title}  —  ${metaParts.join(' · ')}`;
}

function formatHighlightLine(highlight: SourceHighlight): string {
  const loc =
    highlight.anchor.kind === 'pdf'
      ? `p. ${highlight.anchor.page}`
      : highlight.anchor.kind === 'epub'
        ? `sec ${highlight.anchor.sectionIndex + 1}`
        : 'snapshot';
  const section = highlight.section ? ` · ${highlight.section}` : '';
  const comment = highlight.annotation
    ? `\n    Note: ${highlight.annotation}`
    : '';
  return `[${highlight.id}] (${highlight.color}, ${loc}${section})\n    "${highlight.text}"${comment}`;
}

export async function runInitCommand(
  args: readonly string[],
  globals: GlobalOptions,
  io: CliIo,
): Promise<void> {
  const parsed = parseCommandArgs(args, {
    stdout: { type: 'boolean' },
    print: { type: 'boolean' },
  });
  const printOnly =
    booleanFlag(parsed, 'stdout') || booleanFlag(parsed, 'print');
  if (printOnly) {
    emit(io, globals, { content: PROJECT_AGENTS_MD }, () => PROJECT_AGENTS_MD);
    return;
  }

  const explicitProject = globals.project ?? io.env.ZIEGEL_PROJECT?.trim();
  const root = explicitProject
    ? await canonicalProjectRoot(explicitProject)
    : await findNearestProjectRoot(io.cwd);
  if (!root) {
    throw new CliError(
      'No Ziegel project found in this directory or any parent directory. Pass --project <path> or --stdout.',
      1,
      'PROJECT_NOT_FOUND',
    );
  }

  const agentsPath = join(root, 'AGENTS.md');
  let existing: string | undefined;
  try {
    existing = await readFile(agentsPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }

  if (existing !== undefined) {
    const isManaged = existing
      .trimStart()
      .startsWith(PROJECT_AGENTS_MD_HEADING);
    if (!isManaged && !globals.force) {
      throw new CliError(
        `A custom AGENTS.md already exists at ${agentsPath}. Pass --force to overwrite it.`,
        1,
        'AGENTS_MD_EXISTS',
      );
    }
    if (existing === PROJECT_AGENTS_MD) {
      emit(
        io,
        globals,
        { ok: true, path: agentsPath, status: 'unchanged' },
        () => `AGENTS.md is already up to date (${agentsPath})`,
      );
      return;
    }
  }

  await atomicWrite(agentsPath, PROJECT_AGENTS_MD);
  const status = existing === undefined ? 'created' : 'updated';
  emit(
    io,
    globals,
    { ok: true, path: agentsPath, status },
    () => `${status === 'created' ? 'Created' : 'Updated'} ${agentsPath}`,
  );
}

export async function runStatusCommand(
  args: readonly string[],
  globals: GlobalOptions,
  io: CliIo,
): Promise<void> {
  parseCommandArgs(args, {});
  const workspace = await ProjectWorkspace.open(globals, io.cwd, io.env);
  const { data, notes } = await workspace.load();
  const highlightCount = data.sources.reduce(
    (sum, source) => sum + source.highlights.length,
    0,
  );
  const payload = {
    mode: workspace.mode,
    ...(workspace.mode === 'bridge' && workspace.bridgeConfig
      ? { bridgeUrl: workspace.bridgeConfig.url }
      : {}),
    ...(workspace.forcedStandalone ? { forcedStandalone: true } : {}),
    project: {
      id: data.meta.id,
      name: data.meta.name,
      path: workspace.projectPath,
      updatedAt: data.meta.updatedAt,
    },
    counts: {
      sources: data.sources.length,
      highlights: highlightCount,
      notes: notes.length,
      collections: data.collections.length,
      smartCollections: data.smartCollections?.length ?? 0,
    },
  };

  emit(io, globals, payload, () => {
    const modeDetail =
      workspace.mode === 'bridge' && workspace.bridgeConfig
        ? `bridge (${workspace.bridgeConfig.url})`
        : workspace.forcedStandalone
          ? 'standalone (--force)'
          : 'standalone';
    return [
      `Project:           ${data.meta.name} (${data.meta.id})`,
      `Path:              ${workspace.projectPath}`,
      `Mode:              ${modeDetail}`,
      `Sources:           ${payload.counts.sources}`,
      `Highlights:        ${payload.counts.highlights}`,
      `Notes:             ${payload.counts.notes}`,
      `Collections:       ${payload.counts.collections}`,
      `Smart collections: ${payload.counts.smartCollections}`,
    ].join('\n');
  });
}

export async function runSourcesCommand(
  subcommand: string | undefined,
  args: readonly string[],
  globals: GlobalOptions,
  io: CliIo,
): Promise<void> {
  const action = subcommand ?? 'list';
  const workspace = await ProjectWorkspace.open(globals, io.cwd, io.env);

  if (action === 'list') {
    const parsed = parseCommandArgs(args, {
      tag: { type: 'string', short: 't', multiple: true },
      collection: { type: 'string', short: 'c' },
      'smart-collection': { type: 'string' },
      read: { type: 'boolean' },
      unread: { type: 'boolean' },
      query: { type: 'string', short: 'q' },
    });
    const read = booleanFlag(parsed, 'read')
      ? true
      : booleanFlag(parsed, 'unread')
        ? false
        : undefined;
    if (booleanFlag(parsed, 'read') && booleanFlag(parsed, 'unread')) {
      throw new CliError('Cannot pass both --read and --unread.', 2);
    }
    const { data } = await workspace.load();
    const sources = filterSources(data, {
      tags: stringListFlag(parsed, 'tag'),
      collection: stringFlag(parsed, 'collection'),
      smartCollection: stringFlag(parsed, 'smart-collection'),
      read,
      query: stringFlag(parsed, 'query') ?? parsed.positionals.join(' ').trim(),
    });
    const collectionsById = new Map(
      data.collections.map((c) => [c.id, c.name]),
    );
    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        count: sources.length,
        sources: sources.map((s) => ({
          id: s.id,
          citekey: s.citekey,
          title: s.title,
          type: s.type,
          year: s.year,
          authors: s.authors,
          venue: s.venue,
          tags: s.tags,
          collectionIds: s.collectionIds,
          read: isSourceRead(s),
          hasAttachment: sourceAttachments(s).length > 0,
          highlightCount: s.highlights.length,
        })),
      },
      () =>
        sources.length
          ? sources
              .map((s) => formatSourceSummaryLine(s, collectionsById))
              .join('\n')
          : 'No matching sources.',
    );
    return;
  }

  if (action === 'show') {
    const parsed = parseCommandArgs(args, {});
    const selector = parsed.positionals.join(' ').trim();
    if (!selector) {
      throw new CliError('Usage: ziegel sources show <id|citekey|query>', 2);
    }
    const { data } = await workspace.load();
    const source = resolveSource(data.sources, selector);
    const collections = source.collectionIds
      .map((id) => data.collections.find((c) => c.id === id))
      .filter((c) => c !== undefined);
    const highlights = highlightsInReadingOrder(source.highlights);
    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        source,
        collections,
        read: isSourceRead(source),
      },
      () => {
        const lines = [
          `${source.title}`,
          `ID:          ${source.id}`,
          `Citekey:     @${source.citekey}`,
          `Type:        ${source.type}`,
          ...(source.authors.length
            ? [`Authors:     ${formatSourceAuthors(source)}`]
            : []),
          ...(source.year ? [`Year:        ${source.year}`] : []),
          ...(source.venue ? [`Venue:       ${source.venue}`] : []),
          ...(source.doi ? [`DOI:         ${source.doi}`] : []),
          ...(source.url ? [`URL:         ${source.url}`] : []),
          `Read:        ${isSourceRead(source) ? 'yes' : 'no'}`,
          `Tags:        ${source.tags.length ? source.tags.join(', ') : '(none)'}`,
          `Collections: ${collections.length ? collections.map((c) => c.name).join(', ') : '(none)'}`,
          `Attachments: ${
            sourceAttachments(source).length
              ? sourceAttachments(source)
                  .map((a) => `${a.path} (${a.kind})`)
                  .join(', ')
              : '(none)'
          }`,
          ...(source.abstract ? ['', 'Abstract:', source.abstract] : []),
          ...(highlights.length
            ? [
                '',
                `Highlights (${highlights.length}):`,
                ...highlights.map(formatHighlightLine),
              ]
            : []),
        ];
        return lines.join('\n');
      },
    );
    return;
  }

  if (action === 'text') {
    const parsed = parseCommandArgs(args, {
      section: { type: 'string', short: 's' },
      page: { type: 'string', short: 'p' },
      query: { type: 'string', short: 'q' },
      limit: { type: 'string', short: 'l' },
    });
    const selector = parsed.positionals.join(' ').trim();
    if (!selector) {
      throw new CliError('Usage: ziegel sources text <id|citekey|query>', 2);
    }
    const pageFilter = intFlag(parsed, 'page');
    const limit = intFlag(parsed, 'limit');
    const sectionFilter = stringFlag(parsed, 'section')?.trim().toLowerCase();
    const queryFilter = stringFlag(parsed, 'query')?.trim().toLowerCase();

    const { data } = await workspace.load();
    const source = resolveSource(data.sources, selector);
    const pdf = sourceAttachments(source).find((a) => a.kind === 'pdf');
    if (!pdf) {
      throw new CliError(
        `Source "${source.citekey}" has no PDF attachment.`,
        1,
        'NO_PDF_ATTACHMENT',
      );
    }
    const index = await workspace.readCachedPdfIndex(pdf.sha256);
    if (!index) {
      throw new CliError(
        `No cached Nosco PDF index found for "${source.citekey}" (.ziegel/cache/${pdf.sha256}.json). Open the project in Ziegel Desktop to extract the PDF first.`,
        1,
        'PDF_CACHE_MISSING',
      );
    }

    let passages = extractDocumentPassages(index.document);
    if (sectionFilter) {
      passages = passages.filter((p) =>
        (p.section ?? '').toLowerCase().includes(sectionFilter),
      );
    }
    if (pageFilter !== undefined) {
      passages = passages.filter(
        (p) =>
          p.page === pageFilter ||
          p.bboxes.some((box) => box.page === pageFilter),
      );
    }
    if (queryFilter) {
      passages = passages.filter((p) =>
        p.text.toLowerCase().includes(queryFilter),
      );
    }
    const totalMatched = passages.length;
    if (limit !== undefined && limit >= 0) {
      passages = passages.slice(0, limit);
    }

    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        sourceId: source.id,
        citekey: source.citekey,
        title: source.title,
        attachmentSha256: pdf.sha256,
        physicalPageCount: index.physicalPageCount,
        totalMatched,
        passages: passages.map((p) => ({
          index: p.index,
          kind: p.kind,
          section: p.section ?? null,
          page: p.page ?? null,
          hasBBoxes: p.bboxes.length > 0,
          text: p.text,
        })),
      },
      () => {
        if (!passages.length)
          return 'No matching passages in cached PDF index.';
        return passages
          .map((p) => {
            const header = [
              p.page ? `p. ${p.page}` : undefined,
              p.section ?? p.kind,
            ]
              .filter(Boolean)
              .join(' · ');
            return `[${header}]\n${p.text}`;
          })
          .join('\n\n');
      },
    );
    return;
  }

  if (action === 'tag') {
    const parsed = parseCommandArgs(args, {
      add: { type: 'string', multiple: true },
      remove: { type: 'string', multiple: true },
      ids: { type: 'string', multiple: true },
      query: { type: 'string', short: 'q' },
      collection: { type: 'string', short: 'c' },
      tag: { type: 'string', short: 't', multiple: true },
    });
    const addTags = stringListFlag(parsed, 'add')
      .flatMap((v) => v.split(','))
      .map((t) => t.trim())
      .filter(Boolean);
    const removeTags = stringListFlag(parsed, 'remove')
      .flatMap((v) => v.split(','))
      .map((t) => t.trim())
      .filter(Boolean);
    if (!addTags.length && !removeTags.length) {
      throw new CliError(
        'Provide at least one --add <tag> or --remove <tag>.',
        2,
      );
    }

    const { data } = await workspace.load();
    const idTokens = stringListFlag(parsed, 'ids')
      .flatMap((v) => v.split(','))
      .map((v) => v.trim())
      .filter(Boolean);
    const selectors = [...parsed.positionals, ...idTokens];
    const query = stringFlag(parsed, 'query');
    const collection = stringFlag(parsed, 'collection');
    const existingTags = stringListFlag(parsed, 'tag');

    let targets: SourceItem[];
    if (selectors.length > 0) {
      const seen = new Map<string, SourceItem>();
      for (const selector of selectors) {
        const resolved = resolveSource(data.sources, selector);
        seen.set(resolved.id, resolved);
      }
      targets = [...seen.values()];
    } else if (query || collection || existingTags.length) {
      targets = filterSources(data, { query, collection, tags: existingTags });
    } else {
      throw new CliError(
        'Specify target sources via positional arguments, --ids, --query, --collection, or --tag.',
        2,
      );
    }

    if (targets.length === 0) {
      emit(
        io,
        globals,
        {
          mode: workspace.mode,
          matched: 0,
          updated: 0,
          added: addTags,
          removed: removeTags,
          sourceIds: [],
        },
        () => 'No matching sources to tag.',
      );
      return;
    }

    const targetIds = targets.map((s) => s.id);
    let updatedTotal = 0;
    for (const tag of addTags) {
      updatedTotal += await workspace.bulkSources({
        kind: 'tag',
        ids: targetIds,
        value: tag,
        remove: false,
      });
    }
    for (const tag of removeTags) {
      updatedTotal += await workspace.bulkSources({
        kind: 'tag',
        ids: targetIds,
        value: tag,
        remove: true,
      });
    }

    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        matched: targets.length,
        updated: updatedTotal,
        added: addTags,
        removed: removeTags,
        sourceIds: targetIds,
        citekeys: targets.map((s) => s.citekey),
      },
      () => {
        const ops = [
          addTags.length ? `+${addTags.join(', +')}` : '',
          removeTags.length ? `-${removeTags.join(', -')}` : '',
        ]
          .filter(Boolean)
          .join(' ');
        return `Updated tags (${ops}) on ${targets.length} source${targets.length === 1 ? '' : 's'}: ${targets.map((s) => s.citekey).join(', ')}`;
      },
    );
    return;
  }

  if (action === 'update') {
    const parsed = parseCommandArgs(args, {
      title: { type: 'string' },
      year: { type: 'string' },
      venue: { type: 'string' },
      publisher: { type: 'string' },
      type: { type: 'string' },
      citekey: { type: 'string' },
      doi: { type: 'string' },
      url: { type: 'string' },
      abstract: { type: 'string' },
      read: { type: 'boolean' },
      unread: { type: 'boolean' },
      'add-collection': { type: 'string', multiple: true },
      'remove-collection': { type: 'string', multiple: true },
      'add-tag': { type: 'string', multiple: true },
      'remove-tag': { type: 'string', multiple: true },
    });
    const selector = parsed.positionals.join(' ').trim();
    if (!selector) {
      throw new CliError('Usage: ziegel sources update <source> [options]', 2);
    }
    if (booleanFlag(parsed, 'read') && booleanFlag(parsed, 'unread')) {
      throw new CliError('Cannot pass both --read and --unread.', 2);
    }
    const { data } = await workspace.load();
    const source = resolveSource(data.sources, selector);
    const changes: CliSourceUpdateFields = {};

    const directFields = [
      'title',
      'year',
      'venue',
      'publisher',
      'citekey',
      'doi',
      'url',
      'abstract',
    ] as const;
    for (const key of directFields) {
      const val = stringFlag(parsed, key);
      if (val !== undefined) changes[key] = val;
    }

    const typeFlag = stringFlag(parsed, 'type');
    if (typeFlag !== undefined) {
      if (!Object.hasOwn(sourceTypeLabels, typeFlag)) {
        throw new CliError(
          `Invalid source type "${typeFlag}". Valid types: ${Object.keys(sourceTypeLabels).join(', ')}`,
          2,
        );
      }
      changes.type = typeFlag as SourceType;
    }

    const addCols = stringListFlag(parsed, 'add-collection');
    const removeCols = stringListFlag(parsed, 'remove-collection');
    if (addCols.length || removeCols.length) {
      const next = new Set(source.collectionIds);
      for (const c of addCols) {
        next.add(resolveCollection(data.collections, c).id);
      }
      for (const c of removeCols) {
        next.delete(resolveCollection(data.collections, c).id);
      }
      changes.collectionIds = [...next];
    }

    const addTags = stringListFlag(parsed, 'add-tag');
    const removeTags = stringListFlag(parsed, 'remove-tag');
    if (addTags.length || removeTags.length) {
      const next = new Set(source.tags);
      for (const t of addTags) next.add(t.trim());
      for (const t of removeTags) next.delete(t.trim());
      changes.tags = [...next].filter(Boolean);
    }

    const read = booleanFlag(parsed, 'read')
      ? true
      : booleanFlag(parsed, 'unread')
        ? false
        : undefined;

    if (Object.keys(changes).length === 0 && read === undefined) {
      throw new CliError('No update flags provided.', 2);
    }

    const updated = await workspace.updateSource(
      source.id,
      Object.keys(changes).length ? changes : undefined,
      read,
    );
    emit(
      io,
      globals,
      { mode: workspace.mode, source: updated, read: isSourceRead(updated) },
      () => `Updated ${updated.citekey} (${updated.title})`,
    );
    return;
  }

  throw new CliError(`Unknown sources subcommand: ${action}`, 2);
}

export async function runHighlightsCommand(
  subcommand: string | undefined,
  args: readonly string[],
  globals: GlobalOptions,
  io: CliIo,
): Promise<void> {
  const action = subcommand ?? 'list';
  const workspace = await ProjectWorkspace.open(globals, io.cwd, io.env);

  if (action === 'list') {
    const parsed = parseCommandArgs(args, {
      page: { type: 'string', short: 'p' },
      color: { type: 'string', short: 'c' },
    });
    const selector = parsed.positionals.join(' ').trim();
    if (!selector) {
      throw new CliError('Usage: ziegel highlights list <source>', 2);
    }
    const { data } = await workspace.load();
    const source = resolveSource(data.sources, selector);
    const pageFilter = intFlag(parsed, 'page');
    const colorFlag = stringFlag(parsed, 'color');
    const colorFilter = colorFlag
      ? normalizeHighlightColor(colorFlag)
      : undefined;

    let highlights = highlightsInReadingOrder(source.highlights);
    if (pageFilter !== undefined) {
      highlights = highlights.filter(
        (h) => h.anchor.kind === 'pdf' && h.anchor.page === pageFilter,
      );
    }
    if (colorFilter) {
      highlights = highlights.filter((h) => h.color === colorFilter);
    }

    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        sourceId: source.id,
        citekey: source.citekey,
        count: highlights.length,
        highlights,
      },
      () =>
        highlights.length
          ? highlights.map(formatHighlightLine).join('\n\n')
          : `No highlights on ${source.citekey}.`,
    );
    return;
  }

  if (action === 'add') {
    const parsed = parseCommandArgs(args, {
      text: { type: 'string', short: 't' },
      page: { type: 'string', short: 'p' },
      color: { type: 'string', short: 'c' },
      comment: { type: 'string', short: 'm' },
      annotation: { type: 'string' },
      section: { type: 'string', short: 's' },
      rect: { type: 'string', multiple: true },
    });
    const selector = parsed.positionals.join(' ').trim();
    if (!selector) {
      throw new CliError(
        'Usage: ziegel highlights add <source> --text "<passage>"',
        2,
      );
    }
    const text = stringFlag(parsed, 'text');
    if (!text?.trim()) {
      throw new CliError('Option --text is required.', 2);
    }
    const page = intFlag(parsed, 'page');
    if (page !== undefined && page < 1) {
      throw new CliError('Option --page must be >= 1.', 2);
    }
    const colorFlag = stringFlag(parsed, 'color');
    const comment =
      stringFlag(parsed, 'comment') ?? stringFlag(parsed, 'annotation');
    const section = stringFlag(parsed, 'section');
    const explicitRects = stringListFlag(parsed, 'rect').map(
      parseHighlightRectFlag,
    );

    const { data } = await workspace.load();
    const source = resolveSource(data.sources, selector);
    const attachment =
      sourceAttachments(source).find((a) => a.kind === 'pdf') ??
      primaryAttachment(source);
    if (!attachment) {
      throw new CliError(
        `Source "${source.citekey}" has no attachment to highlight.`,
      );
    }

    if (attachment.kind !== 'pdf') {
      throw new CliError(
        `Highlighting ${attachment.kind} attachments via CLI is not yet supported; only PDF attachments are supported.`,
      );
    }

    const semanticIndex = explicitRects.length
      ? null
      : await workspace.readCachedPdfIndex(attachment.sha256);
    const pageBoxes =
      !explicitRects.length && semanticIndex
        ? await readPdfPageBoxes(
            workspace.attachmentAbsolutePath(attachment.path),
          )
        : undefined;

    const computed = computePdfHighlightAnchor({
      text,
      color: colorFlag,
      page,
      section,
      explicitRects: explicitRects.length ? explicitRects : undefined,
      semanticIndex,
      pageBoxes,
    });

    const input: CliHighlightInput = {
      attachmentSha256: attachment.sha256,
      anchor: {
        kind: 'pdf',
        page: computed.page,
        rects: computed.rects,
        ...(computed.continuations?.length
          ? { continuations: computed.continuations }
          : {}),
      },
      text: text.trim(),
      ...(comment?.trim() ? { annotation: comment.trim() } : {}),
      ...(computed.section ? { section: computed.section } : {}),
      color: computed.color,
    };

    const highlight = await workspace.addHighlight(source.id, input);
    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        sourceId: source.id,
        citekey: source.citekey,
        anchorMethod: computed.anchorMethod,
        highlight,
      },
      () => {
        const anchorNote =
          computed.anchorMethod === 'nosco-bbox'
            ? 'anchored via Nosco PDF bbox'
            : computed.anchorMethod === 'explicit-rects'
              ? 'anchored via explicit rect'
              : computed.anchorMethod === 'nosco-page'
                ? 'matched Nosco text (page fallback rect)'
                : 'fallback rect (no PDF cache match)';
        return `Added highlight ${highlight.id} on ${source.citekey} (p. ${computed.page}, ${highlight.color}, ${anchorNote})`;
      },
    );
    return;
  }

  if (action === 'update') {
    const parsed = parseCommandArgs(args, {
      text: { type: 'string', short: 't' },
      comment: { type: 'string', short: 'm' },
      annotation: { type: 'string' },
      'clear-comment': { type: 'boolean' },
      color: { type: 'string', short: 'c' },
      section: { type: 'string', short: 's' },
    });
    if (parsed.positionals.length < 2) {
      throw new CliError(
        'Usage: ziegel highlights update <source> <highlightId> [options]',
        2,
      );
    }
    const highlightId = parsed.positionals.at(-1) as string;
    const selector = parsed.positionals.slice(0, -1).join(' ');
    const { data } = await workspace.load();
    const source = resolveSource(data.sources, selector);

    const changes: CliHighlightUpdateFields = {};
    const text = stringFlag(parsed, 'text');
    if (text !== undefined) changes.text = text;
    const comment =
      stringFlag(parsed, 'comment') ?? stringFlag(parsed, 'annotation');
    if (booleanFlag(parsed, 'clear-comment')) {
      changes.annotation = undefined;
    } else if (comment !== undefined) {
      changes.annotation = comment;
    }
    const color = stringFlag(parsed, 'color');
    if (color !== undefined) changes.color = normalizeHighlightColor(color);
    const section = stringFlag(parsed, 'section');
    if (section !== undefined) changes.section = section;

    if (Object.keys(changes).length === 0) {
      throw new CliError('No update flags provided.', 2);
    }

    const updated = await workspace.updateHighlight(
      source.id,
      highlightId,
      changes,
    );
    emit(
      io,
      globals,
      { mode: workspace.mode, sourceId: source.id, highlight: updated },
      () => `Updated highlight ${updated.id} on ${source.citekey}`,
    );
    return;
  }

  if (action === 'delete') {
    const parsed = parseCommandArgs(args, {});
    if (parsed.positionals.length < 2) {
      throw new CliError(
        'Usage: ziegel highlights delete <source> <highlightId>',
        2,
      );
    }
    const highlightId = parsed.positionals.at(-1) as string;
    const selector = parsed.positionals.slice(0, -1).join(' ');
    const { data } = await workspace.load();
    const source = resolveSource(data.sources, selector);
    await workspace.deleteHighlight(source.id, highlightId);
    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        ok: true,
        sourceId: source.id,
        deletedHighlightId: highlightId,
      },
      () => `Deleted highlight ${highlightId} from ${source.citekey}`,
    );
    return;
  }

  throw new CliError(`Unknown highlights subcommand: ${action}`, 2);
}

function parseExplicitRule(raw: string): FilterRule {
  const first = raw.indexOf(':');
  const second = first >= 0 ? raw.indexOf(':', first + 1) : -1;
  if (first <= 0) {
    throw new CliError(
      `Invalid --rule "${raw}". Expected "field:operator:value" (or "field:empty" / "field:present").`,
      2,
    );
  }
  const field = raw.slice(0, first).trim() as FilterField;
  const operator = (
    second >= 0 ? raw.slice(first + 1, second) : raw.slice(first + 1)
  ).trim() as FilterOperator;
  const value = second >= 0 ? raw.slice(second + 1).trim() : '';

  if (!Object.hasOwn(filterFields, field)) {
    throw new CliError(
      `Unknown filter field "${field}". Allowed: ${Object.keys(filterFields).join(', ')}`,
      2,
    );
  }
  const allowedOps = operatorsFor(field);
  if (!allowedOps.includes(operator)) {
    throw new CliError(
      `Operator "${operator}" is not valid for field "${field}". Allowed: ${allowedOps.join(', ')}`,
      2,
    );
  }
  if (!['empty', 'present'].includes(operator) && !value) {
    throw new CliError(`Rule "${raw}" requires a non-empty value.`, 2);
  }
  return { field, operator, value };
}

function buildRulesFromFlags(
  parsed: ParsedArgs,
  project: ProjectData,
): { rules: FilterRule[]; hasRuleFlags: boolean } {
  const rules: FilterRule[] = [];
  for (const tag of stringListFlag(parsed, 'tag')) {
    rules.push({ field: 'tag', operator: 'is', value: tag.trim() });
  }
  for (const tag of stringListFlag(parsed, 'not-tag')) {
    rules.push({ field: 'tag', operator: 'isNot', value: tag.trim() });
  }
  for (const type of stringListFlag(parsed, 'type')) {
    rules.push({ field: 'type', operator: 'is', value: type.trim() });
  }
  const year = stringFlag(parsed, 'year');
  if (year !== undefined) {
    rules.push({ field: 'year', operator: 'is', value: year.trim() });
  }
  const yearAfter = stringFlag(parsed, 'year-after');
  if (yearAfter !== undefined) {
    rules.push({ field: 'year', operator: 'after', value: yearAfter.trim() });
  }
  const yearBefore = stringFlag(parsed, 'year-before');
  if (yearBefore !== undefined) {
    rules.push({ field: 'year', operator: 'before', value: yearBefore.trim() });
  }
  if (booleanFlag(parsed, 'read') && booleanFlag(parsed, 'unread')) {
    throw new CliError('Cannot pass both --read and --unread.', 2);
  }
  if (booleanFlag(parsed, 'read')) {
    rules.push({ field: 'read', operator: 'is', value: 'read' });
  }
  if (booleanFlag(parsed, 'unread')) {
    rules.push({ field: 'read', operator: 'is', value: 'unread' });
  }
  if (
    booleanFlag(parsed, 'has-attachment') &&
    booleanFlag(parsed, 'no-attachment')
  ) {
    throw new CliError(
      'Cannot pass both --has-attachment and --no-attachment.',
      2,
    );
  }
  if (booleanFlag(parsed, 'has-attachment')) {
    rules.push({ field: 'attachment', operator: 'present', value: '' });
  }
  if (booleanFlag(parsed, 'no-attachment')) {
    rules.push({ field: 'attachment', operator: 'empty', value: '' });
  }
  for (const att of stringListFlag(parsed, 'attachment')) {
    rules.push({ field: 'attachment', operator: 'is', value: att.trim() });
  }
  for (const rawRule of stringListFlag(parsed, 'rule')) {
    const rule = parseExplicitRule(rawRule);
    if (rule.field === 'collection' && rule.value) {
      rule.value = resolveCollection(project.collections, rule.value).id;
    }
    rules.push(rule);
  }
  return { rules, hasRuleFlags: rules.length > 0 };
}

const SMART_COLLECTION_FLAG_SCHEMA = {
  name: { type: 'string' },
  match: { type: 'string' },
  query: { type: 'string', short: 'q' },
  collection: { type: 'string', short: 'c' },
  tag: { type: 'string', short: 't', multiple: true },
  'not-tag': { type: 'string', multiple: true },
  type: { type: 'string', multiple: true },
  year: { type: 'string' },
  'year-after': { type: 'string' },
  'year-before': { type: 'string' },
  read: { type: 'boolean' },
  unread: { type: 'boolean' },
  'has-attachment': { type: 'boolean' },
  'no-attachment': { type: 'boolean' },
  attachment: { type: 'string', multiple: true },
  rule: { type: 'string', multiple: true },
} as const;

export async function runSmartCollectionsCommand(
  subcommand: string | undefined,
  args: readonly string[],
  globals: GlobalOptions,
  io: CliIo,
): Promise<void> {
  const action = subcommand ?? 'list';
  const workspace = await ProjectWorkspace.open(globals, io.cwd, io.env);

  if (action === 'list') {
    parseCommandArgs(args, {});
    const { data } = await workspace.load();
    const list = data.smartCollections ?? [];
    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        count: list.length,
        smartCollections: list.map((sc) => ({
          ...sc,
          matchCount: evaluateSmartCollection(data, sc).length,
        })),
      },
      () =>
        list.length
          ? list
              .map((sc) => {
                const count = evaluateSmartCollection(data, sc).length;
                const rulesDesc = sc.rules
                  .map((r) => `${r.field} ${r.operator} ${r.value}`.trim())
                  .join(sc.match === 'all' ? ' AND ' : ' OR ');
                const extra = [sc.query ? `query="${sc.query}"` : '', rulesDesc]
                  .filter(Boolean)
                  .join(' · ');
                return `${sc.name} (${sc.id}) — ${count} source${count === 1 ? '' : 's'}${extra ? ` · ${extra}` : ''}`;
              })
              .join('\n')
          : 'No smart collections.',
    );
    return;
  }

  if (action === 'create') {
    const parsed = parseCommandArgs(args, SMART_COLLECTION_FLAG_SCHEMA);
    const name = (
      stringFlag(parsed, 'name') ?? parsed.positionals.join(' ')
    ).trim();
    if (!name) {
      throw new CliError(
        'Usage: ziegel smart-collections create "<name>" [options]',
        2,
      );
    }
    const matchRaw = stringFlag(parsed, 'match') ?? 'all';
    if (matchRaw !== 'all' && matchRaw !== 'any') {
      throw new CliError('Option --match must be "all" or "any".', 2);
    }
    const { data } = await workspace.load();
    const collectionFlag = stringFlag(parsed, 'collection');
    const collectionId = collectionFlag
      ? resolveCollection(data.collections, collectionFlag).id
      : '';
    const { rules } = buildRulesFromFlags(parsed, data);
    const filter: SmartCollection = {
      id: randomUUID(),
      name,
      query: stringFlag(parsed, 'query') ?? '',
      collection: collectionId,
      match: matchRaw,
      rules,
    };
    if (!isSmartCollection(filter)) {
      throw new CliError('Invalid smart collection definition.');
    }
    await workspace.bulkSources({ kind: 'saveFilter', filter });
    const matches = evaluateSmartCollection(data, filter);
    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        smartCollection: filter,
        matchCount: matches.length,
        matchingCitekeys: matches.map((s) => s.citekey),
      },
      () =>
        `Created smart collection "${filter.name}" (${filter.id}) matching ${matches.length} source${matches.length === 1 ? '' : 's'}.`,
    );
    return;
  }

  if (action === 'update') {
    const parsed = parseCommandArgs(args, SMART_COLLECTION_FLAG_SCHEMA);
    const selector = parsed.positionals.join(' ').trim();
    if (!selector) {
      throw new CliError(
        'Usage: ziegel smart-collections update <id|name> [options]',
        2,
      );
    }
    const { data } = await workspace.load();
    const existing = resolveSmartCollection(data.smartCollections, selector);
    const matchFlag = stringFlag(parsed, 'match');
    if (matchFlag !== undefined && matchFlag !== 'all' && matchFlag !== 'any') {
      throw new CliError('Option --match must be "all" or "any".', 2);
    }
    const collectionFlag = stringFlag(parsed, 'collection');
    const collectionId =
      collectionFlag !== undefined
        ? collectionFlag.trim()
          ? resolveCollection(data.collections, collectionFlag).id
          : ''
        : existing.collection;
    const { rules, hasRuleFlags } = buildRulesFromFlags(parsed, data);
    const updated: SmartCollection = {
      id: existing.id,
      name: stringFlag(parsed, 'name')?.trim() || existing.name,
      query: stringFlag(parsed, 'query') ?? existing.query,
      collection: collectionId,
      match: (matchFlag as 'all' | 'any' | undefined) ?? existing.match,
      rules: hasRuleFlags ? rules : existing.rules,
    };
    if (!isSmartCollection(updated)) {
      throw new CliError('Invalid smart collection definition.');
    }
    await workspace.bulkSources({ kind: 'saveFilter', filter: updated });
    const matches = evaluateSmartCollection(data, updated);
    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        smartCollection: updated,
        matchCount: matches.length,
        matchingCitekeys: matches.map((s) => s.citekey),
      },
      () =>
        `Updated smart collection "${updated.name}" (${updated.id}) matching ${matches.length} source${matches.length === 1 ? '' : 's'}.`,
    );
    return;
  }

  if (action === 'delete') {
    const parsed = parseCommandArgs(args, {});
    const selector = parsed.positionals.join(' ').trim();
    if (!selector) {
      throw new CliError('Usage: ziegel smart-collections delete <id|name>', 2);
    }
    const { data } = await workspace.load();
    const target = resolveSmartCollection(data.smartCollections, selector);
    await workspace.bulkSources({ kind: 'deleteFilter', id: target.id });
    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        ok: true,
        deletedId: target.id,
        name: target.name,
      },
      () => `Deleted smart collection "${target.name}" (${target.id}).`,
    );
    return;
  }

  if (action === 'eval') {
    const parsed = parseCommandArgs(args, {});
    const selector = parsed.positionals.join(' ').trim();
    if (!selector) {
      throw new CliError('Usage: ziegel smart-collections eval <id|name>', 2);
    }
    const { data } = await workspace.load();
    const filter = resolveSmartCollection(data.smartCollections, selector);
    const sources = evaluateSmartCollection(data, filter);
    const collectionsById = new Map(
      data.collections.map((c) => [c.id, c.name]),
    );
    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        smartCollection: filter,
        count: sources.length,
        sources: sources.map((s) => ({
          id: s.id,
          citekey: s.citekey,
          title: s.title,
          type: s.type,
          year: s.year,
          authors: s.authors,
          tags: s.tags,
          read: isSourceRead(s),
        })),
      },
      () =>
        sources.length
          ? sources
              .map((s) => formatSourceSummaryLine(s, collectionsById))
              .join('\n')
          : `Smart collection "${filter.name}" matched 0 sources.`,
    );
    return;
  }

  throw new CliError(`Unknown smart-collections subcommand: ${action}`, 2);
}

export async function runCollectionsCommand(
  subcommand: string | undefined,
  args: readonly string[],
  globals: GlobalOptions,
  io: CliIo,
): Promise<void> {
  const action = subcommand ?? 'list';
  const workspace = await ProjectWorkspace.open(globals, io.cwd, io.env);

  if (action === 'list') {
    parseCommandArgs(args, {});
    const { data } = await workspace.load();
    const counts = new Map<string, number>();
    for (const source of data.sources) {
      for (const id of source.collectionIds) {
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    }
    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        count: data.collections.length,
        collections: data.collections.map((c) => ({
          ...c,
          sourceCount: counts.get(c.id) ?? 0,
        })),
      },
      () =>
        data.collections.length
          ? data.collections
              .map(
                (c) =>
                  `${c.name} (${c.id}) — ${counts.get(c.id) ?? 0} source${(counts.get(c.id) ?? 0) === 1 ? '' : 's'}`,
              )
              .join('\n')
          : 'No collections.',
    );
    return;
  }

  if (action === 'create') {
    const parsed = parseCommandArgs(args, {
      parent: { type: 'string', short: 'p' },
    });
    const name = parsed.positionals.join(' ').trim();
    if (!name) {
      throw new CliError('Usage: ziegel collections create "<name>"', 2);
    }
    const parentFlag = stringFlag(parsed, 'parent');
    let parentId: string | undefined;
    if (parentFlag) {
      const { data } = await workspace.load();
      parentId = resolveCollection(data.collections, parentFlag).id;
    }
    const collection = await workspace.createCollection(name, parentId);
    emit(
      io,
      globals,
      { mode: workspace.mode, collection },
      () => `Created collection "${collection.name}" (${collection.id})`,
    );
    return;
  }

  throw new CliError(`Unknown collections subcommand: ${action}`, 2);
}

export async function runNotesCommand(
  subcommand: string | undefined,
  args: readonly string[],
  globals: GlobalOptions,
  io: CliIo,
): Promise<void> {
  const action = subcommand ?? 'list';
  const workspace = await ProjectWorkspace.open(globals, io.cwd, io.env);

  if (action === 'list') {
    parseCommandArgs(args, {});
    const { notes } = await workspace.load();
    emit(
      io,
      globals,
      { mode: workspace.mode, count: notes.length, notes },
      () =>
        notes.length
          ? notes
              .map(
                (n) =>
                  `${n.path}  —  ${n.title}${n.highlightIds?.length ? ` (${n.highlightIds.length} highlight embeds)` : ''}`,
              )
              .join('\n')
          : 'No notes.',
    );
    return;
  }

  if (action === 'read') {
    const parsed = parseCommandArgs(args, {});
    const selector = parsed.positionals.join(' ').trim();
    if (!selector) {
      throw new CliError('Usage: ziegel notes read <path|name|title>', 2);
    }
    const { notes } = await workspace.load();
    const note = resolveNote(notes, selector);
    const content = await workspace.readNote(note.path);
    emit(io, globals, { mode: workspace.mode, note, content }, () => content);
    return;
  }

  if (action === 'create') {
    const parsed = parseCommandArgs(args, {
      title: { type: 'string', short: 't' },
      content: { type: 'string', short: 'c' },
      'from-source': { type: 'string' },
      'include-highlights': { type: 'boolean' },
      'embed-highlight': { type: 'string', multiple: true },
      collection: { type: 'string' },
    });
    const rawPath = parsed.positionals.join(' ').trim();
    if (!rawPath) {
      throw new CliError('Usage: ziegel notes create <path> [options]', 2);
    }
    const notePath = validateNoteRelativePath(rawPath);
    const { data } = await workspace.load();

    let collectionId: string | undefined;
    const colFlag = stringFlag(parsed, 'collection');
    if (colFlag) {
      collectionId = resolveCollection(data.noteCollections, colFlag).id;
    }

    const fromSourceFlag = stringFlag(parsed, 'from-source');
    const title = stringFlag(parsed, 'title');
    const body = stringFlag(parsed, 'content');
    const embedIds = stringListFlag(parsed, 'embed-highlight');

    let content: string;
    if (fromSourceFlag) {
      const source = resolveSource(data.sources, fromSourceFlag);
      content = noteFromSourceMarkdown(source, {
        title,
        citation: true,
        highlights: booleanFlag(parsed, 'include-highlights'),
      });
      if (body) content += `${body.trim()}\n\n`;
    } else {
      const parts: string[] = [];
      if (title) parts.push(`# ${title.trim()}`);
      if (body) parts.push(body.trim());
      content = parts.length ? `${parts.join('\n\n')}\n` : '';
    }

    if (embedIds.length) {
      const embeds = embedIds
        .map((id) => formatHighlightEmbed(id.trim()))
        .join('\n\n');
      content = content.trimEnd()
        ? `${content.trimEnd()}\n\n${embeds}\n`
        : `${embeds}\n`;
    }

    const note = await workspace.createNote(notePath, content, collectionId);
    emit(
      io,
      globals,
      { mode: workspace.mode, note },
      () => `Created note ${note.path}`,
    );
    return;
  }

  if (action === 'append') {
    const parsed = parseCommandArgs(args, {
      content: { type: 'string', short: 'c' },
      'embed-highlight': { type: 'string', multiple: true },
    });
    const selector = parsed.positionals.join(' ').trim();
    if (!selector) {
      throw new CliError('Usage: ziegel notes append <note> [options]', 2);
    }
    const appendText = stringFlag(parsed, 'content');
    const embedIds = stringListFlag(parsed, 'embed-highlight');
    if (!appendText && !embedIds.length) {
      throw new CliError(
        'Provide --content "<text>" and/or --embed-highlight <id>.',
        2,
      );
    }

    const { notes } = await workspace.load();
    const note = resolveNote(notes, selector);
    const existing = await workspace.readNote(note.path);
    const blocks: string[] = [];
    if (appendText) blocks.push(appendText.trim());
    for (const id of embedIds) {
      blocks.push(formatHighlightEmbed(id.trim()));
    }
    const separator = existing.trimEnd().length ? '\n\n' : '';
    const updatedContent = `${existing.trimEnd()}${separator}${blocks.join('\n\n')}\n`;
    const updated = await workspace.writeNote(note.path, updatedContent);
    emit(
      io,
      globals,
      { mode: workspace.mode, note: updated },
      () => `Appended to ${updated.path}`,
    );
    return;
  }

  throw new CliError(`Unknown notes subcommand: ${action}`, 2);
}

export async function runSearchCommand(
  args: readonly string[],
  globals: GlobalOptions,
  io: CliIo,
): Promise<void> {
  const parsed = parseCommandArgs(args, {
    zone: { type: 'string', short: 'z', multiple: true },
    limit: { type: 'string', short: 'l' },
  });
  const query = parsed.positionals.join(' ').trim();
  if (!query) {
    throw new CliError(
      'Usage: ziegel search <query> [--zone ...] [--limit <n>]',
      2,
    );
  }
  const limit = intFlag(parsed, 'limit') ?? 20;
  const zones = stringListFlag(parsed, 'zone') as SemanticSearchHit['zone'][];
  const validZones = new Set<SemanticSearchHit['zone']>([
    'abstract',
    'body',
    'caption',
    'highlight',
    'note',
    'reference',
  ]);
  for (const zone of zones) {
    if (!validZones.has(zone)) {
      throw new CliError(
        `Invalid zone "${zone}". Allowed: ${[...validZones].join(', ')}`,
        2,
      );
    }
  }

  const workspace = await ProjectWorkspace.open(globals, io.cwd, io.env);
  const { data, notes } = await workspace.load();
  const index = new SemanticSearchIndex();

  for (const source of data.sources) {
    const pdf = sourceAttachments(source).find((a) => a.kind === 'pdf');
    const cached = pdf ? await workspace.readCachedPdfIndex(pdf.sha256) : null;
    index.setSource(source, cached);
  }
  for (const note of notes) {
    const content = await workspace.readNote(note.path).catch(() => '');
    index.setNote({ path: note.path, title: note.title, content });
  }

  const hits = index.search(query, {
    ...(zones.length ? { zones } : {}),
    limit,
  });

  // Also surface metadata matches (title/author/citekey/tags) when no zone restricts them out.
  const metadataMatches = !zones.length
    ? data.sources
        .filter((s) => matchesSourceQuery(s, query))
        .map((s) => ({
          id: s.id,
          citekey: s.citekey,
          title: s.title,
          year: s.year,
          tags: s.tags,
        }))
    : [];

  emit(
    io,
    globals,
    {
      mode: workspace.mode,
      query,
      hitCount: hits.length,
      hits,
      metadataMatches,
    },
    () => {
      const lines: string[] = [];
      if (metadataMatches.length) {
        lines.push(`Sources (${metadataMatches.length}):`);
        for (const s of metadataMatches) {
          lines.push(
            `  - ${s.citekey}: ${s.title}${s.year ? ` (${s.year})` : ''}${s.tags.length ? ` [${s.tags.join(', ')}]` : ''}`,
          );
        }
      }
      if (hits.length) {
        if (lines.length) lines.push('');
        lines.push(`Passages / Highlights / Notes (${hits.length}):`);
        for (const hit of hits) {
          const loc = [
            hit.zone,
            hit.page ? `p. ${hit.page}` : undefined,
            hit.section,
            hit.notePath,
          ]
            .filter(Boolean)
            .join(' · ');
          lines.push(`  [${loc}] ${hit.title}\n    ${hit.snippet}`);
        }
      }
      return lines.length ? lines.join('\n') : `No results for "${query}".`;
    },
  );
}

export async function runBibCommand(
  args: readonly string[],
  globals: GlobalOptions,
  io: CliIo,
): Promise<void> {
  const parsed = parseCommandArgs(args, {
    write: { type: 'boolean', short: 'w' },
  });
  const write = booleanFlag(parsed, 'write');
  const workspace = await ProjectWorkspace.open(globals, io.cwd, io.env);
  let bibtex: string;
  if (write) {
    bibtex = await workspace.regenerateBib();
  } else {
    const { data } = await workspace.load();
    bibtex = generateBibtex(data.sources);
  }
  emit(
    io,
    globals,
    {
      mode: workspace.mode,
      written: write,
      path: join(workspace.projectPath, 'references.bib'),
      bibtex,
    },
    () => bibtex,
  );
}
