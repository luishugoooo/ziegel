import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { rewriteAnnotation } from '@ziegel/editor/markdown/syntax';
import {
  appendAttachment,
  extendedTextFields,
  extractArxivId,
  extractDoi,
  extractIsbn,
  extractPmcid,
  extractPmid,
  firstAuthorKey,
  generateCitekey,
  isSmartCollection,
  isSourceAuthor,
  isValidSourceHighlight,
  LOCAL_READ_KEY,
  normalizeTitle,
  type ProjectData,
  type SourceHighlight,
  type SourceItem,
  sourceAttachment,
  sourceAttachments,
  sourceTypeLabels,
  WorkMatcherIndex,
} from '@ziegel/shared';
import type {
  HighlightIdentity,
  HighlightInput,
  HighlightUpdateFields,
  LibraryAction,
  SourceFields,
  SourceUpdateFields,
} from '../../shared/ipc';
import { projectPath } from '../project-files';
import { unreferencedAttachmentFiles } from './attachment-store';
import { planCitationNotes } from './note-service';
import {
  findById,
  normalizeReadBy,
  now,
  type OpenProject,
  type ProjectCommands,
  ProjectDraft,
  requiredName,
  sortedUniqueIds,
} from './project-store';
import { planMergedTypstFiles } from './typst-service';

export const editableSourceKeys = [
  'type',
  'title',
  'authors',
  'editors',
  'translators',
  ...extendedTextFields,
  'year',
  'venue',
  'volume',
  'issue',
  'pages',
  'publisher',
  'doi',
  'arxivId',
  'pmid',
  'pmcid',
  'isbn',
  'openAlexId',
  'url',
  'abstract',
  'tags',
  'collectionIds',
] as const satisfies readonly (keyof SourceFields)[];

export function sourceFields(
  input: Partial<SourceFields>,
): Partial<SourceFields> {
  return Object.fromEntries(
    editableSourceKeys
      .filter((key) => Object.hasOwn(input, key))
      .map((key) => [key, input[key]]),
  );
}

export function applySourceFields(
  source: SourceItem,
  changes: Partial<SourceFields>,
) {
  Object.assign(source, sourceFields(changes));
  source.title = requiredName(source.title);
  source.updatedAt = now();
}

export function validateSource(project: ProjectData, source: SourceItem) {
  if (
    !Array.isArray(source.authors) ||
    !Array.isArray(source.tags) ||
    !Array.isArray(source.collectionIds)
  ) {
    throw new Error('Authors, tags, and collections must be arrays.');
  }
  if (
    !Object.hasOwn(sourceTypeLabels, source.type) ||
    ![source.authors, source.editors, source.translators].every(
      (list) =>
        list === undefined ||
        (Array.isArray(list) && list.every(isSourceAuthor)),
    ) ||
    extendedTextFields.some(
      (key) => source[key] !== undefined && typeof source[key] !== 'string',
    )
  )
    throw new Error('Invalid bibliographic metadata.');
  if (source.readBy !== undefined) {
    if (
      !Array.isArray(source.readBy) ||
      !source.readBy.every(
        (id) => typeof id === 'string' && id.trim().length > 0,
      )
    ) {
      throw new Error('Read-by list must contain non-empty strings.');
    }
    const normalized = normalizeReadBy(source.readBy);
    if (normalized) source.readBy = normalized;
    else delete source.readBy;
  }
  for (const id of source.collectionIds)
    findById(project.collections, id, 'Collection');
  source.collectionIds = sortedUniqueIds(source.collectionIds);
}

