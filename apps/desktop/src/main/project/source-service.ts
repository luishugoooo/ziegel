import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  extractArxivId,
  extractDoi,
  extractIsbn,
  extractPmcid,
  extractPmid,
  firstAuthorKey,
  generateCitekey,
  isValidSourceHighlight,
  LOCAL_READ_KEY,
  normalizeTitle,
  type ProjectData,
  type SourceHighlight,
  type SourceItem,
  WorkMatcherIndex,
} from '@ziegel/shared';
import { rewriteAnnotation } from '../../shared/annotation-references';
import type {
  HighlightIdentity,
  HighlightInput,
  HighlightUpdateFields,
  SourceFields,
  SourceUpdateFields,
} from '../../shared/ipc';
import { projectPath } from '../project-files';
import { removeAttachment } from './attachment-store';
import { planMergedNotes } from './note-service';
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
    const shaMatches = source.attachment?.sha256
      ? (byAttachmentSha.get(source.attachment.sha256) ?? [])
      : [];
    const matches = new Set([
      ...(exact.length ? exact : index.fuzzy(source)),
      ...shaMatches,
    ]);
    for (const id of matches) pairs.push([id, source.id]);
    index.add(source.id, source);
    if (source.attachment?.sha256) {
      const list = byAttachmentSha.get(source.attachment.sha256) ?? [];
      list.push(source.id);
      byAttachmentSha.set(source.attachment.sha256, list);
    }
  }
  return pairs;
}

export function mergeSourceRecords(target: SourceItem, duplicate: SourceItem) {
  if (
    target.attachment &&
    duplicate.attachment &&
    target.attachment.sha256 !== duplicate.attachment.sha256
  ) {
    const targetSha = target.attachment.sha256;
    const stranded = duplicate.highlights.some(
      (highlight) =>
        !highlight.attachmentSha256 || highlight.attachmentSha256 !== targetSha,
    );
    if (stranded) {
      throw new Error(
        'Cannot merge sources with different attached files while the duplicate source has highlights. Remove those highlights first or merge in the opposite direction.',
      );
    }
  }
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
  if (!target.attachment && duplicate.attachment)
    target.attachment = structuredClone(duplicate.attachment);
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
          source.attachment.sha256 !== input.attachmentSha256 ||
          source.attachment.kind !== input.anchor.kind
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
      const source = draft.update(findById(data.sources, id, 'Source'));
      const before = structuredClone(source);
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
      const notes = await planMergedNotes(
        project,
        target,
        duplicate,
        highlightIds,
      );
      const typstFiles = await planMergedTypstFiles(
        project,
        duplicate.citekey,
        target.citekey,
      );
      draft.delete(duplicateId);
      const sources = new Map(
        project.data.sources.map((source) => [source.citekey, source]),
      );
      for (const source of draft.data.sources) {
        for (const [index, highlight] of source.highlights.entries()) {
          if (!highlight.annotation?.includes(`@${duplicate.citekey}`))
            continue;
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
        [...noteFileChanges, ...typstFileChanges],
        {
          mutations: [
            {
              type: 'source:merged',
              targetId,
              duplicateId,
              notes,
              typstFiles,
            },
          ],
        },
      );
      this.commands.bumpSourceGeneration(project.data.meta.id, targetId);
      this.commands.bumpSourceGeneration(project.data.meta.id, duplicateId);
      for (const note of notes)
        this.commands.notifyNote(project, note.path, note.content);
      if (typstFileChanges.length) {
        this.commands.typstFilesCreated(
          project,
          typstFileChanges.map(({ path }) => path),
        );
      }
      return structuredClone(target);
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
      const removedAttachments = await removeAttachment(project, data, source);
      const removedAttachmentPath = removedAttachments.length
        ? source.attachment?.path
        : undefined;
      await this.commands.commit(project, draft, removedAttachments, {
        mutations: [
          {
            type: 'source:deleted',
            sourceId: id,
            removedAttachmentPath,
          },
        ],
      });
    });
  }
}
