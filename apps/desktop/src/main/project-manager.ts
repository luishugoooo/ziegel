import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
} from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  type Collection,
  type ConnectorImportPayload,
  type ConnectorStatusResponse,
  createSourceNoteTemplate,
  generateBibtex,
  generateCitekey,
  type NoteSummary,
  type PdfHighlight,
  type ProjectData,
  type ProjectRegistryEntry,
  removeHighlightFromMarkdown,
  resolveIdentifierOrUrl,
  type SourceItem,
  type TypstFileSummary,
  upsertHighlightInMarkdown,
} from '@maple/shared';
import type {
  CollectionInput,
  HighlightInput,
  NoteUpdatedEvent,
  ProjectSnapshot,
  ProjectUpdatedEvent,
  SourceFields,
  SourceInput,
} from '../shared/ipc';
import {
  atomicWrite,
  commitFiles,
  type FileChange,
  fileInfo,
  isMissing,
  projectPath,
  sibling,
} from './project-files';

const projectFile = '.maple/project.json';
const starterTypst = `#set page(paper: "a4", margin: 2.5cm)
#set text(size: 11pt)
#set par(justify: true)
#set heading(numbering: "1.")

#align(center)[
  #text(size: 20pt, weight: "bold")[Paper Title] \\
  Author Name
]

= Abstract
Summarize the research question, method, and main findings.

= Introduction

= Methods

= Results

= Discussion

#bibliography("../references.bib")
`;

interface OpenProject {
  path: string;
  data: ProjectData;
}

interface ProjectManagerOptions {
  registryDir: string;
  onProjectUpdated?: (event: ProjectUpdatedEvent) => void;
  onNoteUpdated?: (event: NoteUpdatedEvent) => void;
}

const now = () => new Date().toISOString();
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

function requiredName(value: string): string {
  if (!value.trim()) throw new Error('A name is required.');
  return value.trim();
}

async function readIfPresent(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

function findById<T extends { id: string }>(
  items: T[],
  id: string,
  label: string,
): T {
  const item = items.find((entry) => entry.id === id);
  if (!item) throw new Error(`${label} not found.`);
  return item;
}

const editableSourceKeys = [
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
  'isbn',
  'url',
  'abstract',
  'tags',
  'collectionIds',
] as const satisfies readonly (keyof SourceFields)[];

function sourceFields(input: Partial<SourceFields>): Partial<SourceFields> {
  return Object.fromEntries(
    editableSourceKeys
      .filter((key) => Object.hasOwn(input, key))
      .map((key) => [key, input[key]]),
  );
}

function applySourceFields(source: SourceItem, changes: Partial<SourceFields>) {
  Object.assign(source, sourceFields(changes));
  source.title = requiredName(source.title);
  source.updatedAt = now();
}

async function listFiles(
  root: string,
  directory: 'notes' | 'typst',
  prefix: string = directory,
): Promise<string[]> {
  const info = await fileInfo(join(root, prefix));
  if (!info?.isDirectory()) return [];
  const entries = await readdir(join(root, prefix), { withFileTypes: true });
  const extension = directory === 'notes' ? '.md' : '.typ';
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.maple-')) continue;
    const path = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...(await listFiles(root, directory, path)));
    } else if (
      entry.isFile() &&
      extname(entry.name).toLowerCase() === extension
    ) {
      files.push(path);
    }
  }
  return files.sort((left, right) => left.localeCompare(right));
}

function validateSource(project: ProjectData, source: SourceItem) {
  if (
    !Array.isArray(source.authors) ||
    !Array.isArray(source.tags) ||
    !Array.isArray(source.collectionIds)
  ) {
    throw new Error('Authors, tags, and collections must be arrays.');
  }
  for (const id of source.collectionIds)
    findById(project.collections, id, 'Collection');
  source.collectionIds = [...new Set(source.collectionIds)];
}

function validateHighlight(highlight: PdfHighlight) {
  if (!Number.isSafeInteger(highlight.page) || highlight.page < 1) {
    throw new Error('A highlight requires a positive page number.');
  }
  if (
    !Array.isArray(highlight.rects) ||
    highlight.rects.some(({ x, y, width, height }) =>
      [x, y, width, height].some(
        (value) => !Number.isFinite(value) || value < 0 || value > 1,
      ),
    )
  )
    throw new Error('Highlight rectangles must use normalized coordinates.');
}