export function validateHighlight(
  highlight: SourceHighlight,
  source: SourceItem,
) {
  if (highlight.author !== undefined) {
    if (
      typeof highlight.author !== 'object' ||
      highlight.author === null ||
      Array.isArray(highlight.author) ||
      typeof highlight.author.id !== 'string' ||
      !highlight.author.id.trim() ||
      typeof highlight.author.name !== 'string' ||
      !highlight.author.name.trim()
    ) {
      throw new Error('Highlight author must include a non-empty id and name.');
    }
    highlight.author = {
      id: highlight.author.id.trim(),
      name: highlight.author.name.trim(),
    };
  }
  if (
    highlight.anchor.kind === 'pdf' &&
    highlight.anchor.strokes?.some((stroke) => stroke.width > 0.2)
  ) {
    throw new Error('Highlight strokes must use normalized coordinates.');
  }
  if (!isValidSourceHighlight(highlight, source.id)) {
    throw new Error('Invalid highlight payload.');
  }
}

export function mergeMissingMetadata(
  target: SourceItem,
  incoming: Partial<SourceItem>,
  collectionId?: string,
) {
  const fillKeys = [
    ...extendedTextFields,
    'year',
    'venue',
    'volume',
    'issue',
    'pages',
    'publisher',
    'doi',
    'arxivId',
    'pmid',
    'pmcid',
    'isbn',
    'openAlexId',
    'url',
    'abstract',
  ] as const;
  const changes: Partial<SourceFields> = {};
  for (const key of fillKeys) {
    if (!target[key] && incoming[key]) changes[key] = incoming[key];
  }
  for (const key of ['editors', 'translators'] as const)
    if (!target[key]?.length && incoming[key]?.length)
      changes[key] = incoming[key];
  if (!target.authors.length && incoming.authors?.length) {
    changes.authors = incoming.authors;
  }
  if (
    target.type === 'misc' &&
    incoming.type &&
    incoming.type !== 'misc' &&
    incoming.type !== 'webpage'
  ) {
    changes.type = incoming.type;
  }
  if (collectionId && !target.collectionIds.includes(collectionId)) {
    changes.collectionIds = [...target.collectionIds, collectionId];
  }
  if (Object.keys(changes).length) applySourceFields(target, changes);
}

export function availableCitekey(source: SourceItem, sources: SourceItem[]) {
  // Keep filenames bounded even when imported titles or author names are unusually long.
  return generateCitekey(
    {
      ...source,
      title: source.title.slice(0, 80),
      authors: source.authors
        .slice(0, 1)
        .map((author) =>
          author.kind === 'org'
            ? { ...author, name: author.name.slice(0, 80) }
            : { ...author, last: author.last.slice(0, 80) },
        ),
    },
    sources.map(({ citekey }) => citekey),
  );
}

export function findDuplicateSources(
  sources: SourceItem[],
): Array<[string, string]> {
  const index = new WorkMatcherIndex<string>();
  const byAttachmentSha = new Map<string, string[]>();
  const pairs: Array<[string, string]> = [];
  for (const source of sources) {
    const exact = index.exact(source).flatMap(({ matches }) => matches);
    const shaMatches = sourceAttachments(source).flatMap(
      (file) => byAttachmentSha.get(file.sha256) ?? [],
    );
    const matches = new Set([
      ...(exact.length ? exact : index.fuzzy(source)),
      ...shaMatches,
    ]);
    for (const id of matches) pairs.push([id, source.id]);
    index.add(source.id, source);
    for (const file of sourceAttachments(source)) {
      const list = byAttachmentSha.get(file.sha256) ?? [];
      list.push(source.id);
      byAttachmentSha.set(file.sha256, list);
    }
  }
  return pairs;
}

