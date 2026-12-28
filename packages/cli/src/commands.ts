import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  buildSemanticOutline,
  type FilterField,
  type FilterOperator,
  type FilterRule,
  filterFields,
  formatHighlightEmbed,
  generateBibtex,
  generateRis,
  highlightsInReadingOrder,
  isManagedWorkspaceAgentsMd,
  isSmartCollection,
  noteFromSourceMarkdown,
  operatorsFor,
  pdfPageLabel,
  type SearchHit,
  type SmartCollection,
  type SourceHighlight,
  type SourceItem,
  sourceAttachments,
  sourceTypeLabels,
  toCslItem,
  WORKSPACE_AGENTS_MD,
  type WorkspaceData,
  WorkspaceSearchIndex,
} from '@ziegel/shared/cli';
import { workspacePath } from '@ziegel/shared/workspace-files';
import {
  booleanFlag,
  intFlag,
  noPositionals,
  type ParsedArgs,
  parseCommandArgs,
  stringFlag,
  stringListFlag,
  windowFlags,
  windowResults,
} from './args';
import {
  addSources,
  emit,
  manageSource,
  metadata,
  metadataFlags,
} from './library';
import { pdfGeometry, readPdfText, selectPdf } from './pdf';
import {
  computePdfHighlightAnchor,
  extractDocumentPassages,
  normalizeHighlightColor,
  parseHighlightRectFlag,
} from './pdf-anchor';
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
  type GlobalOptions,
} from './types';
import type { Workspace } from './workspace';
import {
  acquireWorkspaceLock,
  assertStandaloneWorkspaceWritable,
  atomicWrite,
  canonicalWorkspaceRoot,
  findNearestWorkspaceRoot,
  validateNoteRelativePath,
} from './workspace-fs';

export { runCiteCommand, runCreateCommand, runTagsCommand } from './library';

function formatSourceSummaryLine(
  source: SourceItem,
  collectionsById: ReadonlyMap<string, string>,
  readerKey: string | null,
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
  const readMarker = isSourceRead(source, readerKey) ? '✓' : '·';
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
  noPositionals(parsed);
  const printOnly =
    booleanFlag(parsed, 'stdout') || booleanFlag(parsed, 'print');
  if (printOnly) {
    emit(
      io,
      globals,
      { content: WORKSPACE_AGENTS_MD },
      () => WORKSPACE_AGENTS_MD,
    );
    return;
  }

  const explicitWorkspace =
    globals.workspace ?? io.env.ZIEGEL_WORKSPACE?.trim();
  const root = explicitWorkspace
    ? await canonicalWorkspaceRoot(resolve(io.cwd, explicitWorkspace))
    : await findNearestWorkspaceRoot(io.cwd);
  if (!root) {
    throw new CliError(
      'No Ziegel workspace found in this directory or any parent directory. Pass --workspace <path> or --stdout.',
      1,
      'WORKSPACE_NOT_FOUND',
    );
  }

  const releaseLock = await acquireWorkspaceLock(root);
  try {
    await assertStandaloneWorkspaceWritable(root);
    const agentsPath = await workspacePath(root, 'AGENTS.md');
    let existing: string | undefined;
    try {
      existing = await readFile(agentsPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    }

    if (existing !== undefined) {
      if (!isManagedWorkspaceAgentsMd(existing) && !globals.force) {
        throw new CliError(
          `A custom AGENTS.md already exists at ${agentsPath}. Pass --force to overwrite it.`,
          1,
          'AGENTS_MD_EXISTS',
        );
      }
      if (existing === WORKSPACE_AGENTS_MD) {
        emit(
          io,
          globals,
          { ok: true, path: agentsPath, status: 'unchanged' },
          () => `AGENTS.md is already up to date (${agentsPath})`,
        );
        return;
      }
    }

    await atomicWrite(agentsPath, WORKSPACE_AGENTS_MD);
    const status = existing === undefined ? 'created' : 'updated';
    emit(
      io,
      globals,
      { ok: true, path: agentsPath, status },
      () => `${status === 'created' ? 'Created' : 'Updated'} ${agentsPath}`,
    );
  } finally {
    await releaseLock();
  }
}

export async function runStatusCommand(
  args: readonly string[],
  globals: GlobalOptions,
  io: CliIo,
  workspace: Workspace,
): Promise<void> {
  noPositionals(parseCommandArgs(args, {}));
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
    workspace: {
      id: data.meta.id,
      name: data.meta.name,
      path: workspace.workspacePath,
      updatedAt: data.meta.updatedAt,
    },
    counts: {
      sources: data.sources.length,
      highlights: highlightCount,
      notes: notes.length,
      noteCollections: data.noteCollections.length,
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
      `Workspace:           ${data.meta.name} (${data.meta.id})`,
      `Path:              ${workspace.workspacePath}`,
      `Mode:              ${modeDetail}`,
      `Sources:           ${payload.counts.sources}`,
      `Highlights:        ${payload.counts.highlights}`,
      `Notes:             ${payload.counts.notes}`,
      `Collections:       ${payload.counts.collections}`,
      `Note collections:  ${payload.counts.noteCollections}`,
      `Smart collections: ${payload.counts.smartCollections}`,
    ].join('\n');
  });
}

