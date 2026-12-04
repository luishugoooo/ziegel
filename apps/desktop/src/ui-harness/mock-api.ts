import {
  type AttachmentImportResult,
  attachmentExtensionForKind,
  attachmentKindForFilePath,
  buildCitationGraph,
  buildVisualCitationGraph,
  type CitationEnrichmentCache,
  type Collection,
  collectVisualCitationContexts,
  createEmptyEnrichmentCache,
  createSourceNoteTemplate,
  detectDuplicateOrPreprint,
  generateBibtex,
  generateCitekey,
  type HighlightInsertionOrder,
  type ImportedReferenceEntry,
  isBookCompatibleIsbnMatch,
  type ProjectRegistryEntry,
  parseBibtex,
  parseCslJson,
  parseRis,
  removeHighlightFromMarkdown,
  type SemanticPdfIndex,
  SemanticSearchIndex,
  type SourceHighlight,
  type SourceItem,
  shouldSyncHighlightToNote,
  sourceIdentifiers,
  syncSourceNoteMetadata,
  type TypstDiagnostic,
  type TypstEntryKind,
  type TypstFileSummary,
  upsertHighlightInMarkdown,
} from '@ziegel/shared';
import type {
  CitationEnrichmentStatusEvent,
  EmbeddingsAvailability,
  ImportProgressEvent,
  NoscoAvailability,
  NoscoSettings,
  NoteUpdatedEvent,
  PdfFetchStatusEvent,
  ProjectSnapshot,
  ProjectUpdatedEvent,
  ReaderManifest,
  ReaderSectionContent,
  ReferenceFileImportSummary,
  SemanticIndexUpdatedEvent,
  SemanticVectorSearchHit,
  SourceUpgradedEvent,
  SpellcheckState,
  ToolchainId,
  ToolchainInstallResultMap,
  ToolchainProgressEvent,
  TypstDiagnosticsEvent,
  TypstImportItem,
  TypstMoveResult,
  TypstPreviewStatusEvent,
  TypstShowDocumentEvent,
  ZiegelApi,
  ZoteroDetectionResult,
  ZoteroImportSummary,
  ZoteroLibraryInspection,
} from '../shared/ipc';
import { DEFAULT_HIGHLIGHT_INSERTION_ORDER } from '../shared/ipc';
import { renameLeadingNoteHeading } from '../shared/note-heading';
import { noteIdentityHeader, withNoteIdentity } from '../shared/note-links';
import {
  buildNoteSummaries,
  buildProjectSnapshot,
  buildTypstSummaries,
  createScenarioSeed,
  type HarnessScenarioName,
  isHarnessScenarioName,
  type ScenarioLayoutSeed,
  type ScenarioProjectState,
  typstExtension,
} from './fixtures';
import { SAMPLE_PDF_PRIMARY } from './sample-pdf';

export interface SavedLogEntry {
  kind: 'note' | 'typst';
  path: string;
  content: string;
  at: number;
}

export interface ExternalLinkEntry {
  url: string;
  at: number;
}

export interface LspCallEntry {
  method: string;
  path: string;
  args?: unknown;
  at: number;
}

export interface FailureRule {
  message: string;
  once: boolean;
}

export interface ZiegelHarnessController {
  readonly scenario: HarnessScenarioName;
  loadScenario(name: HarnessScenarioName): void;
  setLatency(ms: number): void;
  fail(
    operation: string,
    messageOrDisable: string | false,
    options?: { once?: boolean },
  ): void;
  clearFailures(): void;
  emit: {
    diagnostics(path: string, diagnostics: TypstDiagnostic[]): void;
    previewStatus(
      path: string,
      status: TypstPreviewStatusEvent['status'],
      message?: string,
    ): void;
    showDocument(path: string, line: number, column?: number): void;
    projectUpdated(snapshot?: ProjectSnapshot | null): void;
    noteUpdated(path: string, content: string | null): void;
    toolchainProgress(event: ToolchainProgressEvent): void;
    semanticIndexUpdated(
      sourceId: string,
      index: SemanticPdfIndex | null,
    ): void;
    embeddingsStatusUpdated(status: EmbeddingsAvailability): void;
    sourceUpgraded(source: SourceItem, provider?: string): void;
    importProgress(event: ImportProgressEvent): void;
  };
  logs: {
    savedLog: SavedLogEntry[];
    externalLinks: ExternalLinkEntry[];
    lspCalls: LspCallEntry[];
    clear(): void;
  };
  getState(): {
    scenario: HarnessScenarioName;
    latencyMs: number;
    activeProjectId: string | null;
    snapshot: ProjectSnapshot | null;
    notes: Record<string, string>;
    typst: Record<string, string>;
    failures: Record<string, FailureRule>;
  };
}

declare global {
  interface Window {
    __ziegelHarness?: ZiegelHarnessController;
  }
}

interface ListenerRegistry {
  projectUpdated: Set<(event: ProjectUpdatedEvent) => void>;
  noteUpdated: Set<(event: NoteUpdatedEvent) => void>;
  semanticIndexUpdated: Set<(event: SemanticIndexUpdatedEvent) => void>;
  noscoAvailabilityUpdated: Set<(event: NoscoAvailability) => void>;
  citationEnrichmentUpdated: Set<
    (event: CitationEnrichmentStatusEvent) => void
  >;
  embeddingsStatusUpdated: Set<(event: EmbeddingsAvailability) => void>;
  sourceUpgraded: Set<(event: SourceUpgradedEvent) => void>;
  pdfFetchStatus: Set<(event: PdfFetchStatusEvent) => void>;
  toolchainProgress: Set<(event: ToolchainProgressEvent) => void>;
  typstDiagnostics: Set<(event: TypstDiagnosticsEvent) => void>;
  typstShowDocument: Set<(event: TypstShowDocumentEvent) => void>;
  typstPreviewStatus: Set<(event: TypstPreviewStatusEvent) => void>;
  spellcheckUpdated: Set<(event: SpellcheckState) => void>;
  importProgress: Set<(event: ImportProgressEvent) => void>;
}

function mockHash(id: string): string {
  return Array.from(new TextEncoder().encode(id), (byte) =>
    byte.toString(16).padStart(2, '0'),
  )
    .join('')
    .padEnd(64, '0')
    .slice(0, 64);
}

const sampleChapters = [
  {
    title: 'Reading with Field Notes',
    paragraphs: [
      [
        'A reading note begins with a question. ',
        'What does the author notice?',
        ' Return to that question when deciding which passages to keep.',
      ],
      [
        'Follow a thread across chapters, and leave enough context to recognize it later.',
      ],
    ],
  },
  {
    title: 'Returning to a Passage',
    paragraphs: [
      [
        'A useful annotation records where your interpretation changed. ',
        'What does the author notice?',
        ' Compare this passage with the opening chapter.',
      ],
    ],
  },
];

const sampleSnapshot = {
  title: 'Writing in the Margins',
  paragraphs: [
    [
      'A marginal note connects a passage to a question. ',
      'Name the connection',
      ' while the details are fresh.',
    ],
    [
      'When you revisit the passage, read it next to the note and see whether the two still belong together.',
    ],
    [
      'Long-form web essays often bury their core claim several screens below the introduction. Archiving a clean reader view removes visual clutter and keeps typography consistent across paper, sepia, and night themes.',
    ],
    [
      'Good annotation tools stay out of the way while you drag across a sentence, then appear right where your selection ends so you can highlight, comment, copy, or grab a citation without losing your place on the page.',
    ],
  ],
};

function mockReaderSections(source: SourceItem): ReaderSectionContent[] {
  const attachment = source.attachment;
  if (!attachment || attachment.kind === 'pdf') return [];
  const epub = attachment.kind === 'epub';
  return (epub ? sampleChapters : [sampleSnapshot]).map(
    ({ title, paragraphs }, sectionIndex) => {
      const href = epub
        ? `text/chapter-${sectionIndex + 1}.xhtml`
        : attachment.path;
      const next =
        epub && sectionIndex === 0
          ? '<p><a data-ziegel-epub-section="1" data-ziegel-fragment="heading">Continue to the next chapter</a></p>'
          : '';
      const bodyMarkup = epub
        ? `<h1 id="heading">${title}</h1>${paragraphs
            .map(
              ([before, emphasis, after]) =>
                `<p>${before}${emphasis ? `<em>${emphasis}</em>${after}` : ''}</p>`,
            )
            .join('')}${next}`
        : `<header class="ziegel-article-header"><p class="ziegel-article-kicker">example.org</p><h1 id="heading">${title}</h1><p class="ziegel-article-meta">November 27, 2026</p></header><main class="ziegel-article-body">${paragraphs
            .map(
              ([before, emphasis, after]) =>
                `<p>${before}${emphasis ? `<em>${emphasis}</em>${after}` : ''}</p>`,
            )
            .join('')}</main>`;
      return {
        attachmentSha256: attachment.sha256,
        sectionIndex,
        href,
        title,
        html: `<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body${epub ? '' : ' class="ziegel-article"'}>${bodyMarkup}</body></html>`,
        canonicalText: [
          ...(epub ? [] : ['example.org']),
          title,
          ...(epub ? [] : ['November 27, 2026']),
          ...paragraphs.map((parts) => parts.join('')),
          ...(next ? ['Continue to the next chapter'] : []),
        ].join('\n'),
      };
    },
  );
}

function subscribeTo<T>(
  set: Set<(event: T) => void>,
  listener: (event: T) => void,
): () => void {
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}

function seedLayoutStorage(
  projectId: string | null,
  layout: ScenarioLayoutSeed | undefined,
  force: boolean,
): void {
  if (!projectId || !layout) return;
  try {
    const key = `ziegel:workspace:v2:${projectId}`;
    if (!force && localStorage.getItem(key)) return;
    localStorage.setItem(key, JSON.stringify(layout));
  } catch {
    // Ignore storage errors in restricted browser contexts.
  }
}

export interface InstallHarnessOptions {
  scenario?: HarnessScenarioName;
  latencyMs?: number;
  forceLayout?: boolean;
}