export function mergeSourceRecords(target: SourceItem, duplicate: SourceItem) {
  for (const file of sourceAttachments(duplicate))
    appendAttachment(target, structuredClone(file));
  mergeMissingMetadata(target, duplicate);
  for (const key of [
    'year',
    'venue',
    'volume',
    'issue',
    'pages',
    'publisher',
    'abstract',
    'url',
  ] as const) {
    target[key] ??= duplicate[key];
    if (target[key] === undefined) delete target[key];
  }
  target.tags = sortedUniqueIds([...target.tags, ...duplicate.tags]);
  target.collectionIds = sortedUniqueIds([
    ...target.collectionIds,
    ...duplicate.collectionIds,
  ]);
  const readBy = sortedUniqueIds([
    ...(target.readBy ?? []),
    ...(duplicate.readBy ?? []),
  ]);
  if (readBy.length) target.readBy = readBy;
  const origins = sortedUniqueIds([
    ...(target.importOrigins ?? []),
    ...(duplicate.importOrigins ?? []),
  ]);
  if (origins.length) target.importOrigins = origins;
  const knownIds = new Set(target.highlights.map(({ id }) => id));
  const highlightIds = new Map<string, string>();
  for (const highlight of duplicate.highlights) {
    const id = knownIds.has(highlight.id) ? randomUUID() : highlight.id;
    knownIds.add(id);
    highlightIds.set(highlight.id, id);
    target.highlights.push({
      ...structuredClone(highlight),
      id,
      sourceId: target.id,
    });
  }
  target.updatedAt = now();
  return highlightIds;
}

export function sourceIdentityFingerprint(source: Partial<SourceItem>): string {
  return JSON.stringify({
    doi: extractDoi(source.doi ?? '')?.toLowerCase() ?? null,
    arxivId:
      extractArxivId(source.arxivId ?? '')
        ?.toLowerCase()
        .replace(/v\d+$/, '') ?? null,
    pmid: extractPmid(source.pmid ?? '') ?? null,
    pmcid: extractPmcid(source.pmcid ?? '') ?? null,
    isbn: extractIsbn(source.isbn ?? '') ?? null,
    title: normalizeTitle(source.title ?? ''),
    author: firstAuthorKey(source.authors) ?? null,
    year: source.year ?? null,
  });
}

export class SourceService {
  constructor(private readonly commands: ProjectCommands) {}

  async saveSourceEdit(
    project: OpenProject,
    draft: ProjectDraft,
    source: SourceItem,
  ) {
    this.commands.assertWritable(project);
    // Both manual edits and background PDF enrichment can change a key.
    const previous = draft.previousSources.get(source.id);
    if (previous && previous.citekey !== source.citekey) {
      return this.commitCitationChange(
        project,
        draft,
        source,
        previous,
        new Map(),
      );
    }
    await this.commands.commit(project, draft, [], {
      mutations: [
        {
          type: 'source:upserted',
          source: structuredClone(source),
        },
      ],
    });
  }

  private editHighlight<T>(
    sourceId: string,
    edit: (source: SourceItem) => T,
  ): Promise<T> {
    return this.commands.run(async () => {
      const project = this.commands.active();
      this.commands.assertWritable(project);
      const draft = new ProjectDraft(project);
      const source = draft.update(
        findById(project.data.sources, sourceId, 'Source'),
      );
      const result = edit(source);
      source.updatedAt = now();
      await this.saveSourceEdit(project, draft, source);
      return structuredClone(result);
    });
  }

  addHighlight(
    sourceId: string,
    input: HighlightInput,
    restore?: HighlightIdentity,
  ): Promise<SourceHighlight> {
    return this.editHighlight(sourceId, (source) => {
      if (
        restore &&
        (typeof restore.id !== 'string' ||
          !/^[\w-]+$/.test(restore.id) ||
          !Number.isFinite(Date.parse(restore.createdAt)) ||
          source.highlights.some(({ id }) => id === restore.id))
      ) {
        throw new Error('Could not restore the highlight identity.');
      }
      if (!restore) {
        if (!source.attachment) {
          throw new Error('Cannot create a highlight without an attachment.');
        }
        if (
          sourceAttachment(source, input.attachmentSha256)?.kind !==
          input.anchor.kind
        ) {
          throw new Error(
            'The attachment changed before the highlight was saved.',
          );
        }
      }
      const timestamp = now();
      const highlight: SourceHighlight = {
        ...input,
        id: restore?.id ?? randomUUID(),
        sourceId,
        createdAt: restore?.createdAt ?? timestamp,
        updatedAt: timestamp,
      };
      validateHighlight(highlight, source);
      source.highlights.push(highlight);
      return highlight;
    });
  }