export async function runSourcesCommand(
  subcommand: string | undefined,
  args: readonly string[],
  globals: GlobalOptions,
  io: CliIo,
  workspace: Workspace,
): Promise<void> {
  const action = subcommand ?? 'list';

  if (action === 'add' || action === 'import')
    return addSources(action, args, globals, io, workspace);
  if (action === 'delete' || action === 'attach')
    return manageSource(action, args, globals, io, workspace);
  if (action === 'list') {
    const parsed = parseCommandArgs(args, {
      ...windowFlags,
      type: { type: 'string' },
      year: { type: 'string' },
      attachment: { type: 'string' },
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
    const { data } = await workspace.load(false);
    const matches = filterSources(data, {
      tags: stringListFlag(parsed, 'tag'),
      collection: stringFlag(parsed, 'collection'),
      smartCollection: stringFlag(parsed, 'smart-collection'),
      read,
      query: stringFlag(parsed, 'query') ?? parsed.positionals.join(' ').trim(),
      readerKey: workspace.readActor,
    });
    const type = stringFlag(parsed, 'type');
    const year = stringFlag(parsed, 'year');
    const attachment = stringFlag(parsed, 'attachment');
    if (type !== undefined && !Object.hasOwn(sourceTypeLabels, type))
      throw new CliError(`Invalid source type: ${type}`, 2);
    if (
      attachment !== undefined &&
      !['none', 'pdf', 'epub', 'snapshot'].includes(attachment)
    )
      throw new CliError('Choose pdf, epub, snapshot or none.', 2);
    const filtered = matches.filter(
      (s) =>
        (!type || s.type === type) &&
        (!year || s.year === year) &&
        (!attachment ||
          (attachment === 'none'
            ? !s.attachments.length
            : s.attachments.some((a) => a.kind === attachment))),
    );
    const sources = windowResults(filtered, parsed);
    const collectionsById = new Map(
      data.collections.map((c) => [c.id, c.name]),
    );
    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        count: sources.length,
        totalMatched: filtered.length,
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
          read: isSourceRead(s, workspace.readActor),
          attachmentKinds: s.attachments.map((a) => a.kind),
          hasAttachment: sourceAttachments(s).length > 0,
          highlightCount: s.highlights.length,
        })),
      },
      () =>
        sources.length
          ? sources
              .map((s) =>
                formatSourceSummaryLine(
                  s,
                  collectionsById,
                  workspace.readActor,
                ),
              )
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
    const { data } = await workspace.load(false);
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
        read: isSourceRead(source, workspace.readActor),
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
          `Read:        ${isSourceRead(source, workspace.readActor) ? 'yes' : 'no'}`,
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

  if (action === 'outline' || action === 'references') {
    const parsed = parseCommandArgs(args, {
      attachment: { type: 'string' },
      ...windowFlags,
    });
    const { data } = await workspace.load(false);
    const source = resolveSource(data.sources, parsed.positionals.join(' '));
    const pdf = selectPdf(source, stringFlag(parsed, 'attachment'));
    const cached = await workspace.readCachedPdfIndex(pdf.sha256);
    if (cached?.engine !== 'nosco')
      throw new CliError(
        'Structured sections and references require Nosco indexing in Ziegel Desktop. Use sources text for plain PDF text.',
        1,
        'PDF_CACHE_MISSING',
      );
    const base = {
      mode: workspace.mode,
      sourceId: source.id,
      citekey: source.citekey,
      attachmentSha256: pdf.sha256,
    };
    if (action === 'references') {
      const all = cached.document.references ?? [];
      const references = windowResults(all, parsed);
      emit(
        io,
        globals,
        { ...base, totalMatched: all.length, references },
        () =>
          references
            .map((r) =>
              [r.label, r.title ?? r.raw_citation, r.doi]
                .filter(Boolean)
                .join(' · '),
            )
            .join('\n') || 'No references found.',
      );
    } else {
      const all = buildSemanticOutline(cached.document);
      const outline = windowResults(all, parsed);
      function render(items: typeof outline): string[] {
        return items.flatMap((item) => [
          '  '.repeat(item.depth) +
            [item.number, item.title, item.page ? `(p. ${item.page})` : '']
              .filter(Boolean)
              .join(' '),
          ...render(item.children),
        ]);
      }
      emit(
        io,
        globals,
        { ...base, totalMatched: all.length, outline },
        () => render(outline).join('\n') || 'No sections found.',
      );
    }
    return;
  }
  if (action === 'text') {
    const parsed = parseCommandArgs(args, {
      section: { type: 'string', short: 's' },
      page: { type: 'string', short: 'p' },
      query: { type: 'string', short: 'q' },
      ...windowFlags,
      attachment: { type: 'string' },
      raw: { type: 'boolean' },
      passage: { type: 'string' },
    });
    const selector = parsed.positionals.join(' ').trim();
    if (!selector) {
      throw new CliError('Usage: ziegel sources text <id|citekey|query>', 2);
    }
    const pageFilter = intFlag(parsed, 'page');
    const passageIndex = intFlag(parsed, 'passage');
    const sectionFilter = stringFlag(parsed, 'section')?.trim().toLowerCase();
    const queryFilter = stringFlag(parsed, 'query')?.trim().toLowerCase();

    const { data } = await workspace.load(false);
    const source = resolveSource(data.sources, selector);
    const pdf = selectPdf(source, stringFlag(parsed, 'attachment'));
    const index = await readPdfText(workspace, pdf, booleanFlag(parsed, 'raw'));
    if (pageFilter && pageFilter > index.document.physical_page_count)
      throw new CliError(
        `Page out of range (1–${index.document.physical_page_count}).`,
        2,
      );
    if (sectionFilter && index.engine === 'pdfjs')
      throw new CliError(
        'Section filtering needs a Nosco index. Use --page or --query instead.',
        1,
        'PDF_CACHE_MISSING',
      );
    let passages = extractDocumentPassages(index.document);
    if (passageIndex !== undefined)
      passages = passages.filter((p) => p.index === passageIndex);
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
    passages = windowResults(passages, parsed);

    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        sourceId: source.id,
        citekey: source.citekey,
        title: source.title,
        attachmentSha256: pdf.sha256,
        engine: index.engine,
        extractionStatus: index.document.extraction_status,
        failedPages: index.document.failed_pages,
        physicalPageCount: index.document.physical_page_count,
        totalMatched,
        passages: passages.map((p) => ({
          index: p.index,
          kind: p.kind,
          section: p.section ?? null,
          page: p.page ?? null,
          pageLabel: p.page
            ? pdfPageLabel(p.page, index.document.page_labels ?? pdf.pageLabels)
            : null,
          pages: [...new Set(p.bboxes.map((b) => b.page))],
          hasBBoxes: p.bboxes.length > 0,
          text: p.text,
        })),
      },
      () => {
        if (!passages.length) return 'No matching PDF passages.';
        return passages
          .map((p) => {
            const header = [
              `#${p.index}`,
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

  if (action === 'tag' || action === 'read' || action === 'unread') {
    const parsed = parseCommandArgs(args, {
      ...(action === 'tag'
        ? {
            add: { type: 'string' as const, multiple: true },
            remove: { type: 'string' as const, multiple: true },
          }
        : {}),
      ids: { type: 'string', multiple: true },
      query: { type: 'string', short: 'q' },
      collection: { type: 'string', short: 'c' },
      tag: { type: 'string', short: 't', multiple: true },
      'smart-collection': { type: 'string' },
    });
    const addTags = stringListFlag(parsed, 'add')
      .flatMap((v) => v.split(','))
      .map((t) => t.trim())
      .filter(Boolean);
    const removeTags = stringListFlag(parsed, 'remove')
      .flatMap((v) => v.split(','))
      .map((t) => t.trim())
      .filter(Boolean);
    if (action === 'tag' && !addTags.length && !removeTags.length) {
      throw new CliError(
        'Provide at least one --add <tag> or --remove <tag>.',
        2,
      );
    }

    const { data } = await workspace.load(false);
    const idTokens = stringListFlag(parsed, 'ids')
      .flatMap((v) => v.split(','))
      .map((v) => v.trim())
      .filter(Boolean);
    const selectors = [...parsed.positionals, ...idTokens];
    const query = stringFlag(parsed, 'query')?.trim();
    const collection = stringFlag(parsed, 'collection')?.trim();
    const smartCollection = stringFlag(parsed, 'smart-collection')?.trim();
    const tags = stringListFlag(parsed, 'tag');
    if (
      !selectors.length &&
      !query &&
      !collection &&
      !smartCollection &&
      !tags.length
    )
      throw new CliError(
        'Specify sources, --ids, --query, --collection, --smart-collection or --tag.',
        2,
      );
    const selected = new Set(
      selectors.map((token) => resolveSource(data.sources, token).id),
    );
    const targets = filterSources(data, {
      query,
      collection,
      smartCollection,
      tags,
      readerKey: workspace.readActor,
    }).filter((s) => !selected.size || selected.has(s.id));
    const targetIds = targets.map((s) => s.id);
    if (action !== 'tag') {
      const updated = targetIds.length
        ? await workspace.bulkSources({
            kind: 'read',
            ids: targetIds,
            read: action === 'read',
          })
        : 0;
      emit(
        io,
        globals,
        {
          mode: workspace.mode,
          updated,
          matched: targets.length,
          sourceIds: targetIds,
          citekeys: targets.map((s) => s.citekey),
        },
        () => `Marked ${updated} source(s) ${action}.`,
      );
      return;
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

    if (addTags.some((tag) => removeTags.includes(tag)))
      throw new CliError('Cannot add and remove the same tag.', 2);
    const updatedTotal = await workspace.bulkSources({
      kind: 'tags',
      ids: targetIds,
      add: addTags,
      remove: removeTags,
    });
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
        return `Updated tags (${ops}) on ${updatedTotal} source${updatedTotal === 1 ? '' : 's'}: ${targets.map((s) => s.citekey).join(', ')}`;
      },
    );
    return;
  }

  if (action === 'update') {
    const parsed = parseCommandArgs(args, {
      ...metadataFlags,
      read: { type: 'boolean' },
      unread: { type: 'boolean' },
      collection: { type: 'string', multiple: true },
      tag: { type: 'string', multiple: true },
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
    const { data } = await workspace.load(false);
    const source = resolveSource(data.sources, selector);
    const changes = metadata(parsed);
    const addCols = [
      ...stringListFlag(parsed, 'add-collection'),
      ...stringListFlag(parsed, 'collection'),
    ];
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

    const addTags = [
      ...stringListFlag(parsed, 'add-tag'),
      ...stringListFlag(parsed, 'tag'),
    ];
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
      {
        mode: workspace.mode,
        source: updated,
        read: isSourceRead(updated, workspace.readActor),
      },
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
  workspace: Workspace,
): Promise<void> {
  const action = subcommand ?? 'list';

  if (action === 'show') {
    const parsed = parseCommandArgs(args, {});
    if (parsed.positionals.length !== 1)
      throw new CliError('Usage: ziegel highlights show <highlightId>', 2);
    const id = parsed.positionals[0];
    const { data, notes } = await workspace.load();
    const source = data.sources.find((s) =>
      s.highlights.some((h) => h.id === id),
    );
    const highlight = source?.highlights.find((h) => h.id === id);
    if (!source || !highlight)
      throw new CliError(
        `Highlight not found: ${id}`,
        1,
        'HIGHLIGHT_NOT_FOUND',
      );
    const paths = notes
      .filter((n) => n.highlightIds?.includes(id))
      .map((n) => n.path);
    const embed = formatHighlightEmbed(id);
    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        citekey: source.citekey,
        highlight,
        embed,
        notes: paths,
      },
      () =>
        [
          `@${source.citekey}`,
          formatHighlightLine(highlight),
          embed,
          ...paths,
        ].join('\n'),
    );
    return;
  }
  if (action === 'list') {
    const parsed = parseCommandArgs(args, {
      ...windowFlags,
      page: { type: 'string', short: 'p' },
      color: { type: 'string', short: 'c' },
      query: { type: 'string', short: 'q' },
    });
    const selector = parsed.positionals.join(' ').trim();
    const { data } = await workspace.load(false);
    const source = selector ? resolveSource(data.sources, selector) : undefined;
    const page = intFlag(parsed, 'page');
    const color = stringFlag(parsed, 'color');
    const filter = color ? normalizeHighlightColor(color) : undefined;
    const query = stringFlag(parsed, 'query')?.toLowerCase();
    const matches = (source ? [source] : data.sources).flatMap((s) =>
      highlightsInReadingOrder(s.highlights)
        .filter(
          (h) =>
            (!page ||
              (h.anchor.kind === 'pdf' &&
                (h.anchor.page === page ||
                  h.anchor.continuations?.some((c) => c.page === page)))) &&
            (!filter || h.color === filter) &&
            (!query ||
              [h.text, h.annotation, h.section]
                .join(' ')
                .toLowerCase()
                .includes(query)),
        )
        .map((h) => ({
          ...h,
          citekey: s.citekey,
          embed: formatHighlightEmbed(h.id),
        })),
    );
    const highlights = windowResults(matches, parsed);
    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        sourceId: source?.id,
        citekey: source?.citekey,
        count: highlights.length,
        totalMatched: matches.length,
        highlights,
      },
      () =>
        highlights
          .map(
            (h) => (source ? '' : `@${h.citekey}\n`) + formatHighlightLine(h),
          )
          .join('\n\n') || 'No matching highlights.',
    );
    return;
  }

  if (action === 'add') {
    const parsed = parseCommandArgs(args, {
      text: { type: 'string', short: 't' },
      passage: { type: 'string' },
      attachment: { type: 'string' },
      raw: { type: 'boolean' },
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
    const requestedText = stringFlag(parsed, 'text');
    const passageIndex = intFlag(parsed, 'passage');
    if (!requestedText?.trim() && passageIndex === undefined)
      throw new CliError('Provide --text or --passage.', 2);
    const page = intFlag(parsed, 'page');
    const colorFlag = stringFlag(parsed, 'color');
    const comment =
      stringFlag(parsed, 'comment') ?? stringFlag(parsed, 'annotation');
    const section = stringFlag(parsed, 'section');
    const explicitRects = stringListFlag(parsed, 'rect').map(
      parseHighlightRectFlag,
    );

    const { data } = await workspace.load(false);
    const source = resolveSource(data.sources, selector);
    const attachment = selectPdf(source, stringFlag(parsed, 'attachment'));
    if (explicitRects.length && (!page || passageIndex !== undefined))
      throw new CliError(
        'Explicit --rect needs --page and --text without --passage.',
        2,
      );
    const semanticIndex = explicitRects.length
      ? null
      : await readPdfText(workspace, attachment, booleanFlag(parsed, 'raw'));
    const passage =
      semanticIndex && passageIndex !== undefined
        ? extractDocumentPassages(semanticIndex.document)[passageIndex]
        : undefined;
    if (passageIndex !== undefined && !passage)
      throw new CliError(`Passage not found: ${passageIndex}`, 2);
    const text = requestedText ?? passage?.text ?? '';
    const options = {
      text,
      color: colorFlag,
      page,
      section,
      passageIndex,
      explicitRects,
      semanticIndex,
    };
    let computed = computePdfHighlightAnchor({
      ...options,
      pageBoxes: semanticIndex?.boxes,
    });
    if (!semanticIndex?.boxes) {
      const pages = new Set([
        computed.page,
        ...(computed.continuations ?? []).map((c) => c.page),
      ]);
      const pageBoxes = await pdfGeometry(workspace, attachment, pages);
      if (!explicitRects.length)
        computed = computePdfHighlightAnchor({
          ...options,
          passageIndex: computed.passageIndex,
          pageBoxes,
        });
    } else computed.anchorMethod = 'pdfjs';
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
      text: computed.matchedText ?? text.trim(),
      ...(comment?.trim() ? { annotation: comment.trim() } : {}),
      ...(computed.section ? { section: computed.section } : {}),
      color: computed.color,
    };

    const highlight = await workspace.addHighlight(source.id, input);
    const embed = formatHighlightEmbed(highlight.id);
    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        sourceId: source.id,
        citekey: source.citekey,
        anchorMethod: computed.anchorMethod,
        embed,
        highlight,
      },
      () =>
        `Added highlight ${highlight.id} on @${source.citekey} (p. ${computed.page}, ${highlight.color}, ${computed.anchorMethod})\n${embed}`,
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
    const { data } = await workspace.load(false);
    const source = resolveSource(data.sources, selector);

    if (
      booleanFlag(parsed, 'clear-comment') &&
      (stringFlag(parsed, 'comment') !== undefined ||
        stringFlag(parsed, 'annotation') !== undefined)
    )
      throw new CliError('Cannot set and clear a comment together.', 2);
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
    const { data } = await workspace.load(false);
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
  workspace: WorkspaceData,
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
      rule.value = resolveCollection(workspace.collections, rule.value).id;
    }
    rules.push(rule);
  }
  for (const rule of rules) {
    if (rule.field === 'type' && !Object.hasOwn(sourceTypeLabels, rule.value))
      throw new CliError(`Invalid source type: ${rule.value}`, 2);
    if (
      rule.field === 'attachment' &&
      rule.value &&
      !['pdf', 'epub', 'snapshot'].includes(rule.value)
    )
      throw new CliError('Choose pdf, epub or snapshot.', 2);
    if (rule.field === 'read' && !['read', 'unread'].includes(rule.value))
      throw new CliError('Choose read or unread.', 2);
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
  workspace: Workspace,
): Promise<void> {
  const action = subcommand ?? 'list';

  if (action === 'list') {
    noPositionals(parseCommandArgs(args, {}));
    const { data } = await workspace.load(false);
    const list = data.smartCollections ?? [];
    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        count: list.length,
        smartCollections: list.map((sc) => ({
          ...sc,
          matchCount: evaluateSmartCollection(data, sc, workspace.readActor)
            .length,
        })),
      },
      () =>
        list.length
          ? list
              .map((sc) => {
                const count = evaluateSmartCollection(
                  data,
                  sc,
                  workspace.readActor,
                ).length;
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
    const { data } = await workspace.load(false);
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
    const matches = evaluateSmartCollection(data, filter, workspace.readActor);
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
    const parsed = parseCommandArgs(args, {
      ...SMART_COLLECTION_FLAG_SCHEMA,
      'clear-rules': { type: 'boolean' },
    });
    const selector = parsed.positionals.join(' ').trim();
    if (!selector) {
      throw new CliError(
        'Usage: ziegel smart-collections update <id|name> [options]',
        2,
      );
    }
    const { data } = await workspace.load(false);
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
    if (!Object.keys(parsed.flags).length)
      throw new CliError('Provide at least one update flag.', 2);
    const { rules, hasRuleFlags } = buildRulesFromFlags(parsed, data);
    const updated: SmartCollection = {
      id: existing.id,
      name: stringFlag(parsed, 'name')?.trim() || existing.name,
      query: stringFlag(parsed, 'query') ?? existing.query,
      collection: collectionId,
      match: (matchFlag as 'all' | 'any' | undefined) ?? existing.match,
      rules:
        hasRuleFlags || booleanFlag(parsed, 'clear-rules')
          ? rules
          : existing.rules,
    };
    if (!isSmartCollection(updated)) {
      throw new CliError('Invalid smart collection definition.');
    }
    await workspace.bulkSources({ kind: 'saveFilter', filter: updated });
    const matches = evaluateSmartCollection(data, updated, workspace.readActor);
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
    const { data } = await workspace.load(false);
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
    const { data } = await workspace.load(false);
    const filter = resolveSmartCollection(data.smartCollections, selector);
    const sources = evaluateSmartCollection(data, filter, workspace.readActor);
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
          read: isSourceRead(s, workspace.readActor),
        })),
      },
      () =>
        sources.length
          ? sources
              .map((s) =>
                formatSourceSummaryLine(
                  s,
                  collectionsById,
                  workspace.readActor,
                ),
              )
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
  workspace: Workspace,
): Promise<void> {
  const action = subcommand ?? 'list';

  const parsed = parseCommandArgs(args, {
    notes: { type: 'boolean' },
    ...(action === 'create' || action === 'update'
      ? { parent: { type: 'string' as const, short: 'p' } }
      : {}),
    ...(action === 'update'
      ? {
          name: { type: 'string' as const },
          root: { type: 'boolean' as const },
        }
      : {}),
  });
  const forNotes = booleanFlag(parsed, 'notes');
  const { data, notes } = await workspace.load(forNotes);
  const entries = forNotes ? data.noteCollections : data.collections;
  const selector = parsed.positionals.join(' ').trim();
  if (action === 'add' || action === 'remove') {
    const [target, ...items] = parsed.positionals;
    if (!target || !items.length || (forNotes && items.length !== 1))
      throw new CliError(
        'Provide a collection and one or more sources, or a single note with --notes.',
        2,
      );
    const collection = resolveCollection(entries, target);
    const remove = action === 'remove';
    let updated: number;
    if (forNotes) {
      const note = resolveNote(notes, items[0]);
      const ids = new Set(note.collectionIds);
      const changed = ids.has(collection.id) === remove;
      if (remove) ids.delete(collection.id);
      else ids.add(collection.id);
      if (changed) await workspace.updateNoteCollections(note.path, [...ids]);
      updated = Number(changed);
    } else {
      const ids = [
        ...new Set(items.map((item) => resolveSource(data.sources, item).id)),
      ];
      updated = await workspace.bulkSources({
        kind: 'collection',
        value: collection.id,
        ids,
        remove,
      });
    }
    emit(
      io,
      globals,
      { mode: workspace.mode, collection, updated },
      () => `Updated ${updated} item(s) in "${collection.name}".`,
    );
    return;
  }
  if (action === 'list') {
    noPositionals(parsed);
    const counts = new Map<string, number>();
    for (const item of forNotes ? notes : data.sources)
      for (const id of item.collectionIds)
        counts.set(id, (counts.get(id) ?? 0) + 1);
    const collections = entries.map((c) => ({
      ...c,
      [forNotes ? 'noteCount' : 'sourceCount']: counts.get(c.id) ?? 0,
    }));
    emit(
      io,
      globals,
      { mode: workspace.mode, count: entries.length, collections },
      () =>
        entries
          .map(
            (c) =>
              `${c.name} (${c.id})${c.parentId ? ` · parent ${c.parentId}` : ''} — ${counts.get(c.id) ?? 0} ${forNotes ? 'notes' : 'sources'}`,
          )
          .join('\n') || 'No collections.',
    );
    return;
  }
  if (action === 'create' || action === 'update' || action === 'delete') {
    if (!selector) throw new CliError('Provide a collection name or ID.', 2);
    const target =
      action === 'create' ? undefined : resolveCollection(entries, selector);
    const name =
      action === 'create' ? selector : stringFlag(parsed, 'name')?.trim();
    if (name === '') throw new CliError('Empty collection name.', 2);
    const parent = stringFlag(parsed, 'parent');
    const root = booleanFlag(parsed, 'root');
    if (root && parent !== undefined)
      throw new CliError('Choose --parent or --root.', 2);
    const parentId = root
      ? null
      : parent !== undefined
        ? resolveCollection(entries, parent).id
        : undefined;
    if (action === 'update' && name === undefined && parentId === undefined)
      throw new CliError('Provide --name, --parent or --root.', 2);
    if (
      target &&
      action === 'delete' &&
      !forNotes &&
      data.smartCollections?.some(
        (sc) =>
          sc.collection === target.id ||
          sc.rules.some(
            (r) => r.field === 'collection' && r.value === target.id,
          ),
      )
    )
      throw new CliError(
        'Update smart collections referencing this collection before deleting it.',
      );
    const result = await workspace.changeCollection(
      action,
      forNotes,
      {
        ...(name ? { name } : {}),
        ...(parentId !== undefined ? { parentId } : {}),
      },
      target?.id,
    );
    const collection = target && action === 'delete' ? target : result;
    emit(
      io,
      globals,
      { mode: workspace.mode, collection },
      () =>
        `${action === 'create' ? 'Created' : action === 'delete' ? 'Deleted' : 'Updated'} collection "${collection.name}" (${collection.id})`,
    );
    return;
  }
  throw new CliError(`Unknown collections subcommand: ${action}`, 2);
}