async function stagePdf(
  destination: string,
  input: Pick<SourceInput, 'localPdfPath' | 'pdfUrl'>,
) {
  const temporary = sibling(destination);
  try {
    await mkdir(dirname(destination), { recursive: true });
    if (input.localPdfPath) {
      await copyFile(input.localPdfPath, temporary);
    } else if (input.pdfUrl) {
      const url = new URL(input.pdfUrl);
      if (url.protocol !== 'https:' && url.protocol !== 'http:')
        throw new Error('A PDF URL must use HTTP or HTTPS.');
      const response = await fetch(url, {
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok || !response.body)
        throw new Error(`PDF download failed (${response.status}).`);
      await pipeline(
        response.body,
        createWriteStream(temporary, { flags: 'wx' }),
      );
    }
    return temporary;
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export class ProjectManager {
  private active?: OpenProject;
  private queue = Promise.resolve();
  private readonly registryPath: string;

  constructor(private readonly options: ProjectManagerOptions) {
    this.registryPath = join(options.registryDir, 'recent-projects.json');
  }

  private run<T>(operation: () => Promise<T> | T): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private requireActive(): OpenProject {
    if (!this.active) throw new Error('Open a project first.');
    return this.active;
  }

  private async registry(): Promise<ProjectRegistryEntry[]> {
    const stored = await readIfPresent(this.registryPath);
    return stored === undefined ? [] : JSON.parse(stored);
  }

  private async load(path: string): Promise<OpenProject> {
    const root = await realpath(path);
    const data: ProjectData = JSON.parse(
      await readFile(await projectPath(root, projectFile), 'utf8'),
    );
    if (
      !data.meta?.id ||
      !Array.isArray(data.collections) ||
      !Array.isArray(data.sources)
    ) {
      throw new Error('Invalid Maple project.');
    }
    return { path: root, data };
  }

  private async registryWithProject(
    path: string,
    { id, name }: ProjectData['meta'],
  ) {
    const entries = await this.registry();
    return json([
      { id, name, path, lastOpenedAt: now() },
      ...entries.filter((entry) => entry.id !== id && entry.path !== path),
    ]);
  }

  private async noteSummary(
    project: OpenProject,
    path: string,
    content?: string,
  ): Promise<NoteSummary> {
    const absolute = await projectPath(project.path, path, 'notes');
    const info = await fileInfo(absolute);
    if (!info) throw new Error(`Note not found: ${path}`);
    const name = basename(path, extname(path));
    const text = content ?? (await readFile(absolute, 'utf8'));
    return {
      path,
      name,
      title: /^#[ \t]+(.+)$/m.exec(text)?.[1].trim() ?? name,
      sourceId: project.data.sources.find((source) => source.notePath === path)
        ?.id,
      updatedAt: info.mtime.toISOString(),
    };
  }

  private async typstSummary(
    project: OpenProject,
    path: string,
  ): Promise<TypstFileSummary> {
    const info = await fileInfo(await projectPath(project.path, path, 'typst'));
    if (!info) throw new Error(`Typst file not found: ${path}`);
    return {
      path,
      name: basename(path, extname(path)),
      updatedAt: info.mtime.toISOString(),
    };
  }

  private async snapshot(project: OpenProject): Promise<ProjectSnapshot> {
    const [notes, typstFiles] = await Promise.all([
      listFiles(project.path, 'notes').then((paths) =>
        Promise.all(paths.map((path) => this.noteSummary(project, path))),
      ),
      listFiles(project.path, 'typst').then((paths) =>
        Promise.all(paths.map((path) => this.typstSummary(project, path))),
      ),
    ]);
    return {
      project: structuredClone(project.data),
      path: project.path,
      notes,
      typstFiles,
    };
  }

  private notifyProject(
    project: OpenProject | undefined,
    snapshot: ProjectSnapshot | null,
  ) {
    this.options.onProjectUpdated?.({
      projectId: project?.data.meta.id ?? null,
      activeProjectId: this.active?.data.meta.id ?? null,
      snapshot,
    });
  }

  private notifyNote(
    project: OpenProject,
    path: string,
    content: string | null,
  ) {
    this.options.onNoteUpdated?.({
      projectId: project.data.meta.id,
      path,
      content,
    });
  }

  private async save(
    project: OpenProject,
    data: ProjectData,
    files: FileChange[] = [],
    sourcesChanged = false,
  ) {
    data.meta.updatedAt = now();
    const metadata = await projectPath(project.path, projectFile);
    if (sourcesChanged)
      files.push({
        path: await projectPath(project.path, 'references.bib'),
        content: generateBibtex(data.sources),
      });
    await commitFiles([...files, { path: metadata, content: json(data) }]);
    project.data = data;
    if (this.options.onProjectUpdated)
      this.notifyProject(project, await this.snapshot(project));
  }

  createProject(path: string, name: string): Promise<ProjectSnapshot> {
    return this.run(async () => {
      const projectName = requiredName(name);
      const location = resolve(path);
      await mkdir(location, { recursive: true });
      const root = await realpath(location);
      if (await fileInfo(await projectPath(root, projectFile)))
        throw new Error('A Maple project already exists in this folder.');
      const createdAt = now();
      const project = {
        path: root,
        data: {
          meta: {
            id: randomUUID(),
            name: projectName,
            createdAt,
            updatedAt: createdAt,
            version: 1,
          },
          collections: [],
          sources: [],
        },
      };
      const paths = await Promise.all([
        projectPath(root, 'references.bib'),
        projectPath(root, 'typst/main.typ', 'typst'),
        projectPath(root, projectFile),
        projectPath(root, 'sources/.maple-init'),
        projectPath(root, 'notes/.maple-init'),
      ]);
      const [bib, starter, metadata, sources, notes] = paths;
      if ((await fileInfo(bib)) || (await fileInfo(starter))) {
        throw new Error(
          'The folder already contains references.bib or typst/main.typ.',
        );
      }
      await Promise.all([
        mkdir(dirname(sources), { recursive: true }),
        mkdir(dirname(notes), { recursive: true }),
      ]);
      await commitFiles([
        { path: bib, content: generateBibtex([]) },
        { path: starter, content: starterTypst },
        { path: metadata, content: json(project.data) },
        {
          path: this.registryPath,
          content: await this.registryWithProject(root, project.data.meta),
        },
      ]);
      return this.activate(project, false);
    });
  }

  private async activate(project: OpenProject, remember = true) {
    const snapshot = await this.snapshot(project);
    if (remember) {
      await atomicWrite(
        this.registryPath,
        await this.registryWithProject(project.path, project.data.meta),
      );
    }
    this.active = project;
    this.notifyProject(project, snapshot);
    return snapshot;
  }

  openProject(path: string): Promise<ProjectSnapshot> {
    return this.run(async () => this.activate(await this.load(path)));
  }

  openRecent(projectId: string): Promise<ProjectSnapshot> {
    return this.run(async () =>
      this.activate(await this.resolveProject(projectId)),
    );
  }

  private async resolveProject(projectId?: string): Promise<OpenProject> {
    if (!projectId || this.active?.data.meta.id === projectId)
      return this.requireActive();
    const entry = findById(await this.registry(), projectId, 'Recent project');
    const project = await this.load(entry.path);
    if (project.data.meta.id !== projectId)
      throw new Error('The project in this folder has changed.');
    return project;
  }

  getActiveProject(): Promise<ProjectSnapshot | null> {
    return this.run(() => (this.active ? this.snapshot(this.active) : null));
  }

  getActivePath(): Promise<string> {
    return this.run(() => this.requireActive().path);
  }

  listRecentProjects(): Promise<ProjectRegistryEntry[]> {
    return this.run(() => this.registry());
  }

  renameProject(name: string): Promise<ProjectSnapshot> {
    return this.run(async () => {
      const project = this.requireActive();
      const data = structuredClone(project.data);
      data.meta.name = requiredName(name);
      await this.save(project, data, [
        {
          path: this.registryPath,
          content: await this.registryWithProject(project.path, data.meta),
        },
      ]);
      return this.snapshot(project);
    });
  }

  closeProject(): Promise<void> {
    return this.run(() => {
      this.active = undefined;
      this.notifyProject(undefined, null);
    });
  }

  forgetProject(projectId: string): Promise<void> {
    return this.run(async () => {
      const entries = await this.registry();
      await atomicWrite(
        this.registryPath,
        json(entries.filter(({ id }) => id !== projectId)),
      );
    });
  }

  deleteProject(
    projectId: string,
    dispose: (path: string) => Promise<boolean>,
  ): Promise<void> {
    return this.run(async () => {
      const project = await this.resolveProject(projectId);
      const entries = (await this.registry()).filter(
        ({ id }) => id !== projectId,
      );
      if (!(await dispose(project.path))) return;
      if (this.active?.data.meta.id === projectId) {
        this.active = undefined;
        this.notifyProject(undefined, null);
      }
      await atomicWrite(this.registryPath, json(entries));
    });
  }

  getConnectorStatus(
    version: string,
    ok = true,
  ): Promise<ConnectorStatusResponse> {
    return this.run(async () => {
      const entries = await this.registry();
      const projects: ConnectorStatusResponse['projects'] = [];
      if (this.active) {
        const { path, data } = this.active;
        projects.push({
          id: data.meta.id,
          name: data.meta.name,
          path,
          collections: data.collections.map(({ id, name }) => ({ id, name })),
        });
      }
      for (const entry of entries) {
        if (entry.id === this.active?.data.meta.id) continue;
        const project = await this.load(entry.path).catch(() => undefined);
        if (project?.data.meta.id !== entry.id) continue;
        projects.push({
          id: entry.id,
          name: project.data.meta.name,
          path: project.path,
          collections: project.data.collections.map(({ id, name }) => ({
            id,
            name,
          })),
        });
      }
      return {
        ok,
        app: 'maple',
        version,
        activeProjectId: this.active?.data.meta.id,
        projects,
      };
    });
  }

  private validateParent(
    data: ProjectData,
    parentId?: string | null,
    childId?: string,
  ) {
    const visited = new Set(childId ? [childId] : []);
    while (parentId) {
      if (visited.has(parentId))
        throw new Error('A collection cannot contain itself.');
      visited.add(parentId);
      parentId = findById(
        data.collections,
        parentId,
        'Parent collection',
      ).parentId;
    }
  }

  addCollection(input: CollectionInput): Promise<Collection> {
    return this.run(async () => {
      const project = this.requireActive();
      const data = structuredClone(project.data);
      this.validateParent(data, input.parentId);
      const collection = {
        id: randomUUID(),
        name: requiredName(input.name),
        parentId: input.parentId,
        createdAt: now(),
      };
      data.collections.push(collection);
      await this.save(project, data);
      return structuredClone(collection);
    });
  }

  updateCollection(
    id: string,
    changes: Partial<CollectionInput>,
  ): Promise<Collection> {
    return this.run(async () => {
      const project = this.requireActive();
      const data = structuredClone(project.data);
      const collection = findById(data.collections, id, 'Collection');
      if (changes.name !== undefined)
        collection.name = requiredName(changes.name);
      if (changes.parentId !== undefined) {
        this.validateParent(data, changes.parentId, id);
        collection.parentId = changes.parentId;
      }
      await this.save(project, data);
      return structuredClone(collection);
    });
  }

  deleteCollection(id: string): Promise<void> {
    return this.run(async () => {
      const project = this.requireActive();
      const data = structuredClone(project.data);
      const collection = findById(data.collections, id, 'Collection');
      data.collections = data.collections.filter((entry) => entry.id !== id);
      for (const child of data.collections)
        if (child.parentId === id) child.parentId = collection.parentId;
      for (const source of data.sources) {
        if (source.collectionIds.includes(id)) {
          source.collectionIds = source.collectionIds.filter(
            (collectionId) => collectionId !== id,
          );
          source.updatedAt = now();
        }
      }
      await this.save(project, data, [], true);
    });
  }

  lookupMetadata(input: string) {
    return resolveIdentifierOrUrl(input);
  }

  addSource(input: SourceInput, projectId?: string): Promise<SourceItem> {
    return this.run(async () =>
      this.insertSource(await this.resolveProject(projectId), input),
    );
  }

  importSource(payload: ConnectorImportPayload): Promise<SourceItem> {
    const input = {
      ...sourceFields(payload.source),
      title: payload.source.title,
      pdfUrl: payload.pdfUrl,
    };
    if (payload.collectionId)
      input.collectionIds = [
        ...(payload.source.collectionIds ?? []),
        payload.collectionId,
      ];
    return this.addSource(input, payload.projectId);
  }

  private async insertSource(
    project: OpenProject,
    input: SourceInput,
  ): Promise<SourceItem> {
    const data = structuredClone(project.data);
    const source: SourceItem = {
      id: randomUUID(),
      citekey: '',
      type: 'misc',
      title: input.title,
      authors: [],
      tags: [],
      collectionIds: [],
      highlights: [],
      createdAt: now(),
      updatedAt: now(),
    };
    applySourceFields(source, input);
    validateSource(data, source);
    // Keep filenames bounded even when imported titles or author names are unusually long.
    source.citekey = generateCitekey(
      {
        ...source,
        title: source.title.slice(0, 80),
        authors: source.authors.slice(0, 1).map(({ first, last, literal }) => ({
          first,
          last: last.slice(0, 80),
          literal: literal?.slice(0, 80),
        })),
      },
      data.sources.map(({ citekey }) => citekey),
    );
    const note = `notes/${source.citekey}.md`;
    if (await fileInfo(await projectPath(project.path, note, 'notes')))
      source.notePath = note;
    data.sources.push(source);
    await this.saveSourceWithPdf(project, data, source, input);
    return structuredClone(source);
  }

  updateSource(
    id: string,
    changes: Partial<SourceFields>,
  ): Promise<SourceItem> {
    return this.run(async () => {
      const project = this.requireActive();
      const data = structuredClone(project.data);
      const source = findById(data.sources, id, 'Source');
      applySourceFields(source, changes);
      validateSource(data, source);
      await this.save(project, data, [], true);
      return structuredClone(source);
    });
  }

  private async removePdf(
    project: OpenProject,
    data: ProjectData,
    source: SourceItem,
  ): Promise<FileChange[]> {
    if (
      !source.pdfPath ||
      data.sources.some(
        (entry) => entry.id !== source.id && entry.pdfPath === source.pdfPath,
      )
    )
      return [];
    return [
      { path: await projectPath(project.path, source.pdfPath, 'sources') },
    ];
  }

  deleteSource(id: string): Promise<void> {
    return this.run(async () => {
      const project = this.requireActive();
      const data = structuredClone(project.data);
      const source = findById(data.sources, id, 'Source');
      data.sources = data.sources.filter((entry) => entry.id !== id);
      await this.save(
        project,
        data,
        await this.removePdf(project, data, source),
        true,
      );
    });
  }

  private async saveSourceWithPdf(
    project: OpenProject,
    data: ProjectData,
    source: SourceItem,
    input: Pick<SourceInput, 'localPdfPath' | 'pdfUrl'>,
  ) {
    if (!input.localPdfPath && !input.pdfUrl)
      return this.save(project, data, [], true);
    const previous = await this.removePdf(project, data, source);
    let relative = `sources/${source.citekey}.pdf`;
    let path = await projectPath(project.path, relative, 'sources');
    if ((await fileInfo(path)) && previous[0]?.path !== path) {
      relative = `sources/${source.citekey}-${source.id}.pdf`;
      path = await projectPath(project.path, relative, 'sources');
    }
    const staged = await stagePdf(path, input);
    try {
      source.pdfPath = relative;
      await this.save(
        project,
        data,
        [
          ...previous.filter((change) => change.path !== path),
          { path, staged },
        ],
        true,
      );
    } finally {
      await rm(staged, { force: true });
    }
  }

  attachPdf(id: string, localPdfPath: string): Promise<SourceItem> {
    return this.run(async () => {
      const project = this.requireActive();
      const data = structuredClone(project.data);
      const source = findById(data.sources, id, 'Source');
      source.updatedAt = now();
      await this.saveSourceWithPdf(project, data, source, { localPdfPath });
      return structuredClone(source);
    });
  }

  detachPdf(id: string): Promise<SourceItem> {
    return this.run(async () => {
      const project = this.requireActive();
      const data = structuredClone(project.data);
      const source = findById(data.sources, id, 'Source');
      const files = await this.removePdf(project, data, source);
      delete source.pdfPath;
      source.updatedAt = now();
      await this.save(project, data, files, true);
      return structuredClone(source);
    });
  }

  readPdf(id: string): Promise<Uint8Array | null> {
    return this.run(async () => {
      const project = this.requireActive();
      const source = findById(project.data.sources, id, 'Source');
      return source.pdfPath
        ? new Uint8Array(
            await readFile(
              await projectPath(project.path, source.pdfPath, 'sources'),
            ),
          )
        : null;
    });
  }

  ensureLinkedNote(
    sourceId: string,
  ): Promise<{ path: string; source: SourceItem }> {
    return this.run(async () => {
      const project = this.requireActive();
      const data = structuredClone(project.data);
      const source = findById(data.sources, sourceId, 'Source');
      const relative = source.notePath ?? `notes/${source.citekey}.md`;
      const path = await projectPath(project.path, relative, 'notes');
      const existing = await readIfPresent(path);
      if (existing !== undefined && source.notePath === relative)
        return { path: relative, source };

      const files: FileChange[] = [];
      let content: string | undefined;
      if (existing === undefined) {
        content = source.highlights.reduce(
          (markdown, highlight) =>
            upsertHighlightInMarkdown(markdown, source, highlight),
          createSourceNoteTemplate(source),
        );
        files.push({ path, content });
      }
      source.notePath = relative;
      source.updatedAt = now();
      await this.save(project, data, files);
      if (content !== undefined) this.notifyNote(project, relative, content);
      return { path: relative, source };
    });
  }

  private editHighlight<T>(
    sourceId: string,
    edit: (source: SourceItem) => {
      highlight: PdfHighlight;
      result: T;
      removed?: boolean;
    },
  ): Promise<T> {
    return this.run(async () => {
      const project = this.requireActive();
      const data = structuredClone(project.data);
      const source = findById(data.sources, sourceId, 'Source');
      const { highlight, result, removed } = edit(source);
      const relative = source.notePath ?? `notes/${source.citekey}.md`;
      const path = await projectPath(project.path, relative, 'notes');
      const previous = await readIfPresent(path);
      let content = previous ?? createSourceNoteTemplate(source);
      if (removed) content = removeHighlightFromMarkdown(content, highlight.id);
      else content = upsertHighlightInMarkdown(content, source, highlight);

      if (previous === undefined) {
        for (const entry of source.highlights) {
          if (entry.id !== highlight.id)
            content = upsertHighlightInMarkdown(content, source, entry);
        }
      }
      source.notePath = relative;
      source.updatedAt = now();
      await this.save(project, data, [{ path, content }]);
      this.notifyNote(project, relative, content);
      return structuredClone(result);
    });
  }

  addHighlight(sourceId: string, input: HighlightInput): Promise<PdfHighlight> {
    return this.editHighlight(sourceId, (source) => {
      const highlight = {
        ...input,
        id: randomUUID(),
        sourceId,
        createdAt: now(),
        updatedAt: now(),
      };
      validateHighlight(highlight);
      source.highlights.push(highlight);
      return { highlight, result: highlight };
    });
  }

  updateHighlight(
    sourceId: string,
    id: string,
    changes: Partial<HighlightInput>,
  ): Promise<PdfHighlight> {
    return this.editHighlight(sourceId, (source) => {
      const highlight = findById(source.highlights, id, 'Highlight');
      const { page, text, annotation, color, rects } = {
        ...highlight,
        ...changes,
      };
      Object.assign(highlight, {
        page,
        text,
        annotation,
        color,
        rects,
        updatedAt: now(),
      });
      validateHighlight(highlight);
      return { highlight, result: highlight };
    });
  }

  deleteHighlight(sourceId: string, id: string): Promise<void> {
    return this.editHighlight(sourceId, (source) => {
      const highlight = findById(source.highlights, id, 'Highlight');
      source.highlights = source.highlights.filter((entry) => entry.id !== id);
      return { highlight, result: undefined, removed: true };
    });
  }

  listNotes(): Promise<NoteSummary[]> {
    return this.run(async () => {
      const project = this.requireActive();
      return Promise.all(
        (await listFiles(project.path, 'notes')).map((path) =>
          this.noteSummary(project, path),
        ),
      );
    });
  }

  listTypstFiles(): Promise<TypstFileSummary[]> {
    return this.run(async () => {
      const project = this.requireActive();
      return Promise.all(
        (await listFiles(project.path, 'typst')).map((path) =>
          this.typstSummary(project, path),
        ),
      );
    });
  }

  private readDocument(path: string, kind: 'notes' | 'typst'): Promise<string> {
    return this.run(async () =>
      readFile(
        await projectPath(this.requireActive().path, path, kind),
        'utf8',
      ),
    );
  }

  readNote(path: string) {
    return this.readDocument(path, 'notes');
  }

  readTypstFile(path: string) {
    return this.readDocument(path, 'typst');
  }

  private async writeDocument(
    project: OpenProject,
    kind: 'notes' | 'typst',
    path: string,
    content: string,
    create: boolean,
  ) {
    const absolute = await projectPath(project.path, path, kind);
    const exists = Boolean(await fileInfo(absolute));
    if (create === exists)
      throw new Error(
        create ? `File already exists: ${path}` : `File not found: ${path}`,
      );
    const data = structuredClone(project.data);
    if (kind === 'notes') {
      const source = data.sources.find(
        (entry) => !entry.notePath && `notes/${entry.citekey}.md` === path,
      );
      if (source) source.notePath = path;
    }
    await this.save(project, data, [{ path: absolute, content }]);
    if (kind === 'notes') this.notifyNote(project, path, content);
  }

  private writeNoteFile(
    path: string,
    content: string,
    create: boolean,
  ): Promise<NoteSummary> {
    return this.run(async () => {
      const project = this.requireActive();
      await this.writeDocument(project, 'notes', path, content, create);
      return this.noteSummary(project, path, content);
    });
  }

  createNote(path: string, content = '') {
    return this.writeNoteFile(path, content, true);
  }

  writeNote(path: string, content: string) {
    return this.writeNoteFile(path, content, false);
  }

  private writeTypst(
    path: string,
    content: string,
    create: boolean,
  ): Promise<TypstFileSummary> {
    return this.run(async () => {
      const project = this.requireActive();
      await this.writeDocument(project, 'typst', path, content, create);
      return this.typstSummary(project, path);
    });
  }

  createTypstFile(path: string, content = '') {
    return this.writeTypst(path, content, true);
  }

  writeTypstFile(path: string, content: string) {
    return this.writeTypst(path, content, false);
  }

  private async moveDocument(
    project: OpenProject,
    kind: 'notes' | 'typst',
    path: string,
    newPath?: string,
  ) {
    const absolute = await projectPath(project.path, path, kind);
    if (!(await fileInfo(absolute))) throw new Error(`File not found: ${path}`);
    const files: FileChange[] = [{ path: absolute }];
    let content: string | undefined;
    if (newPath !== undefined) {
      const destination = await projectPath(project.path, newPath, kind);
      if (await fileInfo(destination))
        throw new Error(`File already exists: ${newPath}`);
      content = await readFile(absolute, 'utf8');
      files.push({ path: destination, content });
    }
    const data = structuredClone(project.data);
    if (kind === 'notes') {
      for (const source of data.sources) {
        if (source.notePath === path) source.notePath = newPath;
      }
    }
    await this.save(project, data, files);
    if (kind === 'notes') {
      this.notifyNote(project, path, null);
      if (newPath !== undefined && content !== undefined)
        this.notifyNote(project, newPath, content);
    }
  }

  renameNote(path: string, newPath: string): Promise<NoteSummary> {
    return this.run(async () => {
      const project = this.requireActive();
      await this.moveDocument(project, 'notes', path, newPath);
      return this.noteSummary(project, newPath);
    });
  }

  deleteNote(path: string): Promise<void> {
    return this.run(() =>
      this.moveDocument(this.requireActive(), 'notes', path),
    );
  }

  renameTypstFile(path: string, newPath: string): Promise<TypstFileSummary> {
    return this.run(async () => {
      const project = this.requireActive();
      await this.moveDocument(project, 'typst', path, newPath);
      return this.typstSummary(project, newPath);
    });
  }

  deleteTypstFile(path: string): Promise<void> {
    return this.run(() =>
      this.moveDocument(this.requireActive(), 'typst', path),
    );
  }
}