  updateHighlight(
    sourceId: string,
    id: string,
    changes: HighlightUpdateFields,
  ): Promise<SourceHighlight> {
    return this.editHighlight(sourceId, (source) => {
      const highlight = findById(source.highlights, id, 'Highlight');
      const { text, annotation, section, color } = {
        ...highlight,
        ...changes,
      };
      Object.assign(highlight, {
        text,
        annotation,
        section,
        color,
        updatedAt: now(),
      });
      if (
        Object.hasOwn(changes, 'annotation') &&
        changes.annotation === undefined
      ) {
        delete highlight.annotation;
      }
      if (Object.hasOwn(changes, 'section') && changes.section === undefined) {
        delete highlight.section;
      }
      validateHighlight(highlight, source);
      return highlight;
    });
  }

  deleteHighlight(sourceId: string, id: string): Promise<void> {
    return this.editHighlight(sourceId, (source) => {
      findById(source.highlights, id, 'Highlight');
      source.highlights = source.highlights.filter((entry) => entry.id !== id);
    });
  }

  updateSource(id: string, changes: SourceUpdateFields): Promise<SourceItem> {
    return this.commands.run(async () => {
      const project = this.commands.active();
      this.commands.assertWritable(project);
      const draft = new ProjectDraft(project);
      const { data } = draft;
      const before = findById(data.sources, id, 'Source');
      const source = draft.update(before);
      applySourceFields(source, changes);
      if (changes.citekey !== undefined) {
        const citekey =
          typeof changes.citekey === 'string' ? changes.citekey.trim() : '';
        if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(citekey))
          throw new Error(
            'Citation key must start with a letter or number and contain only letters, numbers, periods, underscores, colons, or hyphens.',
          );
        if (
          data.sources.some(
            (item) => item.id !== id && item.citekey === citekey,
          )
        )
          throw new Error(`Citation key “${citekey}” is already in use.`);
        source.citekey = citekey;
      }
      validateSource(data, source);
      if (
        sourceIdentityFingerprint(before) !== sourceIdentityFingerprint(source)
      ) {
        this.commands.bumpSourceGeneration(data.meta.id, source.id);
      }
      await this.saveSourceEdit(project, draft, source);
      return structuredClone(source);
    });
  }

  setSourceRead(
    id: string,
    read: boolean,
    readerKey: string,
  ): Promise<SourceItem> {
    return this.commands.run(async () => {
      const project = this.commands.active();
      this.commands.assertWritable(project);
      const key = readerKey.trim();
      if (!key) throw new Error('Reader identity is required.');
      const draft = new ProjectDraft(project);
      const { data } = draft;
      const source = draft.update(findById(data.sources, id, 'Source'));
      const before = structuredClone(source);
      const current = source.readBy ?? [];
      const next = read
        ? sortedUniqueIds([...current, key])
        : current.filter((entry) => entry !== key);
      if (next.length) source.readBy = next;
      else delete source.readBy;
      if (isDeepStrictEqual(before.readBy, source.readBy)) {
        return structuredClone(source);
      }
      validateSource(data, source);
      await this.saveSourceEdit(project, draft, source);
      return structuredClone(source);
    });
  }

  localizeSourceReadBy(
    projectId: string,
    root: string,
    userId?: string,
  ): Promise<void> {
    return this.commands.run(async () => {
      const project = this.commands.current();
      if (
        !project ||
        project.data.meta.id !== projectId ||
        project.path !== root
      )
        return;
      const draft = new ProjectDraft(project);
      const { data } = draft;
      let changed = false;
      for (const original of data.sources) {
        if (!original.readBy?.length) continue;
        const source = original;
        const keepLocal =
          original.readBy.includes(LOCAL_READ_KEY) ||
          Boolean(userId && original.readBy.includes(userId));
        const next = keepLocal ? [LOCAL_READ_KEY] : undefined;
        if (!isDeepStrictEqual(source.readBy, next)) {
          const edited = draft.update(source);
          if (next) edited.readBy = next;
          else delete edited.readBy;
          changed = true;
        }
      }
      if (!changed) return;
      await this.commands.commit(project, draft);
    });
  }

  findDuplicates(): Promise<Array<[string, string]>> {
    return this.commands.run(async () =>
      findDuplicateSources(this.commands.active().data.sources),
    );
  }

  private async commitCitationChange(
    project: OpenProject,
    draft: ProjectDraft,
    target: SourceItem,
    duplicate: SourceItem,
    highlightIds: Map<string, string>,
  ) {
    const sources = new Map(
      project.data.sources.map((source) => [source.citekey, source]),
    );
    const notes = await planCitationNotes(
      project,
      target,
      duplicate,
      highlightIds,
      sources,
    );
    const typstFiles = await planMergedTypstFiles(
      project,
      duplicate.citekey,
      target.citekey,
    );
    const merging = target.id !== duplicate.id;
    if (merging) draft.delete(duplicate.id);
    for (const source of draft.data.sources) {
      for (const [index, highlight] of source.highlights.entries()) {
        if (!highlight.annotation?.includes(`@${duplicate.citekey}`)) continue;
        const annotation = rewriteAnnotation(highlight.annotation, sources, {
          kind: 'merge',
          from: duplicate.citekey,
          to: target.citekey,
        });
        if (annotation === highlight.annotation) continue;
        const edited = draft.update(source);
        edited.updatedAt = now();
        edited.highlights[index].annotation = annotation;
        edited.highlights[index].updatedAt = edited.updatedAt;
      }
    }
    const noteFileChanges = await Promise.all(
      notes.map(async (note) => ({
        path: await projectPath(project.path, note.path, 'notes'),
        content: note.content,
      })),
    );
    const typstFileChanges = await Promise.all(
      typstFiles.map(async (file) => ({
        path: await projectPath(project.path, file.path, 'typst'),
        content: file.content,
      })),
    );
    await this.commands.commit(
      project,
      draft,
      [
        ...noteFileChanges,
        ...typstFileChanges,
        ...(merging
          ? await unreferencedAttachmentFiles(project, draft.data, duplicate)
          : []),
      ],
      {
        mutations: [
          {
            ...(merging
              ? {
                  type: 'source:merged' as const,
                  targetId: target.id,
                  duplicateId: duplicate.id,
                }
              : {
                  type: 'source:citekeyChanged' as const,
                  sourceId: target.id,
                }),
            notes,
            typstFiles,
          },
        ],
      },
    );
    for (const note of notes)
      this.commands.notifyNote(project, note.path, note.content);
    if (typstFileChanges.length) {
      this.commands.typstFilesCreated(
        project,
        typstFileChanges.map(({ path }) => path),
      );
    }
  }

  mergeSources(targetId: string, duplicateId: string): Promise<SourceItem> {
    return this.commands.run(async () => {
      if (targetId === duplicateId)
        throw new Error('Choose two different sources.');
      const project = this.commands.active();
      this.commands.assertWritable(project);
      const draft = new ProjectDraft(project);
      const previous = findById(project.data.sources, targetId, 'Source');
      const target = draft.update(previous);
      const duplicate = findById(project.data.sources, duplicateId, 'Source');
      const highlightIds = mergeSourceRecords(target, duplicate);
      await this.commitCitationChange(
        project,
        draft,
        target,
        duplicate,
        highlightIds,
      );
      this.commands.bumpSourceGeneration(project.data.meta.id, targetId);
      this.commands.bumpSourceGeneration(project.data.meta.id, duplicateId);
      return structuredClone(target);
    });
  }

  bulk(
    projectId: string,
    action: LibraryAction,
    reader?: string,
  ): Promise<number> {
    return this.commands.run(async () => {
      const project = this.commands.active();
      this.commands.assertWritable(project);
      if (project.data.meta.id !== projectId)
        throw new Error('The active project changed.');
      const draft = new ProjectDraft(project);
      const { data } = draft;
      if (action.kind === 'saveFilter' || action.kind === 'deleteFilter') {
        const id = action.kind === 'saveFilter' ? action.filter.id : action.id;
        const saved = (data.smartCollections ?? []).filter(
          (item) => item.id !== id,
        );
        if (action.kind === 'saveFilter') {
          if (!isSmartCollection(action.filter))
            throw new Error('Complete all filter rules.');
          saved.push(action.filter);
        }
        data.smartCollections = saved.sort((a, b) =>
          a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
        );
        await this.commands.commit(project, draft);
        return 1;
      }
      const ids = action.kind === 'renameTag' ? null : new Set(action.ids);
      const selected = data.sources.filter((source) =>
        action.kind === 'renameTag'
          ? source.tags.includes(action.tag)
          : ids?.has(source.id),
      );
      if (ids && selected.length !== ids.size)
        throw new Error('The selection changed. Select the sources again.');
      if (action.kind === 'delete') {
        draft.deleteMany(selected);
        const files = await unreferencedAttachmentFiles(
          project,
          data,
          selected,
        );
        for (const { id } of selected)
          this.commands.bumpSourceGeneration(projectId, id);
        await this.commands.commit(project, draft, files, {
          mutations: selected.map(({ id }) => ({
            type: 'source:deleted',
            sourceId: id,
          })),
        });
        return selected.length;
      }
      if (
        action.kind === 'read' &&
        (!reader?.trim() || typeof action.read !== 'boolean')
      )
        throw new Error('Invalid read state or reader.');
      if (action.kind === 'collection')
        findById(data.collections, action.value, 'Collection');
      if (action.kind === 'renameTag' && action.replacement !== null) {
        const replacement = requiredName(action.replacement);
        for (const filter of data.smartCollections ?? [])
          for (const rule of filter.rules) {
            if (rule.field === 'tag' && rule.value === action.tag)
              rule.value = replacement;
          }
      }
      for (const source of selected) {
        const key =
          action.kind === 'read'
            ? 'readBy'
            : action.kind === 'collection'
              ? 'collectionIds'
              : 'tags';
        const current = source[key] ?? [];
        const next = new Set(current);
        if (action.kind === 'renameTag') {
          next.delete(action.tag);
          if (action.replacement !== null)
            next.add(requiredName(action.replacement));
        } else {
          const value =
            action.kind === 'read'
              ? requiredName(reader ?? '')
              : requiredName(action.value);
          if (action.kind === 'read' ? !action.read : action.remove)
            next.delete(value);
          else next.add(value);
        }
        if (
          next.size === current.length &&
          current.every((value) => next.has(value))
        )
          continue;
        const edited = draft.update(source);
        if (key === 'readBy' && !next.size) delete edited.readBy;
        else edited[key] = [...next];
        edited.updatedAt = now();
        validateSource(data, edited);
      }
      await this.commands.commit(project, draft, [], {
        mutations: [...draft.upserts.values()].map((source) => ({
          type: 'source:upserted',
          source,
        })),
      });
      return draft.upserts.size;
    });
  }

  deleteSource(id: string): Promise<void> {
    return this.commands.run(async () => {
      const project = this.commands.active();
      this.commands.assertWritable(project);
      const draft = new ProjectDraft(project);
      const { data } = draft;
      const source = draft.update(findById(data.sources, id, 'Source'));
      this.commands.bumpSourceGeneration(data.meta.id, source.id);
      draft.delete(id);
      const removedAttachments = await unreferencedAttachmentFiles(
        project,
        data,
        source,
      );
      await this.commands.commit(project, draft, removedAttachments, {
        mutations: [
          {
            type: 'source:deleted',
            sourceId: id,
          },
        ],
      });
    });
  }
}