function validateEmbeds(data: WorkspaceData, ids: string[]) {
  for (const id of ids)
    if (!data.sources.some((s) => s.highlights.some((h) => h.id === id)))
      throw new CliError(
        `Highlight not found: ${id}`,
        1,
        'HIGHLIGHT_NOT_FOUND',
      );
}
export async function runNotesCommand(
  subcommand: string | undefined,
  args: readonly string[],
  globals: GlobalOptions,
  io: CliIo,
  workspace: Workspace,
): Promise<void> {
  const action = subcommand ?? 'list';

  if (action === 'list') {
    const parsed = parseCommandArgs(args, {
      ...windowFlags,
      collection: { type: 'string' },
      query: { type: 'string', short: 'q' },
    });
    noPositionals(parsed);
    const { notes: all, data } = await workspace.load();
    const name = stringFlag(parsed, 'collection');
    const id = name
      ? resolveCollection(data.noteCollections, name).id
      : undefined;
    const query = stringFlag(parsed, 'query')?.toLowerCase();
    const matches = all.filter(
      (note) =>
        (!id || note.collectionIds.includes(id)) &&
        (!query ||
          [note.path, note.title].join(' ').toLowerCase().includes(query)),
    );
    const notes = windowResults(matches, parsed);
    emit(
      io,
      globals,
      {
        mode: workspace.mode,
        count: notes.length,
        totalMatched: matches.length,
        notes,
      },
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
    const { data } = await workspace.load(false);

    let collectionId: string | undefined;
    const colFlag = stringFlag(parsed, 'collection');
    if (colFlag) {
      collectionId = resolveCollection(data.noteCollections, colFlag).id;
    }

    const fromSourceFlag = stringFlag(parsed, 'from-source');
    const title = stringFlag(parsed, 'title');
    const body = stringFlag(parsed, 'content');
    const embedIds = stringListFlag(parsed, 'embed-highlight').map((id) =>
      id.trim(),
    );

    if (!fromSourceFlag && booleanFlag(parsed, 'include-highlights'))
      throw new CliError('--include-highlights requires --from-source.', 2);
    validateEmbeds(data, embedIds);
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
    const embedIds = stringListFlag(parsed, 'embed-highlight').map((id) =>
      id.trim(),
    );
    if (!appendText && !embedIds.length) {
      throw new CliError(
        'Provide --content "<text>" and/or --embed-highlight <id>.',
        2,
      );
    }

    const { data, notes } = await workspace.load();
    validateEmbeds(data, embedIds);
    const note = resolveNote(notes, selector);
    const blocks: string[] = [];
    if (appendText) blocks.push(appendText.trim());
    for (const id of embedIds) {
      blocks.push(formatHighlightEmbed(id.trim()));
    }
    const updated = await workspace.appendNote(note.path, blocks.join('\n\n'));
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
  workspace: Workspace,
): Promise<void> {
  const parsed = parseCommandArgs(args, {
    zone: { type: 'string', short: 'z', multiple: true },
    ...windowFlags,
    source: { type: 'string' },
    tag: { type: 'string', multiple: true },
    collection: { type: 'string' },
    'smart-collection': { type: 'string' },
    'cached-only': { type: 'boolean' },
    query: { type: 'string', short: 'q' },
  });
  const query = (
    stringFlag(parsed, 'query') ?? parsed.positionals.join(' ')
  ).trim();
  if (!query) {
    throw new CliError(
      'Usage: ziegel search <query> [--zone ...] [--limit <n>]',
      2,
    );
  }
  const limit = intFlag(parsed, 'limit') ?? 20;
  const zones = stringListFlag(parsed, 'zone') as SearchHit['zone'][];
  const validZones = new Set<SearchHit['zone']>([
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

  const selector = stringFlag(parsed, 'source');
  const scope = {
    tags: stringListFlag(parsed, 'tag'),
    collection: stringFlag(parsed, 'collection'),
    smartCollection: stringFlag(parsed, 'smart-collection'),
  };
  const scoped = Boolean(
    selector || scope.tags.length || scope.collection || scope.smartCollection,
  );
  const includeNotes = !scoped && (!zones.length || zones.includes('note'));
  const { data } = await workspace.load(false);
  const requested = selector
    ? resolveSource(data.sources, selector)
    : undefined;
  const sources = filterSources(data, {
    ...scope,
    readerKey: workspace.readActor,
  }).filter((s) => !requested || s.id === requested.id);
  const index = new WorkspaceSearchIndex();
  const warnings: string[] = [];
  const files = new Map<string, { source: SourceItem; hash?: string }>();
  const includePdf =
    !zones.length ||
    zones.some((zone) => zone !== 'note' && zone !== 'highlight');
  for (const source of sources) {
    index.setSourceMetadata(source);
    files.set(source.id, { source });
    if (!includePdf) continue;
    const pdfs = source.attachments.filter((a) => a.kind === 'pdf');
    for (const [i, pdf] of pdfs.entries()) {
      try {
        const text = booleanFlag(parsed, 'cached-only')
          ? await workspace.readCachedPdfIndex(pdf.sha256)
          : await readPdfText(workspace, pdf);
        if (!text) continue;
        const id = i === 0 ? source.id : `${source.id}:${pdf.sha256}`;
        files.set(id, { source, hash: pdf.sha256 });
        index.setSourcePdfIndex(
          i === 0 ? source : { ...source, id, abstract: undefined },
          text,
        );
      } catch (error) {
        warnings.push(
          pdf.path +
            ': ' +
            (error instanceof Error ? error.message : String(error)),
        );
      }
    }
  }
  if (includeNotes) {
    await workspace.visitNotes((note, content) => {
      index.setNote({ path: note.path, title: note.title, content });
    });
  }
  const offset = intFlag(parsed, 'offset') ?? 0;
  const hits = index
    .search(query, {
      ...(zones.length ? { zones } : {}),
      limit: limit + offset,
    })
    .slice(offset)
    .map((hit) => {
      const file = files.get(hit.sourceId ?? '');
      const source = file?.source;
      const hash = hit.highlightId
        ? source?.highlights.find((h) => h.id === hit.highlightId)
            ?.attachmentSha256
        : file?.hash;
      return {
        ...hit,
        sourceId: source?.id,
        citekey: source?.citekey,
        attachmentSha256: hash,
      };
    });
  const metadataMatches = !zones.length
    ? sources
        .filter((s) => matchesSourceQuery(s, query))
        .slice(offset, offset + limit)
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
      warnings,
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
            hit.citekey ? `@${hit.citekey}` : undefined,
            hit.highlightId,
            hit.page ? `p. ${hit.page}` : undefined,
            hit.section,
            hit.notePath,
          ]
            .filter(Boolean)
            .join(' · ');
          lines.push(`  [${loc}] ${hit.title}\n    ${hit.snippet}`);
        }
      }
      for (const warning of warnings) lines.push(`Skipped ${warning}`);
      return lines.length ? lines.join('\n') : `No results for "${query}".`;
    },
  );
}