export function createZiegelHarness(options: InstallHarnessOptions = {}): {
  api: ZiegelApi;
  controller: ZiegelHarnessController;
} {
  let scenarioName: HarnessScenarioName = options.scenario ?? 'default';
  let seed = createScenarioSeed(scenarioName);
  let latencyMs = options.latencyMs ?? 20;
  let idCounter = 1;
  let previewTaskCounter = 1;
  const noteImages = new WeakMap<
    ScenarioProjectState,
    Map<string, Uint8Array>
  >();

  function noteImageMap(project: ScenarioProjectState) {
    let images = noteImages.get(project);
    if (!images) {
      images = new Map();
      noteImages.set(project, images);
    }
    return images;
  }

  let projectsDirCustom: string | undefined;
  let startupBehavior: 'reopen' | 'welcome' = 'reopen';
  const projectsDirDefault = '/harness/projects';
  let noscoSettings: NoscoSettings = {
    noscoSource: seed.setupState.nosco?.source ?? 'managed',
  };
  let noscoAvailability: NoscoAvailability = seed.setupState.nosco ?? {
    available: true,
    binaryFound: true,
    modelsFound: true,
    version: '0.4.0-harness',
    binaryPath: '/harness/bin/nosco',
    modelsPath: '/harness/models/nosco',
    modelMode: 'full',
    source: 'managed',
    canInspect: true,
  };
  let setupCompleted = seed.setupState.completed;
  let embeddingsAvailability: EmbeddingsAvailability = {
    available: false,
    installed: false,
    enabled: false,
    binaryFound: false,
    modelFound: false,
    managed: true,
    runtimeVersion: 'b12655',
    modelId: 'embeddinggemma-2-Q8_0',
    hardware: {
      supported: true,
      meetsFloor: true,
      platform: 'linux/x64',
      totalMemoryBytes: 16 * 1024 ** 3,
      cpuCores: 8,
      hasSimd: true,
      toolsDiskFreeBytes: 20 * 1024 ** 3,
      projectDiskFreeBytes: 20 * 1024 ** 3,
      downloadBytes: 333_152_354,
      reasons: [],
    },
    indexing: {
      state: 'idle',
      indexedSources: 0,
      totalSources: 0,
      indexedPassages: 0,
    },
  };
  const cancelledVectorRequests = new Set<string>();
  const mockMisspellings: Record<string, string[]> = {
    teh: ['the', 'ten', 'tea'],
    recieve: ['receive', 'relieve'],
    occured: ['occurred'],
    seperate: ['separate'],
    definately: ['definitely'],
    accomodate: ['accommodate'],
    speling: ['spelling', 'spilling'],
    writting: ['writing'],
  };
  let spellcheckVersion = 0;
  let spellcheckEnabled = true;
  let highlightInsertionOrder: HighlightInsertionOrder =
    DEFAULT_HIGHLIGHT_INSERTION_ORDER;
  let spellcheckLanguages: string[] = [];
  let spellcheckDocLanguage: string | null = null;
  const spellcheckAvailableLanguages = [
    'de-DE',
    'en-GB',
    'en-US',
    'es-ES',
    'fr-FR',
  ];
  const spellcheckWords = new Set<string>();

  function allocateLinkedNotePath(
    current: ScenarioProjectState,
    source: SourceItem,
  ): string {
    if (source.notePath) return source.notePath;
    const occupied = new Set([
      ...Object.keys(current.noteContents).map((p) => p.toLowerCase()),
      ...current.project.sources
        .map((item) => item.notePath?.toLowerCase())
        .filter((p): p is string => Boolean(p)),
    ]);
    let candidate = `notes/${source.citekey}.md`;
    for (let attempt = 2; occupied.has(candidate.toLowerCase()); attempt++) {
      candidate = `notes/${source.citekey}-${attempt}.md`;
    }
    source.notePath = candidate;
    return candidate;
  }

  function spellcheckSnapshot(version = spellcheckVersion): SpellcheckState {
    const activeLanguages = spellcheckDocLanguage
      ? [spellcheckDocLanguage]
      : spellcheckLanguages.length
        ? [...spellcheckLanguages]
        : ['en-US'];
    return {
      version,
      enabled: spellcheckEnabled,
      languages: [...spellcheckLanguages],
      activeLanguages,
      availableLanguages: [...spellcheckAvailableLanguages],
      usesSystemLanguages: false,
      words: Array.from(spellcheckWords).sort((a, b) => a.localeCompare(b)),
    };
  }

  function emitSpellcheckUpdated(): SpellcheckState {
    const state = spellcheckSnapshot(++spellcheckVersion);
    for (const listener of listeners.spellcheckUpdated) {
      listener(structuredClone(state));
    }
    return state;
  }

  const savedLog: SavedLogEntry[] = [];
  const externalLinks: ExternalLinkEntry[] = [];
  const lspCalls: LspCallEntry[] = [];
  const failures = new Map<string, FailureRule>();

  const enrichmentCaches = new Map<string, CitationEnrichmentCache>();

  const listeners: ListenerRegistry = {
    projectUpdated: new Set(),
    noteUpdated: new Set(),
    semanticIndexUpdated: new Set(),
    noscoAvailabilityUpdated: new Set(),
    citationEnrichmentUpdated: new Set(),
    embeddingsStatusUpdated: new Set(),
    sourceUpgraded: new Set(),
    pdfFetchStatus: new Set(),
    toolchainProgress: new Set(),
    typstDiagnostics: new Set(),
    typstShowDocument: new Set(),
    typstPreviewStatus: new Set(),
    spellcheckUpdated: new Set(),
    importProgress: new Set(),
  };

  const mockZoteroBasePaths = new Map<string, string>();
  const mockZoteroInspection = (
    dataDir = '/harness/Zotero',
  ): ZoteroLibraryInspection => ({
    installation: {
      dataDir,
      sqlitePath: `${dataDir}/zotero.sqlite`,
      ...(mockZoteroBasePaths.has(dataDir)
        ? { baseAttachmentPath: mockZoteroBasePaths.get(dataDir) }
        : {}),
      betterBibtexSqlitePath: `${dataDir}/better-bibtex.sqlite`,
      profileName: 'default',
      isDefault: true,
    },
    hasBetterBibtex: true,
    libraries: [
      {
        libraryId: 1,
        type: 'user',
        name: 'My Library',
        collections: [
          {
            collectionId: 10,
            key: 'COLML001',
            libraryId: 1,
            name: 'Machine Learning',
            parentCollectionId: null,
            directItemCount: 2,
            itemCount: 3,
          },
          {
            collectionId: 11,
            key: 'COLTR002',
            libraryId: 1,
            name: 'Transformers',
            parentCollectionId: 10,
            directItemCount: 1,
            itemCount: 1,
          },
          {
            collectionId: 12,
            key: 'COLRL003',
            libraryId: 1,
            name: 'Reading List',
            parentCollectionId: null,
            directItemCount: 1,
            itemCount: 1,
          },
        ],
        totalItems: 5,
        unfiledCount: 1,
        pdfCount: 4,
        epubCount: 0,
        snapshotCount: 0,
        missingAttachmentCount: 1,
        highlightCount: 3,
        noteCount: 2,
        standaloneAttachmentCount: 0,
        standaloneNoteCount: 0,
      },
      {
        libraryId: 2,
        type: 'group',
        name: 'Lab Shared',
        collections: [
          {
            collectionId: 20,
            key: 'COLBM004',
            libraryId: 2,
            name: 'Benchmarks',
            parentCollectionId: null,
            directItemCount: 1,
            itemCount: 1,
          },
        ],
        totalItems: 1,
        unfiledCount: 0,
        pdfCount: 1,
        epubCount: 0,
        snapshotCount: 0,
        missingAttachmentCount: 0,
        highlightCount: 1,
        noteCount: 1,
        standaloneAttachmentCount: 0,
        standaloneNoteCount: 0,
      },
    ],
    totals: {
      items: 6,
      collections: 4,
      attachments: 5,
      pdfCount: 5,
      epubCount: 0,
      snapshotCount: 0,
      missingAttachments: 1,
      highlights: 4,
      notes: 3,
      standaloneAttachments: 0,
      standaloneNotes: 0,
    },
  });

  const activeMockImports = new Map<string, AbortController>();
  const registerMockImportJob = (requestedJobId?: string) => {
    const jobId = requestedJobId ?? nextId('import');
    if (activeMockImports.has(jobId))
      throw new Error('An import with this job ID is already running.');
    if (activeMockImports.size > 0)
      throw new Error('Another import is already in progress.');
    const controller = new AbortController();
    activeMockImports.set(jobId, controller);
    return { jobId, controller };
  };
  const emitImportProgress = (event: ImportProgressEvent) => {
    for (const listener of listeners.importProgress)
      listener(structuredClone(event));
  };

  seedLayoutStorage(
    seed.activeProjectId,
    seed.initialLayout,
    Boolean(options.forceLayout),
  );

  const nextId = (prefix: string) => `${prefix}-harness-${idCounter++}`;
  const nowIso = () => new Date().toISOString();

  async function withLatency<T>(operation: string, work: () => T): Promise<T> {
    if (latencyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, latencyMs));
    }
    const rule = failures.get(operation);
    if (rule) {
      if (rule.once) failures.delete(operation);
      throw new Error(rule.message);
    }
    return work();
  }

  function activeProject(): ScenarioProjectState | null {
    return seed.activeProjectId
      ? (seed.projects[seed.activeProjectId] ?? null)
      : null;
  }

  function requireProject(): ScenarioProjectState {
    const current = activeProject();
    if (!current) throw new Error('No active project.');
    return current;
  }

  function typstKind(
    current: ScenarioProjectState,
    path: string,
  ): TypstEntryKind | undefined {
    if (Object.hasOwn(current.typstContents, path)) return 'typst';
    if (Object.hasOwn(current.typstAssets, path)) return 'asset';
    if (path === 'typst' || current.typstFolders.includes(path))
      return 'folder';
  }

  function validateTypstPath(path: string, allowRoot = false) {
    if (allowRoot && path === 'typst') return;
    if (
      !path.startsWith('typst/') ||
      path
        .split('/')
        .some(
          (part) =>
            !part ||
            /[. ]$/.test(part) ||
            part.startsWith('.ziegel-') ||
            /[\\:<>"|?*]/.test(part) ||
            /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(
              part,
            ) ||
            Array.from(part).some((char) => char.charCodeAt(0) < 32),
        )
    )
      throw new Error(`Invalid project path: ${path}`);
  }

  function ensureTypstFolders(current: ScenarioProjectState, folder: string) {
    validateTypstPath(folder, true);
    const parts = folder.split('/');
    const paths = parts
      .slice(1)
      .map((_, index) => parts.slice(0, index + 2).join('/'));
    for (const path of paths) {
      const kind = typstKind(current, path);
      if (kind && kind !== 'folder')
        throw new Error(`Unexpected file type: ${path}`);
    }
    for (const path of paths)
      if (!current.typstFolders.includes(path)) current.typstFolders.push(path);
  }

  function rewriteTypstPaths<T>(
    entries: Record<string, T>,
    path: string,
    newPath?: string,
  ) {
    for (const entry of Object.keys(entries)) {
      if (entry !== path && !entry.startsWith(`${path}/`)) continue;
      const value = entries[entry];
      delete entries[entry];
      if (newPath !== undefined)
        entries[newPath + entry.slice(path.length)] = value;
    }
  }

  function moveTypst(path: string, newPath: string): TypstMoveResult {
    validateTypstPath(path);
    validateTypstPath(newPath);
    const current = requireProject();
    const kind = typstKind(current, path);
    if (!kind) throw new Error(`File not found: ${path}`);
    if (path === newPath) return { path, kind };
    if (kind === 'folder' && newPath.startsWith(`${path}/`))
      throw new Error('Cannot move a folder into itself or a subfolder.');
    if (typstKind(current, newPath))
      throw new Error(
        `${kind === 'folder' ? 'Folder' : 'File'} already exists: ${newPath}`,
      );
    ensureTypstFolders(current, newPath.slice(0, newPath.lastIndexOf('/')));

    const resultKind =
      kind === 'folder'
        ? 'folder'
        : typstExtension(newPath.split('/').at(-1) ?? '').toLowerCase() ===
            '.typ'
          ? 'typst'
          : 'asset';
    if (kind === resultKind) {
      rewriteTypstPaths(current.typstContents, path, newPath);
      rewriteTypstPaths(current.typstAssets, path, newPath);
      rewriteTypstPaths(current.updatedAtByTypst, path, newPath);
      rewriteTypstPaths(current.updatedAtByAsset, path, newPath);
      current.typstFolders = current.typstFolders.map((folder) =>
        folder === path || folder.startsWith(`${path}/`)
          ? newPath + folder.slice(path.length)
          : folder,
      );
    } else if (kind === 'typst') {
      current.typstAssets[newPath] = new TextEncoder().encode(
        current.typstContents[path],
      );
      current.updatedAtByAsset[newPath] =
        current.updatedAtByTypst[path] ?? nowIso();
      delete current.typstContents[path];
      delete current.updatedAtByTypst[path];
    } else {
      current.typstContents[newPath] = new TextDecoder().decode(
        current.typstAssets[path],
      );
      current.updatedAtByTypst[newPath] =
        current.updatedAtByAsset[path] ?? nowIso();
      delete current.typstAssets[path];
      delete current.updatedAtByAsset[path];
    }
    emitProjectUpdated();
    return { path: newPath, kind: resultKind };
  }

  function importTypstPaths(
    paths: string[],
    targetFolder = 'typst',
  ): TypstImportItem[] {
    const current = requireProject();
    validateTypstPath(targetFolder, true);
    if (!paths.length) return [];
    const names = paths.map((source) => {
      const name = source.split(/[\\/]/).at(-1) ?? '';
      validateTypstPath(`${targetFolder}/${name}`);
      return name;
    });
    ensureTypstFolders(current, targetFolder);
    const imported = names.map((name): TypstImportItem => {
      const extension = typstExtension(name);
      const stem = name.slice(0, name.length - extension.length);
      let path = `${targetFolder}/${name}`;
      let suffix = 2;
      while (typstKind(current, path))
        path = `${targetFolder}/${stem}-${suffix++}${extension}`;
      if (extension.toLowerCase() === '.typ') {
        current.typstContents[path] = `// Imported ${name} in the UI harness`;
        current.updatedAtByTypst[path] = nowIso();
        return { path, kind: 'typst' };
      }
      current.typstAssets[path] =
        extension.toLowerCase() === '.pdf'
          ? new Uint8Array(SAMPLE_PDF_PRIMARY)
          : new Uint8Array();
      current.updatedAtByAsset[path] = nowIso();
      return { path, kind: 'asset' };
    });
    emitProjectUpdated();
    return imported;
  }

  function resolveMockTypstPath(path: string) {
    validateTypstPath(path, true);
    const current = requireProject();
    if (!typstKind(current, path)) throw new Error(`File not found: ${path}`);
    return `${current.path}/${path}`;
  }

  function emitProjectUpdated(override?: ProjectSnapshot | null): void {
    const current = activeProject();
    const snapshot =
      override !== undefined
        ? override
        : current
          ? buildProjectSnapshot(current)
          : null;
    const projectId = snapshot?.project.meta.id ?? null;
    const payload: ProjectUpdatedEvent = {
      projectId,
      activeProjectId: projectId,
      snapshot,
    };
    for (const listener of listeners.projectUpdated) listener(payload);
  }

  function emitNoteUpdated(path: string, content: string | null): void {
    const projectId = seed.activeProjectId;
    if (!projectId) return;
    const payload: NoteUpdatedEvent = { projectId, path, content };
    for (const listener of listeners.noteUpdated) listener(payload);
  }

  function buildSearchIndex(
    project: ScenarioProjectState,
  ): SemanticSearchIndex {
    const index = new SemanticSearchIndex();
    for (const source of project.project.sources) {
      index.setSource(source, project.semanticIndices[source.id] ?? null);
    }
    for (const summary of buildNoteSummaries(project)) {
      index.setNote({
        path: summary.path,
        title: summary.title,
        content: project.noteContents[summary.path] ?? '',
      });
    }
    return index;
  }

  function updateRecentEntry(project: ScenarioProjectState): void {
    const existing = seed.recentProjects.find(
      (entry) => entry.id === project.id,
    );
    const entry: ProjectRegistryEntry = {
      id: project.id,
      name: project.project.meta.name,
      path: project.path,
      lastOpenedAt: nowIso(),
      managed: existing?.managed ?? true,
    };
    seed.recentProjects = [
      entry,
      ...seed.recentProjects.filter((item) => item.id !== project.id),
    ];
  }

  const syncUnavailable = async () => {
    throw new Error('Hosted sync is unavailable in the UI harness.');
  };

  const api: ZiegelApi = {
    sync: {
      getAccount: async () => ({ endpointUrl: 'https://sync.ziegel.example' }),
      refreshAccount: async () => ({
        endpointUrl: 'https://sync.ziegel.example',
      }),
      billingCheckout: syncUnavailable,
      billingPortal: syncUnavailable,
      getStatus: async () => ({ state: 'unlinked' }),
      listRemoteProjects: async () => [],
      openRemoteProject: syncUnavailable,
      requestOtp: syncUnavailable,
      verifyOtp: syncUnavailable,
      startPasskeySignIn: syncUnavailable,
      completePasskeySignIn: syncUnavailable,
      signOut: syncUnavailable,
      setEndpointUrl: syncUnavailable,
      updateNickname: syncUnavailable,
      requestEmailChange: syncUnavailable,
      verifyEmailChange: syncUnavailable,
      shareActiveProject: syncUnavailable,
      previewInvite: syncUnavailable,
      joinProject: syncUnavailable,
      leaveActiveProject: syncUnavailable,
      unlinkActiveProject: syncUnavailable,
      deleteActiveProject: syncUnavailable,
      deleteRemoteProject: syncUnavailable,
      listMembers: syncUnavailable,
      updateMemberRole: syncUnavailable,
      removeMember: syncUnavailable,
      createInvite: syncUnavailable,
      listInvites: syncUnavailable,
      revokeInvite: syncUnavailable,
      setBlobPolicy: syncUnavailable,
      resumePaused: syncUnavailable,
      openMirror: async () => null,
      closeMirror: async () => undefined,
      applyMirrorDelta: async () => undefined,
      sendEphemeral: async () => undefined,
      listFileHistory: async () => ({ revisions: [], readOnly: true }),
      previewFileRevision: syncUnavailable,
      restoreFileRevision: syncUnavailable,
      pickJoinFolder: async () => null,
      consumePendingDeepLinks: async () => [],
    },
    projects: {
      create: (name) =>
        withLatency('projects.create', () => {
          const id = nextId('proj');
          const slug =
            name
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '-')
              .replace(/^-|-$/g, '') || id;
          const createdAt = nowIso();
          const state: ScenarioProjectState = {
            id,
            path: `${projectsDirCustom ?? projectsDirDefault}/${slug}`,
            project: {
              meta: { id, name, createdAt, updatedAt: createdAt, version: 1 },
              collections: [],
              noteCollections: [],
              noteCollectionIds: {},
              sources: [],
            },
            noteContents: {},
            typstContents: {},
            typstAssets: {},
            typstFolders: [],
            updatedAtByAsset: {},
            pdfs: {},
            semanticIndices: {},
            updatedAtByNote: {},
            updatedAtByTypst: {},
          };
          seed.projects[id] = state;
          seed.activeProjectId = id;
          updateRecentEntry(state);
          const snapshot = buildProjectSnapshot(state);
          emitProjectUpdated(snapshot);
          return snapshot;
        }),

      listSources: (projectId) =>
        withLatency('projects.listSources', () =>
          structuredClone(seed.projects[projectId]?.project.sources ?? []),
        ),

      getStartupBehavior: async () => startupBehavior,
      setStartupBehavior: async (value) => {
        startupBehavior = value;
        return value;
      },

      getProjectsDir: () =>
        withLatency('projects.getProjectsDir', () => ({
          current: projectsDirCustom ?? projectsDirDefault,
          custom: projectsDirCustom,
          defaultDir: projectsDirDefault,
        })),

      pickProjectsDir: () =>
        withLatency('projects.pickProjectsDir', () => '/harness/custom-dir'),

      setProjectsDir: (dir) =>
        withLatency('projects.setProjectsDir', () => {
          projectsDirCustom = dir ?? undefined;
          return {
            current: projectsDirCustom ?? projectsDirDefault,
            custom: projectsDirCustom,
            defaultDir: projectsDirDefault,
          };
        }),

      open: () =>
        withLatency('projects.open', () => {
          const first = Object.values(seed.projects)[0];
          if (!first) return null;
          seed.activeProjectId = first.id;
          updateRecentEntry(first);
          const snapshot = buildProjectSnapshot(first);
          emitProjectUpdated(snapshot);
          return snapshot;
        }),

      openRecent: (projectId) =>
        withLatency('projects.openRecent', () => {
          const target = seed.projects[projectId];
          if (!target) throw new Error(`Project not found: ${projectId}`);
          seed.activeProjectId = target.id;
          updateRecentEntry(target);
          const snapshot = buildProjectSnapshot(target);
          emitProjectUpdated(snapshot);
          return snapshot;
        }),

      getActive: () =>
        withLatency('projects.getActive', () => {
          const current = activeProject();
          return current ? buildProjectSnapshot(current) : null;
        }),

      listRecent: () =>
        withLatency('projects.listRecent', () =>
          structuredClone(seed.recentProjects),
        ),

      rename: (name) =>
        withLatency('projects.rename', () => {
          const current = requireProject();
          current.project.meta.name = name;
          current.project.meta.updatedAt = nowIso();
          updateRecentEntry(current);
          const snapshot = buildProjectSnapshot(current);
          emitProjectUpdated(snapshot);
          return snapshot;
        }),

      close: () =>
        withLatency('projects.close', () => {
          seed.activeProjectId = null;
          emitProjectUpdated(null);
        }),

      forget: (projectId) =>
        withLatency('projects.forget', () => {
          seed.recentProjects = seed.recentProjects.filter(
            (entry) => entry.id !== projectId,
          );
        }),

      delete: (projectId) =>
        withLatency('projects.delete', () => {
          delete seed.projects[projectId];
          seed.recentProjects = seed.recentProjects.filter(
            (entry) => entry.id !== projectId,
          );
          if (seed.activeProjectId === projectId) {
            seed.activeProjectId = null;
            emitProjectUpdated(null);
          }
          return true;
        }),
    },

    collections: {
      create: (input) =>
        withLatency('collections.create', () => {
          const current = requireProject();
          const collection: Collection = {
            id: nextId('col'),
            name: input.name,
            parentId: input.parentId ?? null,
            createdAt: nowIso(),
          };
          current.project.collections.push(collection);
          emitProjectUpdated();
          return structuredClone(collection);
        }),

      update: (id, changes) =>
        withLatency('collections.update', () => {
          const current = requireProject();
          const collection = current.project.collections.find(
            (entry) => entry.id === id,
          );
          if (!collection) throw new Error(`Collection not found: ${id}`);
          Object.assign(collection, changes);
          emitProjectUpdated();
          return structuredClone(collection);
        }),

      delete: (id) =>
        withLatency('collections.delete', () => {
          const current = requireProject();
          current.project.collections = current.project.collections.filter(
            (entry) => entry.id !== id,
          );
          for (const source of current.project.sources) {
            source.collectionIds = source.collectionIds.filter(
              (cid) => cid !== id,
            );
          }
          emitProjectUpdated();
        }),
    },

    noteCollections: {
      create: (input) =>
        withLatency('noteCollections.create', () => {
          const current = requireProject();
          const collection: Collection = {
            id: nextId('ncol'),
            name: input.name,
            parentId: input.parentId ?? null,
            createdAt: nowIso(),
          };
          current.project.noteCollections.push(collection);
          emitProjectUpdated();
          return structuredClone(collection);
        }),

      update: (id, changes) =>
        withLatency('noteCollections.update', () => {
          const current = requireProject();
          const collection = current.project.noteCollections.find(
            (entry) => entry.id === id,
          );
          if (!collection) throw new Error(`Note collection not found: ${id}`);
          Object.assign(collection, changes);
          emitProjectUpdated();
          return structuredClone(collection);
        }),

      delete: (id) =>
        withLatency('noteCollections.delete', () => {
          const current = requireProject();
          current.project.noteCollections =
            current.project.noteCollections.filter((entry) => entry.id !== id);
          for (const [notePath, ids] of Object.entries(
            current.project.noteCollectionIds,
          )) {
            current.project.noteCollectionIds[notePath] = ids.filter(
              (cid) => cid !== id,
            );
          }
          emitProjectUpdated();
        }),
    },

    sources: {
      merge: async () => {
        throw new Error('Source merge requires a project backend.');
      },
      findDuplicates: async () => [],
      copyFromProject: (input) =>
        withLatency('sources.copyFromProject', () => {
          const current = requireProject();
          const origin = seed.projects[input.fromProjectId];
          if (!origin) return { copied: [], skipped: [] };
          const copied: SourceItem[] = [];
          for (const sourceId of input.sourceIds) {
            const found = origin.project.sources.find(
              (item) => item.id === sourceId,
            );
            if (!found) continue;
            const clone: SourceItem = {
              ...structuredClone(found),
              id: nextId('src'),
              collectionIds: input.targetCollectionId
                ? [input.targetCollectionId]
                : [],
              highlights: input.includeHighlights
                ? structuredClone(found.highlights)
                : [],
              notePath: undefined,
              updatedAt: nowIso(),
            };
            current.project.sources.push(clone);
            if (origin.pdfs[found.id]) {
              current.pdfs[clone.id] = origin.pdfs[found.id];
            }
            copied.push(structuredClone(clone));
          }
          emitProjectUpdated();
          return { copied, skipped: [] };
        }),

      add: (input) =>
        withLatency('sources.add', () => {
          const current = requireProject();
          const usedKeys = new Set(
            current.project.sources.map((source) => source.citekey),
          );
          const timestamp = nowIso();
          const source: SourceItem = {
            id: nextId('src'),
            citekey: generateCitekey(
              {
                authors: input.authors ?? [],
                year: input.year,
                title: input.title,
              },
              usedKeys,
            ),
            type: input.type ?? 'article',
            title: input.title,
            authors: input.authors ?? [],
            year: input.year,
            venue: input.venue,
            volume: input.volume,
            issue: input.issue,
            pages: input.pages,
            publisher: input.publisher,
            doi: input.doi,
            arxivId: input.arxivId,
            pmid: input.pmid,
            pmcid: input.pmcid,
            isbn: input.isbn,
            url: input.url,
            abstract: input.abstract,
            tags: input.tags ?? [],
            collectionIds: input.collectionIds ?? [],
            highlights: [],
            createdAt: timestamp,
            updatedAt: timestamp,
          };
          current.project.sources.push(source);
          emitProjectUpdated();
          return structuredClone(source);
        }),

      addReference: (input) => api.sources.add(input),

      findPdf: (id) =>
        withLatency('sources.findPdf', () => {
          const current = requireProject();
          const source = current.project.sources.find((item) => item.id === id);
          if (!source) throw new Error(`Source not found: ${id}`);
          return {
            projectId: current.id,
            sourceId: id,
            status:
              source.attachment?.kind === 'pdf' ? 'attached' : 'not_found',
          };
        }),

      openInBrowser: (id) =>
        withLatency('sources.openInBrowser', () => {
          const current = requireProject();
          const source = current.project.sources.find((item) => item.id === id);
          const url = source?.doi
            ? `https://doi.org/${encodeURI(source.doi)}`
            : source?.url;
          if (!url) return null;
          externalLinks.push({ url, at: Date.now() });
          return { url, jobId: nextId('job') };
        }),

      update: (id, changes) =>
        withLatency('sources.update', () => {
          const current = requireProject();
          const source = current.project.sources.find((item) => item.id === id);
          if (!source) throw new Error(`Source not found: ${id}`);
          const previous = structuredClone(source);
          Object.assign(source, changes, { updatedAt: nowIso() });
          if (source.notePath && current.noteContents[source.notePath]) {
            const existing = current.noteContents[source.notePath];
            const header = noteIdentityHeader(existing);
            const updatedNote =
              header +
              syncSourceNoteMetadata(
                existing.slice(header.length),
                previous,
                source,
              );
            if (updatedNote !== existing) {
              current.noteContents[source.notePath] = updatedNote;
              current.updatedAtByNote[source.notePath] = nowIso();
              emitNoteUpdated(source.notePath, updatedNote);
            }
          }
          emitProjectUpdated();
          return structuredClone(source);
        }),

      setRead: (id, read) =>
        withLatency('sources.setRead', () => {
          const current = requireProject();
          const source = current.project.sources.find((item) => item.id === id);
          if (!source) throw new Error(`Source not found: ${id}`);
          const key = 'local';
          const existing = source.readBy ?? [];
          const next = read
            ? [...new Set([...existing, key])].sort()
            : existing.filter((entry) => entry !== key);
          if (next.length) source.readBy = next;
          else delete source.readBy;
          emitProjectUpdated();
          return structuredClone(source);
        }),

      delete: (id) =>
        withLatency('sources.delete', () => {
          const current = requireProject();
          const source = current.project.sources.find((item) => item.id === id);
          current.project.sources = current.project.sources.filter(
            (item) => item.id !== id,
          );
          delete current.pdfs[id];
          delete current.semanticIndices[id];
          const notePath = source?.notePath;
          if (
            notePath &&
            !current.project.sources.some((item) => item.notePath === notePath)
          ) {
            delete current.noteContents[notePath];
            delete current.updatedAtByNote[notePath];
            delete current.project.noteCollectionIds[notePath];
            emitNoteUpdated(notePath, null);
          }
          emitProjectUpdated();
        }),

      lookup: (query) =>
        withLatency('sources.lookup', () => ({
          resolvedFrom: query.includes('10.') ? 'doi' : 'citation',
          source: {
            title: `Resolved Reference for ${query.trim()}`,
            type: 'article',
            authors: [{ kind: 'person', first: 'Ada', last: 'Lovelace' }],
            year: '2026',
            venue: 'Journal of Mock Metadata',
            doi: query.includes('10.') ? query.trim() : undefined,
          },
        })),

      importFiles: (collectionId) =>
        withLatency('sources.importFiles', () => {
          const current = requireProject();
          const id = nextId('src');
          const timestamp = nowIso();
          const source: SourceItem = {
            id,
            citekey: `imported${idCounter}`,
            type: 'article',
            title: 'Imported Mock PDF Paper',
            authors: [{ kind: 'person', first: 'Sam', last: 'Researcher' }],
            year: '2026',
            tags: [],
            collectionIds: collectionId ? [collectionId] : [],
            attachment: {
              kind: 'pdf',
              path: `sources/${id}.pdf`,
              sha256: mockHash(id),
            },
            highlights: [],
            createdAt: timestamp,
            updatedAt: timestamp,
          };
          current.project.sources.push(source);
          current.pdfs[id] = SAMPLE_PDF_PRIMARY;
          emitProjectUpdated();
          return [
            { status: 'imported' as const, source: structuredClone(source) },
          ];
        }),

      importFilePaths: (paths, importOptions) =>
        withLatency('sources.importFilePaths', () => {
          const current = requireProject();
          const results = paths.flatMap<AttachmentImportResult>((filePath) => {
            const kind = attachmentKindForFilePath(filePath);
            if (!kind) return [];
            const base =
              filePath
                .split(/[/\\]/)
                .at(-1)
                ?.replace(/\.[^.]+$/, '') || 'Imported file';
            const replacement = current.project.sources.find(
              ({ id }) => id === importOptions?.replaceSourceId,
            );
            if (replacement) {
              replacement.attachment = {
                kind,
                path: `sources/${replacement.citekey}${attachmentExtensionForKind(kind)}`,
                sha256: mockHash(nextId('attachment')),
              };
              if (kind === 'pdf')
                current.pdfs[replacement.id] = SAMPLE_PDF_PRIMARY;
              else delete current.pdfs[replacement.id];
              return [
                {
                  status: 'upgraded' as const,
                  source: structuredClone(replacement),
                },
              ];
            }
            const id = nextId('src');
            const timestamp = nowIso();
            const source: SourceItem = {
              id,
              citekey: `pdf${idCounter}`,
              type:
                kind === 'epub'
                  ? 'book'
                  : kind === 'snapshot'
                    ? 'webpage'
                    : 'article',
              title: base,
              authors: [{ kind: 'person', first: 'Mock', last: 'Author' }],
              year: '2026',
              tags: [],
              collectionIds: importOptions?.collectionId
                ? [importOptions.collectionId]
                : [],
              attachment: {
                kind,
                path: `sources/${id}${attachmentExtensionForKind(kind)}`,
                sha256: mockHash(id),
              },
              highlights: [],
              createdAt: timestamp,
              updatedAt: timestamp,
            };
            current.project.sources.push(source);
            if (kind === 'pdf') current.pdfs[id] = SAMPLE_PDF_PRIMARY;
            return [
              {
                status: 'imported' as const,
                source: structuredClone(source),
              },
            ];
          });
          emitProjectUpdated();
          return results;
        }),

      consolidate: (id) =>
        withLatency('sources.consolidate', () => {
          const current = requireProject();
          const source = current.project.sources.find((item) => item.id === id);
          if (!source) return null;
          return {
            source: { title: source.title },
            upgraded: false,
            provider: 'crossref' as const,
          };
        }),

      attachFile: (id) =>
        withLatency('sources.attachFile', () => {
          const current = requireProject();
          const source = current.project.sources.find((item) => item.id === id);
          if (!source) return null;
          source.attachment = {
            kind: 'pdf',
            path: `sources/${source.citekey}.pdf`,
            sha256: mockHash(nextId('attachment')),
          };
          source.updatedAt = nowIso();
          current.pdfs[source.id] = SAMPLE_PDF_PRIMARY;
          emitProjectUpdated();
          return structuredClone(source);
        }),

      detachAttachment: (id) =>
        withLatency('sources.detachAttachment', () => {
          const current = requireProject();
          const source = current.project.sources.find((item) => item.id === id);
          if (!source) throw new Error(`Source not found: ${id}`);
          delete source.attachment;
          source.updatedAt = nowIso();
          delete current.pdfs[source.id];
          emitProjectUpdated();
          return structuredClone(source);
        }),

      ensureLinkedNote: (sourceId) =>
        withLatency('sources.ensureLinkedNote', () => {
          const current = requireProject();
          const source = current.project.sources.find(
            (item) => item.id === sourceId,
          );
          if (!source) throw new Error(`Source not found: ${sourceId}`);
          const hadPath = Boolean(source.notePath);
          const notePath = allocateLinkedNotePath(current, source);
          if (!hadPath) source.updatedAt = nowIso();
          if (!(notePath in current.noteContents)) {
            current.noteContents[notePath] = source.highlights.reduce(
              (markdown, highlight) =>
                shouldSyncHighlightToNote(highlight)
                  ? upsertHighlightInMarkdown(markdown, source, highlight, {
                      insertionOrder: highlightInsertionOrder,
                    })
                  : markdown,
              createSourceNoteTemplate(source),
            );
            current.updatedAtByNote[notePath] = nowIso();
          }
          emitProjectUpdated();
          return { path: notePath, source: structuredClone(source) };
        }),

      readPdf: (id) =>
        withLatency('sources.readPdf', () => {
          const current = requireProject();
          const bytes = current.pdfs[id];
          // Always return a fresh copy so PDF.js worker transfer cannot detach stored bytes.
          return bytes ? new Uint8Array(bytes) : null;
        }),
      getReaderManifest: (id) =>
        withLatency('sources.getReaderManifest', (): ReaderManifest | null => {
          const source = requireProject().project.sources.find(
            (item) => item.id === id,
          );
          const attachment = source?.attachment;
          if (!source || !attachment || attachment.kind === 'pdf') return null;
          const sections = mockReaderSections(source).map(
            ({ sectionIndex: index, href, title }) => ({ index, href, title }),
          );
          return {
            kind: attachment.kind,
            attachmentSha256: attachment.sha256,
            title: source.title,
            sectionCount: sections.length,
            sections,
            toc: sections.map(({ index, title }) => ({
              id: `heading-${index}`,
              label: title ?? source.title,
              sectionIndex: index,
              fragment: 'heading',
              level: 0,
            })),
          };
        }),
      readReaderSection: (id, index, expectedSha256) =>
        withLatency('sources.readReaderSection', () => {
          const source = requireProject().project.sources.find(
            (item) => item.id === id,
          );
          if (
            !source ||
            (expectedSha256 && source.attachment?.sha256 !== expectedSha256)
          )
            return null;
          return mockReaderSections(source)[index] ?? null;
        }),
      searchReaderDocument: (id, query, expectedSha256) =>
        withLatency('sources.searchReaderDocument', () => {
          const source = requireProject().project.sources.find(
            (item) => item.id === id,
          );
          if (
            !query.trim() ||
            !source ||
            (expectedSha256 && source.attachment?.sha256 !== expectedSha256)
          )
            return [];
          const pattern = new RegExp(
            query.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
            'giu',
          );
          return mockReaderSections(source).flatMap(
            ({ sectionIndex, title, canonicalText }) =>
              [...canonicalText.matchAll(pattern)].map((match) => ({
                sectionIndex,
                sectionTitle: title,
                start: match.index,
                end: match.index + match[0].length,
                excerpt: canonicalText.slice(
                  Math.max(0, match.index - 48),
                  match.index + match[0].length + 48,
                ),
              })),
          );
        }),
      openAttachmentExternal: (id) =>
        withLatency('sources.openAttachmentExternal', () => {
          const current = requireProject();
          const source = current.project.sources.find((item) => item.id === id);
          if (!source) throw new Error(`Source not found: ${id}`);
          if (!source.attachment?.path)
            throw new Error('No attachment for this source.');
          if (source.attachment.kind === 'pdf' && !current.pdfs[id])
            throw new Error('The attachment could not be found.');
          externalLinks.push({
            url: `${current.path}/${source.attachment?.path}`,
            at: Date.now(),
          });
        }),
      revealAttachment: (id) =>
        withLatency('sources.revealAttachment', () => {
          const current = requireProject();
          const source = current.project.sources.find((item) => item.id === id);
          if (!source) throw new Error(`Source not found: ${id}`);
          if (!source.attachment?.path)
            throw new Error('No attachment for this source.');
          if (source.attachment.kind === 'pdf' && !current.pdfs[id])
            throw new Error('The attachment could not be found.');
        }),
    },

    semantic: {
      checkAvailability: () =>
        withLatency('semantic.checkAvailability', () =>
          structuredClone(noscoAvailability),
        ),
      getSettings: () =>
        withLatency('semantic.getSettings', () =>
          structuredClone(noscoSettings),
        ),
      configure: (settings) =>
        withLatency('semantic.configure', () => {
          noscoSettings =
            settings.noscoSource === 'external'
              ? settings
              : { noscoSource: 'managed' };
          noscoAvailability = {
            ...noscoAvailability,
            source: noscoSettings.noscoSource,
          };
          for (const listener of listeners.noscoAvailabilityUpdated)
            listener(structuredClone(noscoAvailability));
          return structuredClone(noscoAvailability);
        }),
      pickBinary: () =>
        withLatency('semantic.pickBinary', () => '/harness/bin/nosco'),
      pickModelsDir: () =>
        withLatency('semantic.pickModelsDir', () => '/harness/models/nosco'),
      getIndex: (sourceId) =>
        withLatency('semantic.getIndex', () => {
          const current = activeProject();
          const index = current?.semanticIndices[sourceId] ?? null;
          return index ? structuredClone(index) : null;
        }),
      reindex: (sourceId) =>
        withLatency('semantic.reindex', () => {
          const current = requireProject();
          const index = current.semanticIndices[sourceId] ?? null;
          for (const listener of listeners.semanticIndexUpdated) {
            listener({ projectId: current.id, sourceId, index });
          }
          return index ? structuredClone(index) : null;
        }),
      getCitationGraph: () =>
        withLatency('semantic.getCitationGraph', () => {
          const current = activeProject();
          if (!current) return { referencesBySource: {}, citedBySource: {} };
          return buildCitationGraph(
            current.project.sources,
            current.semanticIndices,
          );
        }),
      getVisualCitationGraph: () =>
        withLatency('semantic.getVisualCitationGraph', () => {
          if (
            !noscoAvailability.available ||
            noscoAvailability.modelMode !== 'full'
          ) {
            return null;
          }
          const current = activeProject();
          if (!current) return null;
          return buildVisualCitationGraph(
            current.project.sources,
            current.semanticIndices,
            enrichmentCaches.get(current.id),
          );
        }),
      getCitationContexts: (fromSourceIds, targetNodeId) =>
        withLatency('semantic.getCitationContexts', () => {
          if (
            !noscoAvailability.available ||
            noscoAvailability.modelMode !== 'full'
          ) {
            return {};
          }
          const current = activeProject();
          if (!current || !fromSourceIds.length) return {};
          const cache = enrichmentCaches.get(current.id);
          const graph = buildVisualCitationGraph(
            current.project.sources,
            current.semanticIndices,
            cache,
          );
          const targetNode = graph.nodes.find((n) => n.id === targetNodeId);
          if (!targetNode) return {};
          return Object.fromEntries(
            [...new Set(fromSourceIds)].map((fromSourceId) => {
              const fromSource = current.project.sources.find(
                (s) => s.id === fromSourceId,
              );
              return [
                fromSourceId,
                fromSource
                  ? collectVisualCitationContexts(
                      fromSource,
                      current.semanticIndices[fromSourceId],
                      targetNode,
                      cache,
                    )
                  : [],
              ];
            }),
          );
        }),
      enrichCitationGraph: () =>
        withLatency('semantic.enrichCitationGraph', () => {
          if (
            !noscoAvailability.available ||
            noscoAvailability.modelMode !== 'full'
          ) {
            throw new Error(
              'Citation graph requires Nosco with fulltext models installed.',
            );
          }
          const current = requireProject();
          const cache =
            enrichmentCaches.get(current.id) ?? createEmptyEnrichmentCache();
          const ts = nowIso();
          // Seed realistic OpenAlex work facts for the rich harness project.
          const vance = current.project.sources.find(
            (s) => s.id === 'src-vance-2025',
          );
          const knuth = current.project.sources.find(
            (s) => s.id === 'src-knuth-1984',
          );
          const hauge = current.project.sources.find(
            (s) => s.id === 'src-hauge-2024',
          );
          if (vance) vance.openAlexId = 'W9001';
          if (knuth) knuth.openAlexId = 'W9002';
          if (hauge) hauge.openAlexId = 'W9003';
          Object.assign(cache.works, {
            W9001: {
              openAlexId: 'W9001',
              title: vance?.title ?? 'Literate Academic Workflows',
              authors: vance?.authors ?? [],
              year: '2025',
              doi: vance?.doi,
              citedByCount: 38,
              referencedWorkIds: ['W9002', 'W9003', 'W9010', 'W9011', 'W9012'],
              fetchedAt: ts,
            },
            W9002: {
              openAlexId: 'W9002',
              title: knuth?.title ?? 'Literate Programming',
              authors: knuth?.authors ?? [],
              year: '1984',
              doi: knuth?.doi,
              citedByCount: 4120,
              referencedWorkIds: ['W9010', 'W9011', 'W9012'],
              fetchedAt: ts,
            },
            W9003: {
              openAlexId: 'W9003',
              title: hauge?.title ?? 'Incremental Layout',
              authors: hauge?.authors ?? [],
              year: '2024',
              arxivId: hauge?.arxivId,
              citedByCount: 19,
              referencedWorkIds: ['W9002', 'W9011'],
              fetchedAt: ts,
            },
            W9010: {
              openAlexId: 'W9010',
              title: 'As We May Think',
              authors: [{ kind: 'person', first: 'Vannevar', last: 'Bush' }],
              year: '1945',
              venue: 'The Atlantic Monthly',
              doi: '10.1145/227181.227186',
              citedByCount: 9840,
              referencedWorkIds: [],
              fetchedAt: ts,
            },
            W9011: {
              openAlexId: 'W9011',
              title: 'Augmenting Human Intellect: A Conceptual Framework',
              authors: [
                { kind: 'person', first: 'Douglas C.', last: 'Engelbart' },
              ],
              year: '1962',
              venue: 'Stanford Research Institute',
              doi: '10.21236/ad0289565',
              citedByCount: 3650,
              referencedWorkIds: ['W9010'],
              fetchedAt: ts,
            },
            W9012: {
              openAlexId: 'W9012',
              title:
                'Complex Information Processing: A File Structure for the Complex, the Changing and the Indeterminate',
              authors: [
                { kind: 'person', first: 'Theodor H.', last: 'Nelson' },
              ],
              year: '1965',
              venue: 'ACM National Conference',
              doi: '10.1145/800197.806036',
              citedByCount: 2890,
              referencedWorkIds: ['W9010', 'W9011'],
              fetchedAt: ts,
            },
            W9020: {
              openAlexId: 'W9020',
              title:
                'Local-First Citation Graphs for Exploratory Literature Review',
              authors: [
                { kind: 'person', first: 'Sonia', last: 'Alvarez' },
                { kind: 'person', first: 'Henrik', last: 'Lind' },
              ],
              year: '2026',
              venue: 'CHI 2026',
              doi: '10.1145/3613904.3719002',
              citedByCount: 14,
              referencedWorkIds: ['W9001', 'W9002', 'W9010'],
              fetchedAt: ts,
            },
            W9021: {
              openAlexId: 'W9021',
              title:
                'Reactive Document Toolchains for Computational Scholarship',
              authors: [{ kind: 'person', first: 'Mei', last: 'Zhou' }],
              year: '2026',
              venue: 'UIST 2026',
              doi: '10.1145/3654777.3676410',
              citedByCount: 9,
              referencedWorkIds: ['W9001', 'W9003'],
              fetchedAt: ts,
            },
          });
          cache.bibResolutions['ext:doi:10.1145/227181.227186'] = {
            openAlexId: 'W9010',
            resolvedAt: ts,
          };
          cache.bibResolutions['ext:doi:10.21236/ad0289565'] = {
            openAlexId: 'W9011',
            resolvedAt: ts,
          };
          cache.bibResolutions['ext:doi:10.1145/800197.806036'] = {
            openAlexId: 'W9012',
            resolvedAt: ts,
          };
          cache.discoveries.project = {
            seedIds: ['W9001', 'W9002', 'W9003'],
            candidateIds: ['W9020', 'W9021'],
            truncated: false,
            fetchedAt: ts,
          };
          cache.lastEnrichedAt = ts;
          enrichmentCaches.set(current.id, cache);
          const status: CitationEnrichmentStatusEvent = {
            projectId: current.id,
            state: 'idle',
            enrichedAt: cache.lastEnrichedAt,
          };
          for (const listener of listeners.citationEnrichmentUpdated) {
            listener(status);
          }
          return status;
        }),
      cancelCitationEnrichment: () =>
        withLatency('semantic.cancelCitationEnrichment', () => undefined),
      promoteGraphNode: (input) =>
        withLatency('semantic.promoteGraphNode', () => {
          if (
            !noscoAvailability.available ||
            noscoAvailability.modelMode !== 'full'
          ) {
            throw new Error(
              'Citation graph requires Nosco with fulltext models installed.',
            );
          }
          const current = requireProject();
          if (current.id !== input.projectId) {
            throw new Error('The target project is no longer active.');
          }
          const { openAlexId, pdfUrl: _pdfUrl, ...fields } = input.payload;
          const byOpenAlexId =
            openAlexId &&
            current.project.sources.find(
              (source) => source.openAlexId === openAlexId,
            );
          if (byOpenAlexId)
            return { source: structuredClone(byOpenAlexId), created: false };
          const candIds = sourceIdentifiers(fields);
          const exactExisting = current.project.sources.find((existing) => {
            const ids = sourceIdentifiers(existing);
            return Boolean(
              (candIds.DOI && ids.DOI === candIds.DOI) ||
                (candIds.arXiv && ids.arXiv === candIds.arXiv) ||
                (candIds.PMID && ids.PMID === candIds.PMID) ||
                (candIds.PMCID && ids.PMCID === candIds.PMCID) ||
                (candIds.ISBN &&
                  ids.ISBN === candIds.ISBN &&
                  isBookCompatibleIsbnMatch(fields, existing)),
            );
          });
          if (exactExisting) {
            return { source: structuredClone(exactExisting), created: false };
          }
          const dup = detectDuplicateOrPreprint(
            { ...fields, isbn: undefined },
            current.project.sources,
          );
          if (
            dup &&
            (dup.confidence === 'exact' || dup.confidence === 'high')
          ) {
            const matched = current.project.sources.find(
              (s) => s.id === dup.existingSourceId,
            );
            if (matched) {
              return { source: structuredClone(matched), created: false };
            }
          }
          const timestamp = nowIso();
          const source: SourceItem = {
            id: nextId('src'),
            citekey: generateCitekey(
              {
                title: fields.title,
                authors: fields.authors ?? [],
                year: fields.year,
              },
              current.project.sources.map((s) => s.citekey),
            ),
            type: fields.type ?? 'misc',
            title: fields.title,
            authors: fields.authors ?? [],
            year: fields.year,
            venue: fields.venue,
            doi: fields.doi,
            arxivId: fields.arxivId,
            pmid: fields.pmid,
            pmcid: fields.pmcid,
            isbn: fields.isbn,
            openAlexId,
            url: fields.url,
            tags: [],
            collectionIds: [],
            highlights: [],
            createdAt: timestamp,
            updatedAt: timestamp,
          };
          current.project.sources = [...current.project.sources, source];
          emitProjectUpdated(buildProjectSnapshot(current));
          return { source: structuredClone(source), created: true };
        }),
      search: (query, zones) =>
        withLatency('semantic.search', () => {
          const current = activeProject();
          if (!current || !query.trim()) return [];
          return buildSearchIndex(current).search(query, { zones });
        }),
      checkEmbeddings: () =>
        withLatency('semantic.checkEmbeddings', () => {
          const current = activeProject();
          const totalSources = current?.project.sources.length ?? 0;
          embeddingsAvailability = {
            ...embeddingsAvailability,
            indexing: {
              ...embeddingsAvailability.indexing,
              totalSources,
              indexedSources:
                embeddingsAvailability.enabled &&
                embeddingsAvailability.installed
                  ? totalSources
                  : 0,
            },
          };
          return structuredClone(embeddingsAvailability);
        }),
      setEmbeddingsEnabled: (enabled) =>
        withLatency('semantic.setEmbeddingsEnabled', () => {
          const current = activeProject();
          const totalSources = current?.project.sources.length ?? 0;
          embeddingsAvailability = {
            ...embeddingsAvailability,
            enabled: Boolean(enabled),
            indexing: {
              state: 'idle',
              totalSources,
              indexedSources:
                enabled && embeddingsAvailability.installed ? totalSources : 0,
              indexedPassages:
                enabled && embeddingsAvailability.installed
                  ? totalSources * 3
                  : 0,
            },
          };
          for (const listener of listeners.embeddingsStatusUpdated) {
            listener(structuredClone(embeddingsAvailability));
          }
          return structuredClone(embeddingsAvailability);
        }),
      reindexEmbeddings: () =>
        withLatency('semantic.reindexEmbeddings', () => {
          const current = activeProject();
          const totalSources = current?.project.sources.length ?? 0;
          if (
            embeddingsAvailability.installed &&
            embeddingsAvailability.enabled
          ) {
            embeddingsAvailability = {
              ...embeddingsAvailability,
              indexing: {
                state: 'idle',
                totalSources,
                indexedSources: totalSources,
                indexedPassages: totalSources * 3,
              },
            };
            for (const listener of listeners.embeddingsStatusUpdated) {
              listener(structuredClone(embeddingsAvailability));
            }
          }
        }),
      searchVectors: (request) =>
        withLatency('semantic.searchVectors', (): SemanticVectorSearchHit[] => {
          if (cancelledVectorRequests.delete(request.requestId)) return [];
          if (
            !embeddingsAvailability.enabled ||
            !embeddingsAvailability.available
          ) {
            return [];
          }
          const current = activeProject();
          if (!current || !request.query.trim()) return [];
          const allowedZones = request.zones
            ? request.zones.filter(
                (zone) =>
                  zone === 'abstract' || zone === 'body' || zone === 'caption',
              )
            : (['abstract', 'body', 'caption'] as const);
          if (!allowedZones.length) return [];
          return buildSearchIndex(current)
            .search(request.query, {
              zones: [...allowedZones],
              limit: request.limit ?? 10,
            })
            .map((hit) => ({
              ...hit,
              id: `vec:${hit.id}`,
              lexicalIds: [hit.id],
            }));
        }),
      cancelVectorSearch: (requestId) =>
        withLatency('semantic.cancelVectorSearch', () => {
          cancelledVectorRequests.add(requestId);
        }),
      clipFigure: (input) =>
        withLatency('semantic.clipFigure', () => {
          const current = requireProject();
          const source = current.project.sources.find(
            (item) => item.id === input.sourceId,
          );
          if (!source) throw new Error(`Source not found: ${input.sourceId}`);
          const notePath = source.notePath ?? `notes/${source.citekey}.md`;
          source.notePath = notePath;
          const imagePath = `notes/assets/${source.citekey}-p${input.page}.png`;
          noteImageMap(current).set(
            imagePath,
            Uint8Array.from(
              atob(input.pngBase64.replace(/^data:image\/png;base64,/, '')),
              (char) => char.charCodeAt(0),
            ),
          );
          const existing =
            current.noteContents[notePath] ?? createSourceNoteTemplate(source);
          const caption =
            input.caption || input.label || `Figure p.${input.page}`;
          const updated = `${existing}\n![${caption}](${imagePath})\n`;
          current.noteContents[notePath] = updated;
          current.updatedAtByNote[notePath] = nowIso();
          emitNoteUpdated(notePath, updated);
          emitProjectUpdated();
          return { imagePath, notePath };
        }),
    },

    files: {
      getPath: (file) => `/harness/dropped/${file.name}`,
      canStartDrag: false,
      startDrag: () => withLatency('files.startDrag', () => undefined),
    },

    highlights: {
      add: (sourceId, input, restore) =>
        withLatency('highlights.add', () => {
          const current = requireProject();
          const source = current.project.sources.find(
            (item) => item.id === sourceId,
          );
          if (!source) throw new Error(`Source not found: ${sourceId}`);
          const timestamp = nowIso();
          const highlight: SourceHighlight = {
            ...input,
            id: restore?.id ?? nextId('hl'),
            sourceId,
            createdAt: restore?.createdAt ?? timestamp,
            updatedAt: timestamp,
          };
          if (source.highlights.some(({ id }) => id === highlight.id)) {
            throw new Error('Could not restore the highlight identity.');
          }
          source.highlights.push(highlight);
          if (shouldSyncHighlightToNote(highlight)) {
            const notePath = allocateLinkedNotePath(current, source);
            const updated = upsertHighlightInMarkdown(
              current.noteContents[notePath] ?? '',
              source,
              highlight,
              { insertionOrder: highlightInsertionOrder },
            );
            current.noteContents[notePath] = updated;
            current.updatedAtByNote[notePath] = timestamp;
            emitNoteUpdated(notePath, updated);
          }
          emitProjectUpdated();
          return structuredClone(highlight);
        }),

      update: (sourceId, id, changes) =>
        withLatency('highlights.update', () => {
          const current = requireProject();
          const source = current.project.sources.find(
            (item) => item.id === sourceId,
          );
          if (!source) throw new Error(`Source not found: ${sourceId}`);
          const highlight = source.highlights.find((item) => item.id === id);
          if (!highlight) throw new Error(`Highlight not found: ${id}`);
          const wasSynced = shouldSyncHighlightToNote(highlight);
          const timestamp = nowIso();
          Object.assign(highlight, changes, { updatedAt: timestamp });
          const syncToNote = shouldSyncHighlightToNote(highlight);
          if (syncToNote) {
            const notePath = allocateLinkedNotePath(current, source);
            const previous = current.noteContents[notePath] ?? '';
            const updated = upsertHighlightInMarkdown(
              previous,
              source,
              highlight,
              {
                onlyIfPresent: wasSynced && Boolean(previous),
                insertionOrder: highlightInsertionOrder,
              },
            );
            if (updated !== previous) {
              current.noteContents[notePath] = updated;
              current.updatedAtByNote[notePath] = timestamp;
              emitNoteUpdated(notePath, updated);
            }
          } else if (
            source.notePath &&
            source.notePath in current.noteContents
          ) {
            const previous = current.noteContents[source.notePath];
            const updated = upsertHighlightInMarkdown(
              previous,
              source,
              highlight,
              { onlyIfPresent: true },
            );
            if (updated !== previous) {
              current.noteContents[source.notePath] = updated;
              current.updatedAtByNote[source.notePath] = timestamp;
              emitNoteUpdated(source.notePath, updated);
            }
          }
          emitProjectUpdated();
          return structuredClone(highlight);
        }),

      delete: (sourceId, id) =>
        withLatency('highlights.delete', () => {
          const current = requireProject();
          const source = current.project.sources.find(
            (item) => item.id === sourceId,
          );
          if (!source) throw new Error(`Source not found: ${sourceId}`);
          source.highlights = source.highlights.filter(
            (item) => item.id !== id,
          );
          if (source.notePath && source.notePath in current.noteContents) {
            const updated = removeHighlightFromMarkdown(
              current.noteContents[source.notePath],
              id,
            );
            current.noteContents[source.notePath] = updated;
            current.updatedAtByNote[source.notePath] = nowIso();
            emitNoteUpdated(source.notePath, updated);
          }
          emitProjectUpdated();
        }),
    },

    notes: {
      list: () =>
        withLatency('notes.list', () => buildNoteSummaries(requireProject())),

      readImage: (path) =>
        withLatency('notes.readImage', () => {
          const bytes = noteImageMap(requireProject()).get(path);
          if (!bytes) throw new Error(`Image not found: ${path}`);
          return new Uint8Array(bytes);
        }),

      importImage: (notePath, name, png) =>
        withLatency('notes.importImage', () => {
          const current = requireProject();
          if (!Object.hasOwn(current.noteContents, notePath))
            throw new Error(`Note not found: ${notePath}`);
          const stem =
            name.replace(/\.[^.]*$/, '').replace(/[^a-z0-9_-]+/gi, '-') ||
            'image';
          const path = `notes/assets/${stem}-${nextId('image')}.png`;
          noteImageMap(current).set(path, new Uint8Array(png));
          return path;
        }),

      read: (path) =>
        withLatency('notes.read', () => {
          const current = requireProject();
          if (!(path in current.noteContents)) {
            throw new Error(`Note not found: ${path}`);
          }
          return current.noteContents[path];
        }),

      create: (path, content = '', collectionId) =>
        withLatency('notes.create', () => {
          const current = requireProject();
          if (path in current.noteContents) {
            throw new Error(`Note already exists: ${path}`);
          }
          if (
            current.project.sources.some(
              (item) => item.notePath?.toLowerCase() === path.toLowerCase(),
            )
          ) {
            throw new Error(`Note path is already linked to a source: ${path}`);
          }
          if (
            collectionId &&
            !current.project.noteCollections.some(
              (entry) => entry.id === collectionId,
            )
          ) {
            throw new Error('Collection not found.');
          }
          current.noteContents[path] = buildNoteSummaries(current).some(
            (note) =>
              note.linkId === path ||
              note.links?.some((link) => link.id === path),
          )
            ? withNoteIdentity(content, crypto.randomUUID())
            : content;
          current.updatedAtByNote[path] = nowIso();
          if (collectionId) {
            current.project.noteCollectionIds[path] = [collectionId];
          }
          emitProjectUpdated();
          const summary = buildNoteSummaries(current).find(
            (item) => item.path === path,
          );
          if (!summary) throw new Error(`Failed to create note: ${path}`);
          return summary;
        }),

      write: (path, content) =>
        withLatency('notes.write', () => {
          const current = requireProject();
          current.noteContents[path] = content;
          current.updatedAtByNote[path] = nowIso();
          savedLog.push({ kind: 'note', path, content, at: Date.now() });
          emitProjectUpdated();
          const summary = buildNoteSummaries(current).find(
            (item) => item.path === path,
          );
          if (!summary) throw new Error(`Note not found: ${path}`);
          return summary;
        }),

      updateCollections: (path, collectionIds) =>
        withLatency('notes.updateCollections', () => {
          const current = requireProject();
          if (current.project.sources.some((item) => item.notePath === path)) {
            throw new Error(
              'Linked notes cannot be assigned to note collections.',
            );
          }
          for (const id of collectionIds) {
            if (
              !current.project.noteCollections.some((entry) => entry.id === id)
            ) {
              throw new Error('Collection not found.');
            }
          }
          current.project.noteCollectionIds[path] = [...new Set(collectionIds)];
          emitProjectUpdated();
          const summary = buildNoteSummaries(current).find(
            (item) => item.path === path,
          );
          if (!summary) throw new Error(`Note not found: ${path}`);
          return summary;
        }),

      rename: (path, newPath) =>
        withLatency('notes.rename', () => {
          const current = requireProject();
          if (!(path in current.noteContents)) {
            throw new Error(`Note not found: ${path}`);
          }
          if (newPath in current.noteContents && newPath !== path) {
            throw new Error(`Note already exists: ${newPath}`);
          }
          if (
            current.project.sources.some(
              (item) =>
                item.notePath !== path &&
                item.notePath?.toLowerCase() === newPath.toLowerCase(),
            )
          ) {
            throw new Error(
              `Note path is already linked to a source: ${newPath}`,
            );
          }
          current.noteContents[newPath] = withNoteIdentity(
            renameLeadingNoteHeading(
              current.noteContents[path],
              path.split('/').at(-1)?.replace(/\.md$/i, '') ?? '',
              newPath.split('/').at(-1)?.replace(/\.md$/i, '') ?? '',
            ),
            path,
          );
          delete current.noteContents[path];
          current.updatedAtByNote[newPath] = nowIso();
          delete current.updatedAtByNote[path];
          if (current.project.noteCollectionIds[path]) {
            current.project.noteCollectionIds[newPath] =
              current.project.noteCollectionIds[path];
            delete current.project.noteCollectionIds[path];
          }
          for (const source of current.project.sources) {
            if (source.notePath === path) source.notePath = newPath;
          }
          emitProjectUpdated();
          const summary = buildNoteSummaries(current).find(
            (item) => item.path === newPath,
          );
          if (!summary) throw new Error(`Failed to rename note: ${newPath}`);
          return summary;
        }),

      delete: (path) =>
        withLatency('notes.delete', () => {
          const current = requireProject();
          delete current.noteContents[path];
          delete current.updatedAtByNote[path];
          delete current.project.noteCollectionIds[path];
          for (const source of current.project.sources) {
            if (source.notePath === path) source.notePath = undefined;
          }
          emitProjectUpdated();
        }),

      reveal: (path) =>
        withLatency('notes.reveal', () => {
          const current = requireProject();
          if (!(path in current.noteContents)) {
            throw new Error(`Note not found: ${path}`);
          }
        }),
    },

    typst: {
      bibliography: async () =>
        generateBibtex(requireProject().project.sources),
      list: () =>
        withLatency('typst.list', () => buildTypstSummaries(requireProject())),

      read: (path) =>
        withLatency('typst.read', () => {
          const current = requireProject();
          if (!(path in current.typstContents)) {
            throw new Error(`Typst file not found: ${path}`);
          }
          return current.typstContents[path];
        }),

      readAsset: (path) =>
        withLatency('typst.readAsset', () => {
          validateTypstPath(path);
          const current = requireProject();
          if (Object.hasOwn(current.typstContents, path))
            return new TextEncoder().encode(current.typstContents[path]);
          const bytes = current.typstAssets[path];
          if (!bytes) throw new Error(`File not found: ${path}`);
          return new Uint8Array(bytes);
        }),

      importImage: (filePath, png) =>
        withLatency('typst.importImage', () => {
          const current = requireProject();
          if (!Object.hasOwn(current.typstContents, filePath))
            throw new Error(`Typst file not found: ${filePath}`);
          const folder = filePath.slice(0, filePath.lastIndexOf('/'));
          const path = `${folder}/clipboard-image-${nextId('image')}.png`;
          current.typstAssets[path] = new Uint8Array(png);
          current.updatedAtByAsset[path] = nowIso();
          emitProjectUpdated();
          return path;
        }),

      createFolder: (path) =>
        withLatency('typst.createFolder', () => {
          validateTypstPath(path);
          const current = requireProject();
          if (current.typstFolders.includes(path))
            throw new Error(`Folder already exists: ${path}`);
          ensureTypstFolders(current, path);
          emitProjectUpdated();
          return { path, name: path.split('/').at(-1) ?? path };
        }),

      create: (path, content = '') =>
        withLatency('typst.create', () => {
          const current = requireProject();
          validateTypstPath(path);
          if (typstKind(current, path))
            throw new Error(`Typst file already exists: ${path}`);
          ensureTypstFolders(current, path.slice(0, path.lastIndexOf('/')));
          current.typstContents[path] = content;
          current.updatedAtByTypst[path] = nowIso();
          emitProjectUpdated();
          const summary: TypstFileSummary | undefined = buildTypstSummaries(
            current,
          ).find((item) => item.path === path);
          if (!summary) throw new Error(`Failed to create Typst file: ${path}`);
          return summary;
        }),

      write: (path, content) =>
        withLatency('typst.write', () => {
          const current = requireProject();
          current.typstContents[path] = content;
          current.updatedAtByTypst[path] = nowIso();
          savedLog.push({ kind: 'typst', path, content, at: Date.now() });
          window.dispatchEvent(
            new CustomEvent('ziegel-harness:typst-saved', {
              detail: { path, content },
            }),
          );
          emitProjectUpdated();
          const summary = buildTypstSummaries(current).find(
            (item) => item.path === path,
          );
          if (!summary) throw new Error(`Typst file not found: ${path}`);
          return summary;
        }),

      rename: (path, newPath) =>
        withLatency('typst.rename', () => {
          const current = requireProject();
          if (
            typstKind(current, path) !== 'typst' ||
            !newPath.toLowerCase().endsWith('.typ')
          )
            throw new Error(`Invalid Typst file rename: ${path} to ${newPath}`);
          moveTypst(path, newPath);
          const summary = buildTypstSummaries(current).find(
            (item) => item.path === newPath,
          );
          if (!summary) throw new Error(`Typst file not found: ${newPath}`);
          return summary;
        }),

      move: (path, newPath) =>
        withLatency('typst.move', () => moveTypst(path, newPath)),

      delete: (path) =>
        withLatency('typst.delete', () => {
          validateTypstPath(path);
          const current = requireProject();
          if (!typstKind(current, path))
            throw new Error(`File not found: ${path}`);
          rewriteTypstPaths(current.typstContents, path);
          rewriteTypstPaths(current.typstAssets, path);
          rewriteTypstPaths(current.updatedAtByTypst, path);
          rewriteTypstPaths(current.updatedAtByAsset, path);
          current.typstFolders = current.typstFolders.filter(
            (folder) => folder !== path && !folder.startsWith(`${path}/`),
          );
          emitProjectUpdated();
        }),

      importFiles: () => withLatency('typst.importFiles', () => []),

      importPaths: (paths, targetFolder) =>
        withLatency('typst.importPaths', () =>
          importTypstPaths(paths, targetFolder),
        ),

      openExternal: (path) =>
        withLatency('typst.openExternal', () => {
          externalLinks.push({
            url: resolveMockTypstPath(path),
            at: Date.now(),
          });
        }),

      reveal: (path) =>
        withLatency('typst.reveal', () => {
          resolveMockTypstPath(path);
        }),

      exportPdf: (path) =>
        withLatency('typst.exportPdf', () => {
          lspCalls.push({ method: 'exportPdf', path, at: Date.now() });
          return { success: true, diagnostics: [] };
        }),

      lspOpen: (path, text, version) =>
        withLatency('typst.lspOpen', () => {
          lspCalls.push({
            method: 'lspOpen',
            path,
            args: { version, length: text.length },
            at: Date.now(),
          });
        }),

      lspChange: (path, text, version) =>
        withLatency('typst.lspChange', () => {
          lspCalls.push({
            method: 'lspChange',
            path,
            args: { version, length: text.length },
            at: Date.now(),
          });
        }),

      lspSave: (path, text) =>
        withLatency('typst.lspSave', () => {
          lspCalls.push({
            method: 'lspSave',
            path,
            args: { length: text?.length },
            at: Date.now(),
          });
        }),

      lspClose: (path) =>
        withLatency('typst.lspClose', () => {
          lspCalls.push({ method: 'lspClose', path, at: Date.now() });
        }),

      lspComplete: (path, position, triggerCharacter) =>
        withLatency('typst.lspComplete', () => {
          lspCalls.push({
            method: 'lspComplete',
            path,
            args: { position, triggerCharacter },
            at: Date.now(),
          });
          return [
            {
              label: 'heading',
              kind: 3,
              detail: 'fn heading(level: int, body)',
              documentation: 'A section heading.',
              insertText: `heading(\${1:body})`,
              insertTextFormat: 2,
            },
            {
              label: 'figure',
              kind: 3,
              detail: 'fn figure(body, caption: content)',
              documentation: 'A figure with optional caption.',
              insertText: `figure(\${1:body}, caption: [\${2:Caption}])`,
              insertTextFormat: 2,
            },
          ];
        }),

      lspHover: (path, position) =>
        withLatency('typst.lspHover', () => {
          lspCalls.push({
            method: 'lspHover',
            path,
            args: { position },
            at: Date.now(),
          });
          return {
            contents:
              '**Typst symbol** (mock LSP hover)\n\nHover info provided by Ziegel UI harness.',
          };
        }),

      lspSignatureHelp: (path, position, triggerCharacter) =>
        withLatency('typst.lspSignatureHelp', () => {
          lspCalls.push({
            method: 'lspSignatureHelp',
            path,
            args: { position, triggerCharacter },
            at: Date.now(),
          });
          return null;
        }),

      lspDefinition: (path, position) =>
        withLatency('typst.lspDefinition', () => {
          lspCalls.push({
            method: 'lspDefinition',
            path,
            args: { position },
            at: Date.now(),
          });
          const current = activeProject();
          const line =
            current?.typstContents[path]?.split('\n')[position.line] ?? '';
          const citeMatch = /@([a-zA-Z0-9_-]+)/.exec(line);
          if (citeMatch) {
            return {
              kind: 'bib' as const,
              citekey: citeMatch[1],
              line: 1,
              column: 1,
            };
          }
          if (line.includes('chapter.typ')) {
            return {
              kind: 'typst' as const,
              path: 'typst/chapter.typ',
              line: 3,
              column: 1,
            };
          }
          return null;
        }),

      lspFormat: (path) =>
        withLatency('typst.lspFormat', () => {
          lspCalls.push({ method: 'lspFormat', path, at: Date.now() });
          return [];
        }),

      previewStart: (path) =>
        withLatency('typst.previewStart', () => {
          const taskId = `preview-${previewTaskCounter++}`;
          lspCalls.push({
            method: 'previewStart',
            path,
            args: { taskId },
            at: Date.now(),
          });
          const url = `${window.location.origin}/__harness/preview.html?path=${encodeURIComponent(path)}&taskId=${encodeURIComponent(taskId)}`;
          const projectId = seed.activeProjectId;
          if (projectId) {
            queueMicrotask(() => {
              for (const listener of listeners.typstPreviewStatus) {
                listener({ projectId, path, status: 'ready' });
              }
            });
          }
          return { url, taskId };
        }),

      previewKill: (path) =>
        withLatency('typst.previewKill', () => {
          lspCalls.push({ method: 'previewKill', path, at: Date.now() });
        }),

      previewScroll: (sourcePath, position, previewPath) =>
        withLatency('typst.previewScroll', () => {
          lspCalls.push({
            method: 'previewScroll',
            path: sourcePath,
            args: { position, previewPath },
            at: Date.now(),
          });
        }),
    },

    toolchains: {
      install: <T extends ToolchainId>(
        tool: T,
      ): Promise<ToolchainInstallResultMap[T]> =>
        withLatency('toolchains.install', () => {
          for (const listener of listeners.toolchainProgress) {
            listener({
              tool,
              stage: 'downloading',
              receivedBytes: 500_000,
              totalBytes: 1_000_000,
              message: 'Downloading mock toolchain...',
            });
          }
          if (tool === 'embeddings') {
            for (const listener of listeners.toolchainProgress) {
              listener({
                tool,
                stage: 'probing',
                message: 'Verifying runtime…',
              });
            }
            const current = activeProject();
            const totalSources = current?.project.sources.length ?? 0;
            embeddingsAvailability = {
              ...embeddingsAvailability,
              available: true,
              installed: true,
              enabled: true,
              binaryFound: true,
              modelFound: true,
              backend: 'cpu',
              probeLatencyMs: 42,
              indexing: {
                state: 'idle',
                totalSources,
                indexedSources: totalSources,
                indexedPassages: totalSources * 3,
              },
            };
            for (const listener of listeners.toolchainProgress) {
              listener({ tool, stage: 'done', message: 'Installed' });
            }
            for (const listener of listeners.embeddingsStatusUpdated) {
              listener(structuredClone(embeddingsAvailability));
            }
            return structuredClone(
              embeddingsAvailability,
            ) as ToolchainInstallResultMap[T];
          }
          noscoSettings = { noscoSource: 'managed' };
          noscoAvailability = {
            available: true,
            binaryFound: true,
            modelsFound: true,
            version: '0.4.0-harness',
            binaryPath: '/harness/bin/nosco',
            modelsPath: '/harness/models/nosco',
            modelMode: 'full',
            source: 'managed',
            canInspect: true,
          };
          for (const listener of listeners.toolchainProgress) {
            listener({ tool, stage: 'done', message: 'Installed' });
          }
          for (const listener of listeners.noscoAvailabilityUpdated) {
            listener(structuredClone(noscoAvailability));
          }
          return structuredClone(
            noscoAvailability,
          ) as ToolchainInstallResultMap[T];
        }),

      uninstall: (tool) =>
        withLatency('toolchains.uninstall', () => {
          if (tool === 'embeddings') {
            embeddingsAvailability = {
              ...embeddingsAvailability,
              available: false,
              installed: false,
              enabled: false,
              binaryFound: false,
              modelFound: false,
              backend: undefined,
              probeLatencyMs: undefined,
              indexing: {
                state: 'idle',
                indexedSources: 0,
                totalSources: activeProject()?.project.sources.length ?? 0,
                indexedPassages: 0,
              },
            };
            for (const listener of listeners.embeddingsStatusUpdated) {
              listener(structuredClone(embeddingsAvailability));
            }
            return;
          }
          if (noscoSettings.noscoSource === 'external') return;
          noscoAvailability = {
            available: false,
            binaryFound: false,
            modelsFound: false,
            modelMode: 'none',
            source: 'managed',
          };
          for (const listener of listeners.noscoAvailabilityUpdated) {
            listener(structuredClone(noscoAvailability));
          }
        }),

      onProgress: (listener) =>
        subscribeTo(listeners.toolchainProgress, listener),
    },

    setup: {
      getState: () =>
        withLatency('setup.getState', () => ({
          completed: setupCompleted,
          nosco: structuredClone(noscoAvailability),
        })),
      complete: () =>
        withLatency('setup.complete', () => {
          setupCompleted = true;
        }),
    },

    connector: {
      status: () =>
        withLatency('connector.status', () => ({
          ok: true,
          app: 'ziegel' as const,
          version: '0.1.0-harness',
          authenticated: true,
          activeProjectId: seed.activeProjectId ?? undefined,
          projects: Object.values(seed.projects).map((item) => ({
            id: item.id,
            name: item.project.meta.name,
            path: item.path,
            collections: item.project.collections.map(({ id, name }) => ({
              id,
              name,
            })),
          })),
        })),
      getToken: () =>
        withLatency('connector.getToken', () => 'harness-connector-token'),
    },

    annotations: {
      getHighlightInsertionOrder: () =>
        withLatency(
          'annotations.getHighlightInsertionOrder',
          () => highlightInsertionOrder,
        ),
      setHighlightInsertionOrder: (order) =>
        withLatency('annotations.setHighlightInsertionOrder', () => {
          highlightInsertionOrder = order;
        }),
    },

    shell: {
      openExternal: (url) =>
        withLatency('shell.openExternal', () => {
          externalLinks.push({ url, at: Date.now() });
        }),
      revealProject: () => withLatency('shell.revealProject', () => undefined),
      setWindowTheme: () =>
        withLatency('shell.setWindowTheme', () => undefined),
      getAppInfo: () =>
        withLatency('shell.getAppInfo', () => ({
          version: '0.1.0-harness',
          authenticated: true,
          electron: 'harness',
          platform: 'linux',
        })),
    },

    spellcheck: {
      isWordMisspelled: (word) => {
        if (!spellcheckEnabled) return false;
        const lower = word.toLowerCase();
        if (spellcheckWords.has(lower)) return false;
        return Object.hasOwn(mockMisspellings, lower);
      },
      getWordSuggestions: (word) => {
        const lower = word.toLowerCase();
        return mockMisspellings[lower] ? [...mockMisspellings[lower]] : [];
      },
      getState: () =>
        withLatency('spellcheck.getState', () => spellcheckSnapshot()),
      setEnabled: (enabled) =>
        withLatency('spellcheck.setEnabled', () => {
          spellcheckEnabled = enabled;
          return emitSpellcheckUpdated();
        }),
      setLanguages: (languages) =>
        withLatency('spellcheck.setLanguages', () => {
          spellcheckLanguages = languages.filter((code) =>
            spellcheckAvailableLanguages.includes(code),
          );
          return emitSpellcheckUpdated();
        }),
      setDocumentLanguage: (language) =>
        withLatency('spellcheck.setDocumentLanguage', () => {
          spellcheckDocLanguage = language
            ? (spellcheckAvailableLanguages.find(
                (code) =>
                  code.toLowerCase() === language.toLowerCase() ||
                  code.toLowerCase().startsWith(`${language.toLowerCase()}-`),
              ) ?? null)
            : null;
          return emitSpellcheckUpdated();
        }),
      addWord: (word) =>
        withLatency('spellcheck.addWord', () => {
          const trimmed = word.trim();
          if (trimmed) spellcheckWords.add(trimmed.toLowerCase());
          return emitSpellcheckUpdated();
        }),
      removeWord: (word) =>
        withLatency('spellcheck.removeWord', () => {
          spellcheckWords.delete(word.trim().toLowerCase());
          return emitSpellcheckUpdated();
        }),
    },

    import: {
      cancelInspection: async () => {},
      detectZotero: () =>
        withLatency('import.detectZotero', (): ZoteroDetectionResult => {
          const inspection = mockZoteroInspection();
          return { installations: [inspection.installation], inspection };
        }),
      pickZoteroDir: () =>
        withLatency('import.pickZoteroDir', () =>
          mockZoteroInspection('/harness/Zotero-Custom'),
        ),
      pickZoteroAttachmentDir: (dataDir) =>
        withLatency('import.pickZoteroAttachmentDir', () => {
          mockZoteroBasePaths.set(dataDir, '/harness/Zotero-Linked');
          return mockZoteroInspection(dataDir);
        }),
      inspectZoteroDir: (dataDir) =>
        withLatency('import.inspectZoteroDir', () =>
          mockZoteroInspection(dataDir),
        ),
      runZotero: async (request): Promise<ZoteroImportSummary> => {
        const { jobId, controller } = registerMockImportJob(request.jobId);
        const committedProjects: ZoteroImportSummary['projects'] = [];
        try {
          const initialActiveId =
            request.mode === 'current-project'
              ? seed.activeProjectId
              : undefined;
          if (request.mode === 'current-project' && !initialActiveId) {
            throw new Error(
              'Open a project first to import into the current project.',
            );
          }
          if (
            request.mode === 'current-project' &&
            request.targetProjectId &&
            initialActiveId !== request.targetProjectId
          ) {
            throw new Error('Active project changed before import started.');
          }

          const inspection = mockZoteroInspection(request.dataDir);
          const libs = request.libraryIds
            ? inspection.libraries.filter((l) =>
                request.libraryIds?.includes(l.libraryId),
              )
            : inspection.libraries;
          const batchNames =
            request.mode === 'current-project'
              ? [
                  (initialActiveId
                    ? seed.projects[initialActiveId]?.project.meta.name
                    : undefined) ?? 'Project',
                ]
              : request.mode === 'monoproject'
                ? [request.monoprojectName?.trim() || 'Zotero Library']
                : request.mode === 'per-collection'
                  ? libs.flatMap((l) => {
                      const explicit = request.allCollections
                        ? undefined
                        : request.collectionIdsByLibrary?.[l.libraryId];
                      const selectedIds = new Set(
                        explicit !== undefined
                          ? explicit
                          : l.collections.map((c) => c.collectionId),
                      );
                      if (
                        (request.includeSubcollections ?? true) &&
                        explicit !== undefined
                      ) {
                        for (let grew = true; grew; ) {
                          grew = false;
                          for (const c of l.collections) {
                            if (
                              c.parentCollectionId !== null &&
                              selectedIds.has(c.parentCollectionId) &&
                              !selectedIds.has(c.collectionId)
                            ) {
                              selectedIds.add(c.collectionId);
                              grew = true;
                            }
                          }
                        }
                      }
                      const selectedCols = l.collections.filter((c) =>
                        selectedIds.has(c.collectionId),
                      );
                      const targets =
                        request.collectionGranularity === 'every'
                          ? selectedCols
                          : selectedCols.filter(
                              (c) =>
                                c.parentCollectionId === null ||
                                !selectedIds.has(c.parentCollectionId),
                            );
                      return targets.map((c) => c.name);
                    })
                  : libs.map((l) => l.name);
          if (!batchNames.length)
            throw new Error('No items match the current Zotero selection.');

          emitImportProgress({
            jobId,
            stage: 'reading',
            current: 0,
            total: batchNames.length,
            message: 'Reading local Zotero database…',
          });
          await withLatency('import.runZotero', () => undefined);

          for (const [idx, name] of batchNames.entries()) {
            if (controller.signal.aborted) throw new Error('Import cancelled.');
            emitImportProgress({
              jobId,
              stage: 'creating',
              current: idx,
              total: batchNames.length,
              projectIndex: idx + 1,
              projectCount: batchNames.length,
              projectName: name,
            });
            await withLatency('import.runZotero.stage', () => undefined);
            if (controller.signal.aborted) throw new Error('Import cancelled.');

            const isNew = request.mode !== 'current-project';
            const existingProject =
              !isNew && initialActiveId
                ? seed.projects[initialActiveId]
                : undefined;
            if (!isNew && !existingProject) {
              throw new Error('Active project is no longer available.');
            }
            const id = isNew ? nextId('proj') : (existingProject?.id ?? '');
            const createdAt = nowIso();
            const target: ScenarioProjectState = existingProject
              ? structuredClone(existingProject)
              : {
                  id,
                  path: `${projectsDirCustom ?? projectsDirDefault}/${name.toLowerCase().replace(/[^a-z0-9]+/g, '-') || id}`,
                  project: {
                    meta: {
                      id,
                      name,
                      createdAt,
                      updatedAt: createdAt,
                      version: 1,
                    },
                    collections: [],
                    noteCollections: [],
                    noteCollectionIds: {},
                    sources: [],
                  },
                  noteContents: {},
                  typstContents: {},
                  typstAssets: {},
                  typstFolders: [],
                  updatedAtByAsset: {},
                  pdfs: {},
                  semanticIndices: {},
                  updatedAtByNote: {},
                  updatedAtByTypst: {},
                };

            const citekey = generateCitekey(
              {
                title: `${name} Reference`,
                authors: [{ kind: 'person', first: 'Ashish', last: 'Vaswani' }],
                year: '2017',
              },
              new Set(target.project.sources.map((s) => s.citekey)),
            );
            const hasPdf = request.includeAttachments !== false;
            const pdfPath = `pdfs/${citekey}.pdf`;
            if (hasPdf) target.pdfs[pdfPath] = SAMPLE_PDF_PRIMARY;
            target.project.sources.push({
              id: nextId('src'),
              citekey,
              title: `${name} Reference`,
              authors: [{ kind: 'person', first: 'Ashish', last: 'Vaswani' }],
              year: '2017',
              type: 'article',
              tags: ['zotero-import'],
              collectionIds: [],
              highlights: [],
              ...(hasPdf
                ? {
                    attachment: {
                      kind: 'pdf',
                      path: pdfPath,
                      sha256: mockHash(citekey),
                    },
                  }
                : {}),
              createdAt,
              updatedAt: createdAt,
            });

            emitImportProgress({
              jobId,
              stage: 'importing',
              current: idx + 1,
              total: batchNames.length,
              projectIndex: idx + 1,
              projectCount: batchNames.length,
              projectName: name,
              label: `${name} Reference`,
            });
            await withLatency('import.runZotero.item', () => undefined);
            if (controller.signal.aborted) throw new Error('Import cancelled.');
            if (!isNew && seed.activeProjectId !== initialActiveId)
              throw new Error('Active project changed during import.');

            seed.projects[target.id] = target;
            if (isNew) updateRecentEntry(target);
            committedProjects.push({
              id: target.id,
              name: target.project.meta.name,
              path: target.path,
              importedSources: 1,
              mergedSources: 0,
              skippedDuplicates: 0,
              attachmentsImported: hasPdf ? 1 : 0,
              highlightsImported: 0,
              notesImported: 0,
            });
          }

          if (request.mode === 'current-project') emitProjectUpdated();
          emitImportProgress({
            jobId,
            stage: 'done',
            current: batchNames.length,
            total: batchNames.length,
            projectCount: batchNames.length,
          });
          return {
            jobId,
            mode: request.mode,
            projects: committedProjects,
            totals: {
              projectsCreated:
                request.mode === 'current-project'
                  ? 0
                  : committedProjects.length,
              collectionsCreated: 0,
              importedSources: committedProjects.length,
              mergedSources: 0,
              skippedDuplicates: 0,
              attachmentsImported: committedProjects.reduce(
                (s, p) => s + p.attachmentsImported,
                0,
              ),
              failedAttachments: 0,
              missingAttachments: 0,
              highlightsImported: 0,
              notesImported: 0,
            },
            openedProjectId:
              request.mode === 'current-project'
                ? (initialActiveId ?? undefined)
                : undefined,
          };
        } catch (error) {
          const message =
            error instanceof Error ? error.message : 'Zotero import failed.';
          emitImportProgress({
            jobId,
            stage: controller.signal.aborted ? 'cancelled' : 'error',
            current: 0,
            total: 0,
            message,
          });
          throw new Error(message);
        } finally {
          activeMockImports.delete(jobId);
        }
      },
      cancel: (jobId) =>
        withLatency('import.cancel', () => {
          const controller = activeMockImports.get(jobId);
          if (!controller) return false;
          controller.abort();
          return true;
        }),
      pickReferenceFiles: () =>
        withLatency('import.pickReferenceFiles', () => [
          '/harness/imports/references.bib',
        ]),
      importReferenceFiles: async (
        request,
      ): Promise<ReferenceFileImportSummary> => {
        const { jobId, controller } = registerMockImportJob(
          request.jobId ?? nextId('refimport'),
        );
        try {
          const initialActiveId = seed.activeProjectId;
          if (!initialActiveId) throw new Error('Open a project first.');
          if (
            request.targetProjectId &&
            initialActiveId !== request.targetProjectId
          ) {
            throw new Error('Active project changed before import started.');
          }
          await withLatency('import.importReferenceFiles', () => undefined);
          if (controller.signal.aborted) throw new Error('Import cancelled.');
          if (seed.activeProjectId !== initialActiveId)
            throw new Error('Active project changed during import.');
          const current = seed.projects[initialActiveId];
          if (!current) throw new Error('Open a project first.');
          if (
            request.targetCollectionId &&
            !current.project.collections.some(
              (c) => c.id === request.targetCollectionId,
            )
          ) {
            throw new Error('Selected collection no longer exists.');
          }

          const entries: ImportedReferenceEntry[] = [];
          if (request.inline) {
            const parsed =
              request.inline.format === 'ris'
                ? parseRis(request.inline.content)
                : request.inline.format === 'csl-json'
                  ? parseCslJson(request.inline.content)
                  : parseBibtex(request.inline.content);
            if (!parsed.some((e) => e.source.title?.trim())) {
              throw new Error(
                'No valid reference entries with titles were found in the pasted text.',
              );
            }
            entries.push(...parsed);
          }
          for (const filePath of request.filePaths ?? []) {
            entries.push({
              source: {
                title: `Imported Reference (${filePath.split(/[\\/]/).at(-1) ?? 'file'})`,
                authors: [{ kind: 'person', first: 'Alan', last: 'Turing' }],
                year: '1950',
                type: 'article',
                tags: [],
              },
            });
          }

          const titled = entries.filter((e) => e.source.title?.trim());
          if (!titled.length)
            throw new Error(
              'No valid reference entries with titles were found.',
            );
          let importedSources = 0;
          let skippedDuplicates = 0;
          let mergedSources = 0;
          const usedKeys = new Set(
            current.project.sources.map((s) => s.citekey),
          );
          const policy = request.duplicatePolicy ?? 'skip';
          for (const { source } of titled) {
            const title = source.title?.trim() ?? '';
            if (!title) continue;
            const existing = current.project.sources.find(
              (s) => s.title.toLowerCase() === title.toLowerCase(),
            );
            if (existing && policy === 'skip') {
              skippedDuplicates++;
              continue;
            }
            if (existing && policy === 'merge') {
              if (!existing.doi && source.doi) existing.doi = source.doi;
              mergedSources++;
              continue;
            }
            const citekey =
              source.citekey && !usedKeys.has(source.citekey)
                ? source.citekey
                : generateCitekey(
                    { title, authors: source.authors ?? [], year: source.year },
                    usedKeys,
                  );
            usedKeys.add(citekey);
            current.project.sources.push({
              id: nextId('src'),
              citekey,
              title,
              authors: source.authors ?? [],
              year: source.year,
              venue: source.venue,
              doi: source.doi,
              arxivId: source.arxivId,
              pmid: source.pmid,
              pmcid: source.pmcid,
              isbn: source.isbn,
              url: source.url,
              abstract: source.abstract,
              type: source.type ?? 'article',
              tags: source.tags ?? [],
              collectionIds: request.targetCollectionId
                ? [request.targetCollectionId]
                : [],
              highlights: [],
              createdAt: nowIso(),
              updatedAt: nowIso(),
            });
            importedSources++;
          }
          emitProjectUpdated();
          return {
            jobId,
            importedSources,
            mergedSources,
            skippedDuplicates,
            collectionsCreated: 0,
            attachmentsImported: 0,
            failedAttachments: 0,
          };
        } finally {
          activeMockImports.delete(jobId);
        }
      },
    },

    events: {
      onImportProgress: (listener) =>
        subscribeTo(listeners.importProgress, listener),
      onSpellcheckUpdated: (listener) =>
        subscribeTo(listeners.spellcheckUpdated, listener),
      onSyncAccountUpdated: () => () => {},
      onSyncStatusUpdated: () => () => {},
      onSyncTextDelta: () => () => {},
      onSyncEphemeral: () => () => {},
      onSyncDeepLink: () => () => {},
      onSyncNotification: () => () => {},
      onSemanticIndexUpdated: (listener) =>
        subscribeTo(listeners.semanticIndexUpdated, listener),
      onNoscoAvailabilityUpdated: (listener) =>
        subscribeTo(listeners.noscoAvailabilityUpdated, listener),
      onCitationEnrichmentUpdated: (listener) =>
        subscribeTo(listeners.citationEnrichmentUpdated, listener),
      onEmbeddingsStatusUpdated: (listener) =>
        subscribeTo(listeners.embeddingsStatusUpdated, listener),
      onSourceUpgraded: (listener) =>
        subscribeTo(listeners.sourceUpgraded, listener),
      onPdfFetchStatus: (listener) =>
        subscribeTo(listeners.pdfFetchStatus, listener),
      onProjectUpdated: (listener) =>
        subscribeTo(listeners.projectUpdated, listener),
      onNoteUpdated: (listener) => subscribeTo(listeners.noteUpdated, listener),
      onTypstDiagnostics: (listener) =>
        subscribeTo(listeners.typstDiagnostics, listener),
      onTypstShowDocument: (listener) =>
        subscribeTo(listeners.typstShowDocument, listener),
      onTypstPreviewStatus: (listener) =>
        subscribeTo(listeners.typstPreviewStatus, listener),
    },
  };

  const controller: ZiegelHarnessController = {
    get scenario() {
      return scenarioName;
    },
    loadScenario(name) {
      if (!isHarnessScenarioName(name)) {
        throw new Error(`Unknown harness scenario: ${String(name)}`);
      }
      scenarioName = name;
      seed = createScenarioSeed(name);
      setupCompleted = seed.setupState.completed;
      if (seed.setupState.nosco) {
        noscoAvailability = structuredClone(seed.setupState.nosco);
      }
      seedLayoutStorage(seed.activeProjectId, seed.initialLayout, true);
      emitProjectUpdated();
    },
    setLatency(ms) {
      latencyMs = Math.max(0, Number(ms) || 0);
    },
    fail(operation, messageOrDisable, failOptions) {
      if (messageOrDisable === false) {
        failures.delete(operation);
        return;
      }
      failures.set(operation, {
        message: messageOrDisable,
        once: failOptions?.once ?? false,
      });
    },
    clearFailures() {
      failures.clear();
    },
    emit: {
      diagnostics(path, diagnostics) {
        const projectId = seed.activeProjectId;
        if (!projectId) return;
        const payload: TypstDiagnosticsEvent = { projectId, path, diagnostics };
        for (const listener of listeners.typstDiagnostics) listener(payload);
      },
      previewStatus(path, status, message) {
        const projectId = seed.activeProjectId;
        if (!projectId) return;
        const payload: TypstPreviewStatusEvent = {
          projectId,
          path,
          status,
          message,
        };
        for (const listener of listeners.typstPreviewStatus) listener(payload);
      },
      showDocument(path, line, column = 1) {
        const projectId = seed.activeProjectId;
        if (!projectId) return;
        const payload: TypstShowDocumentEvent = {
          projectId,
          path,
          line,
          column,
        };
        for (const listener of listeners.typstShowDocument) listener(payload);
      },
      projectUpdated(snapshot) {
        emitProjectUpdated(snapshot);
      },
      noteUpdated(path, content) {
        const current = activeProject();
        if (current && content !== null) {
          current.noteContents[path] = content;
          current.updatedAtByNote[path] = nowIso();
        }
        emitNoteUpdated(path, content);
      },
      toolchainProgress(event) {
        for (const listener of listeners.toolchainProgress) listener(event);
      },
      semanticIndexUpdated(sourceId, index) {
        const current = activeProject();
        if (!current) return;
        if (index) current.semanticIndices[sourceId] = index;
        else delete current.semanticIndices[sourceId];
        for (const listener of listeners.semanticIndexUpdated) {
          listener({ projectId: current.id, sourceId, index });
        }
      },
      embeddingsStatusUpdated(status) {
        embeddingsAvailability = structuredClone(status);
        for (const listener of listeners.embeddingsStatusUpdated) {
          listener(structuredClone(status));
        }
      },
      sourceUpgraded(source, provider = 'crossref') {
        const projectId = seed.activeProjectId;
        if (!projectId) return;
        for (const listener of listeners.sourceUpgraded) {
          listener({ projectId, source, provider });
        }
      },
      importProgress(event) {
        emitImportProgress(event);
      },
    },
    logs: {
      savedLog,
      externalLinks,
      lspCalls,
      clear() {
        savedLog.length = 0;
        externalLinks.length = 0;
        lspCalls.length = 0;
      },
    },
    getState() {
      const current = activeProject();
      return {
        scenario: scenarioName,
        latencyMs,
        activeProjectId: seed.activeProjectId,
        snapshot: current ? buildProjectSnapshot(current) : null,
        notes: current ? { ...current.noteContents } : {},
        typst: current ? { ...current.typstContents } : {},
        failures: Object.fromEntries(failures.entries()),
      };
    },
  };

  return { api, controller };
}

export function installZiegelHarness(): ZiegelHarnessController {
  const params = new URLSearchParams(window.location.search);
  const rawScenario = params.get('scenario');
  const scenario: HarnessScenarioName = isHarnessScenarioName(rawScenario)
    ? rawScenario
    : 'default';
  const rawLatency = params.get('latency');
  const parsedLatency =
    rawLatency !== null && Number.isFinite(Number(rawLatency))
      ? Number(rawLatency)
      : 20;

  const requestedTheme = params.get('theme');
  if (
    requestedTheme === 'light' ||
    requestedTheme === 'dark' ||
    requestedTheme === 'system'
  ) {
    try {
      localStorage.setItem('ziegel.theme', requestedTheme);
    } catch {
      // Ignore storage errors.
    }
  }

  const { api, controller } = createZiegelHarness({
    scenario,
    latencyMs: parsedLatency,
    forceLayout: rawScenario !== null || params.get('reset') === '1',
  });

  window.ziegel = api;
  window.__ziegelHarness = controller;
  return controller;
}