export async function runBibCommand(
  args: readonly string[],
  globals: GlobalOptions,
  io: CliIo,
  workspace: Workspace,
): Promise<void> {
  const parsed = parseCommandArgs(args, {
    write: { type: 'boolean', short: 'w' },
    source: { type: 'string', multiple: true },
    format: { type: 'string', short: 'f' },
  });
  noPositionals(parsed);
  const write = booleanFlag(parsed, 'write');
  const selectors = stringListFlag(parsed, 'source');
  const format = stringFlag(parsed, 'format') ?? 'bibtex';
  if (write && (selectors.length || format !== 'bibtex'))
    throw new CliError(
      '--write always regenerates the entire BibTeX file. Remove --source and --format.',
      2,
    );
  let bibtex: string;
  if (write) {
    bibtex = await workspace.regenerateBib();
  } else {
    const { data } = await workspace.load(false);
    const sources = selectors.length
      ? selectors.map((s) => resolveSource(data.sources, s))
      : data.sources;
    if (format === 'ris' || format === 'csl-json') {
      const content =
        format === 'ris'
          ? generateRis(sources)
          : JSON.stringify(sources.map(toCslItem), null, 2);
      emit(
        io,
        globals,
        { mode: workspace.mode, format, content },
        () => content,
      );
      return;
    }
    if (format !== 'bibtex')
      throw new CliError('Choose bibtex, ris or csl-json.', 2);
    bibtex = generateBibtex(sources);
  }
  emit(
    io,
    globals,
    {
      mode: workspace.mode,
      written: write,
      path: join(workspace.workspacePath, 'references.bib'),
      bibtex,
    },
    () => bibtex,
  );
}
