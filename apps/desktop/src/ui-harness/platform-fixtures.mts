import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { LOCAL_READ_KEY, type SourceItem } from '@ziegel/shared';
import type { AppHandlerDependencies } from '../main/ipc-handlers';
import { NoscoError, NoscoService } from '../main/nosco-service';
import type { ProjectManager } from '../main/project-manager';
import type { SettingsStore } from '../main/settings-store';
import { SpellcheckService } from '../main/spellcheck-service';
import * as IPC from '../shared/ipc';
import type { ScenarioSeed } from './fixtures';
import { SAMPLE_PDF_PRIMARY } from './sample-pdf';
import type { HarnessPush } from './transport';

type Publish = (channel: HarnessPush['channel'], payload: unknown) => void;

export function createFixtureFetch(seed: ScenarioSeed): typeof fetch {
  const sources = Object.values(seed.projects).flatMap(
    ({ project }) => project.sources,
  );
  const crossref = (source: SourceItem) => ({
    DOI: source.doi,
    title: [source.title],
    type: 'journal-article',
    published: { 'date-parts': [[Number(source.year)]] },
    'container-title': [source.venue],
    author: source.authors.map((author) =>
      author.kind === 'person'
        ? { given: author.first, family: author.last }
        : { name: author.name },
    ),
  });
  const openAlexWorks = sources.map((source, index) => ({
    id: `https://openalex.org/W${1800000001 + index}`,
    doi: source.doi ? `https://doi.org/${source.doi}` : undefined,
    display_name: source.title,
    publication_year: Number(source.year),
    type: 'article',
    cited_by_count: 7 + index,
    authorships: source.authors.map((author) => ({
      author: {
        display_name:
          author.kind === 'person'
            ? [author.first, author.last].filter(Boolean).join(' ')
            : author.name,
      },
    })),
    referenced_works: index === 0 ? ['https://openalex.org/W1800000002'] : [],
  }));
  const fixtures: typeof fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === 'api.crossref.org') {
        const doi = decodeURIComponent(url.pathname.slice('/works/'.length));
        const match = sources.find(
          (source) => source.doi?.toLowerCase() === doi.toLowerCase(),
        );
        if (match) return Response.json({ message: crossref(match) });
        const query = url.searchParams
          .get('query.bibliographic')
          ?.toLowerCase();
        if (query)
          return Response.json({
            message: {
              items: sources
                .filter(({ title }) => title.toLowerCase().includes(query))
                .map(crossref),
            },
          });
      }
      if (url.hostname === 'api.openalex.org') {
        if (url.pathname === '/works') {
          const [filter, ...rest] = (
            url.searchParams.get('filter') ?? ''
          ).split(':');
          const values = rest.join(':').toLowerCase().split('|');
          const search =
            url.searchParams.get('search')?.toLowerCase() ?? values[0];
          const results = openAlexWorks.filter((work) => {
            switch (filter) {
              case 'doi':
                return work.doi && values.includes(work.doi.toLowerCase());
              case 'ids.openalex':
                return values.some((value) =>
                  work.id.toLowerCase().endsWith(value),
                );
              case 'cites':
                return work.referenced_works.some((id) =>
                  values.some((value) => id.toLowerCase().endsWith(value)),
                );
              default:
                return Boolean(
                  search && work.display_name.toLowerCase().includes(search),
                );
            }
          });
          return Response.json({ results, meta: { next_cursor: null } });
        }
        const match = openAlexWorks.find(
          (work) => work.doi && url.pathname === `/works/${work.doi}`,
        );
        if (match) return Response.json(match);
      }
      return new Response(null, { status: 404 });
    },
    { preconnect() {} },
  );
  return fixtures;
}

export class FixtureNosco extends NoscoService {
  private installed: boolean;

  constructor(
    private readonly settings: SettingsStore,
    private readonly root: string,
    private readonly seed: ScenarioSeed,
  ) {
    super();
    this.installed = Boolean(seed.setupState.nosco?.available);
  }

  setInstalled(installed: boolean) {
    this.installed = installed;
  }

  override async checkAvailability(): Promise<IPC.NoscoAvailability> {
    const {
      noscoSource = 'managed',
      noscoBinaryPath,
      noscoModelsPath,
    } = await this.settings.get();
    const available =
      noscoSource === 'managed' ? this.installed : Boolean(noscoBinaryPath);
    return {
      available,
      binaryFound: available,
      modelsFound: available,
      version: available ? '0.4.0-harness' : undefined,
      binaryPath:
        noscoSource === 'managed'
          ? join(this.root, 'bin/nosco')
          : noscoBinaryPath,
      modelsPath: noscoModelsPath ?? join(this.root, 'models'),
      modelMode: available ? 'full' : 'none',
      source: noscoSource,
      canInspect: available,
    };
  }

  override async processFulltext(pdfPath: string) {
    if (!(await this.checkAvailability()).available)
      throw new NoscoError(
        'binary-missing',
        'Install managed Nosco in Settings.',
      );
    for (const project of Object.values(this.seed.projects)) {
      const matched = project.project.sources.find(
        ({ attachment }) =>
          attachment && join(project.path, attachment.path) === pdfPath,
      );
      const index = matched && project.semanticIndices[matched.id];
      if (index) return index.document;
    }
    return {
      schema_version: 2 as const,
      physical_page_count: 1,
      sampled_pages: 1,
      failed_pages: [],
      extraction_status: 'complete' as const,
      page_labels: null,
      xmp_diagnostics: [],
      header: { schema_version: 2 as const },
    };
  }

  override async inspectPdf(): ReturnType<NoscoService['inspectPdf']> {
    throw new NoscoError(
      'binary-missing',
      'No inspection fixture for this PDF.',
    );
  }

  override async parseCitation(): ReturnType<NoscoService['parseCitation']> {
    throw new NoscoError('parse-failed', 'No parsed citation fixture matched.');
  }
}

export function fixtureTools(nosco: FixtureNosco, publish: Publish) {
  let embeddings: IPC.EmbeddingsAvailability = {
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
      recommended: true,
      platform: 'linux/x64',
      totalMemoryBytes: 16 * 1024 ** 3,
      cpuCores: 8,
      hasSimd: true,
      toolsDiskFreeBytes: 20 * 1024 ** 3,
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
  const emit = () => {
    publish(IPC.EMBEDDINGS_STATUS_UPDATED, embeddings);
    return embeddings;
  };
  const progress = (event: IPC.ToolchainProgressEvent) =>
    publish(IPC.TOOLCHAIN_PROGRESS, event);
  const updateInstallation = (installed: boolean) => {
    embeddings = {
      ...embeddings,
      installed,
      available: installed,
      binaryFound: installed,
      modelFound: installed,
      enabled: false,
    };
  };
  const toolchains: AppHandlerDependencies['toolchains'] = {
    getNoscoDownloadBytes(options) {
      return options?.modelsOnly ? 9_818_661 : 12_759_425;
    },
    async install(tool, options) {
      progress({
        tool,
        stage: 'downloading',
        receivedBytes: 8,
        totalBytes: 16,
        message: 'Preparing fixture toolchain…',
      });
      if (tool === 'embeddings') updateInstallation(true);
      else nosco.setInstalled(true);
      if (options?.emitTerminal !== false)
        progress({ tool, stage: 'done', message: 'Installed' });
    },
    async uninstall(tool) {
      if (tool === 'embeddings') updateInstallation(false);
      else nosco.setInstalled(false);
    },
  };
  const embeddingIndex: AppHandlerDependencies['embeddingIndex'] = {
    async checkAvailability() {
      return embeddings;
    },
    async setEnabled(enabled) {
      embeddings = { ...embeddings, enabled: embeddings.installed && enabled };
      return emit();
    },
    async reindexProject() {
      emit();
    },
    async searchVectors() {
      return [];
    },
    cancelVectorSearch() {},
    async onUninstalled() {
      updateInstallation(false);
      emit();
    },
  };
  return {
    toolchains,
    embeddingIndex,
    progress,
    checkEmbeddingsHardware: async () => embeddings.hardware,
  };
}

export function fixtureLsp(
  projects: ProjectManager,
  publish: Publish,
): AppHandlerDependencies['lsp'] {
  const documents = new Map<string, { text: string; version: number }>();
  const previews = new Map<string, IPC.TypstPreviewStartResult>();
  let nextTask = 0;
  let active: string | null = null;
  projects.addListener({
    onProjectChange(event) {
      if (active === event.activeProjectId) return;
      active = event.activeProjectId;
      documents.clear();
      previews.clear();
    },
  });
  const update = (path: string, text: string, version: number) => {
    if (version >= (documents.get(path)?.version ?? -1))
      documents.set(path, { text, version });
  };
  return {
    async openDocument(path, text, version) {
      update(path, text, version);
    },
    async changeDocument(path, text, version) {
      update(path, text, version);
    },
    async saveDocument(path, text) {
      const document = documents.get(path);
      if (document && text !== undefined) document.text = text;
    },
    async closeDocument(path) {
      documents.delete(path);
    },
    async complete() {
      return [
        {
          label: 'heading',
          kind: 3,
          insertText: `heading(\${1:body})`,
          insertTextFormat: 2,
        },
        {
          label: 'figure',
          kind: 3,
          insertText: `figure(\${1:body}, caption: [\${2:Caption}])`,
          insertTextFormat: 2,
        },
      ];
    },
    async hover() {
      return {
        contents: '**Typst symbol**\n\nPreview fixture hover information.',
      };
    },
    async signatureHelp() {
      return null;
    },
    async definition(path, position) {
      const text =
        documents.get(path)?.text ?? (await projects.readTypstFile(path));
      const line = text.split('\n')[position.line] ?? '';
      const citekey = /@([\w-]+)/.exec(line)?.[1];
      if (citekey) return { kind: 'bib', citekey, line: 1, column: 1 };
      if (line.includes('chapter.typ'))
        return { kind: 'typst', path: 'typst/chapter.typ', line: 3, column: 1 };
      return null;
    },
    async format() {
      return [];
    },
    async focusDocument() {},
    async startPreview(path) {
      const open = previews.get(path);
      if (open) return open;
      await projects.resolveTypstPath(path);
      const taskId = `preview-${++nextTask}`;
      const url = `/__harness/preview.html?${new URLSearchParams({ path, taskId })}`;
      const result = { url, taskId };
      previews.set(path, result);
      if (active)
        publish(IPC.TYPST_PREVIEW_STATUS, {
          projectId: active,
          path,
          status: 'ready',
        });
      return result;
    },
    async killPreview(path) {
      if (previews.delete(path) && active)
        publish(IPC.TYPST_PREVIEW_STATUS, {
          projectId: active,
          path,
          status: 'disposed',
        });
    },
    async scrollPreview() {},
  };
}

export function fixtureTypst(): AppHandlerDependencies['typst'] {
  return {
    async exportPdf(_root, _path, destination) {
      await writeFile(destination, SAMPLE_PDF_PRIMARY);
      return { success: true, diagnostics: [] };
    },
  };
}

export function fixtureSpellcheck(settings: SettingsStore, publish: Publish) {
  const fixtureTypos: Record<string, string[]> = {
    teh: ['the'],
    recieve: ['receive'],
    writting: ['writing'],
    seperate: ['separate'],
    occured: ['occurred'],
    atention: ['attention'],
  };
  return new SpellcheckService({
    settings,
    defaultLocale: 'en-US',
    onUpdated: (state) => publish(IPC.SPELLCHECK_UPDATED, state),
    runner: {
      async check(input) {
        const allow = new Set(
          input.vocabulary.map((word) => word.trim().toLowerCase()),
        );
        const language = input.language ?? input.languages[0] ?? 'en-US';
        const diagnostics = [];
        for (const [spanFrom, spanTo] of input.spans) {
          const slice = input.text.slice(spanFrom, spanTo);
          for (const match of slice.matchAll(/\p{L}+/gu)) {
            const word = match[0];
            const from = spanFrom + match.index;
            const to = from + word.length;
            const lower = word.toLowerCase();
            if (
              input.cursorUtf16 != null &&
              input.cursorUtf16 >= from &&
              input.cursorUtf16 <= to
            ) {
              continue;
            }
            if (allow.has(lower)) continue;
            const suggestions = fixtureTypos[lower];
            if (!suggestions) continue;
            diagnostics.push({
              language,
              rule: 'spelling',
              kind: 'spelling' as const,
              message: `Possible spelling mistake: “${word}”`,
              from,
              to,
              word,
              suggestions,
            });
          }
        }
        return { language, diagnostics };
      },
      async closeDocument() {},
      dispose() {},
    },
  });
}

export function fixtureSync(publish: Publish): AppHandlerDependencies['sync'] {
  const unavailable = async () => {
    throw new Error('Cloud sync is unavailable in the UI harness.');
  };
  const account = async () => ({ endpointUrl: 'https://sync.ziegel.example' });
  return {
    getAccount: account,
    refreshAccount: account,
    getStatus: () => ({ state: 'unlinked' }),
    getHighlightAuthor: async () => undefined,
    getReadActor: async () => LOCAL_READ_KEY,
    listRemoteProjects: async () => [],
    openMirror: async () => null,
    closeMirror() {},
    sendEphemeral() {},
    applyMirrorDelta: unavailable,
    listFileHistory: async () => ({ revisions: [], readOnly: true }),
    notify: (message, kind = 'info') =>
      publish(IPC.SYNC_NOTIFICATION, { message, kind }),
    billingCheckout: unavailable,
    billingPortal: unavailable,
    requestOtp: unavailable,
    verifyOtp: unavailable,
    startPasskeySignIn: unavailable,
    completePasskeySignIn: unavailable,
    signOut: unavailable,
    setEndpointUrl: unavailable,
    updateNickname: unavailable,
    requestEmailChange: unavailable,
    verifyEmailChange: unavailable,
    openRemoteProject: unavailable,
    shareActiveProject: unavailable,
    previewInvite: unavailable,
    joinProject: unavailable,
    leaveActiveProject: unavailable,
    unlinkActiveProject: unavailable,
    deleteActiveProject: unavailable,
    deleteRemoteProject: unavailable,
    listMembers: unavailable,
    updateMemberRole: unavailable,
    removeMember: unavailable,
    createInvite: unavailable,
    listInvites: unavailable,
    revokeInvite: unavailable,
    setBlobPolicy: unavailable,
    resumePaused: unavailable,
    previewFileRevision: unavailable,
    restoreFileRevision: unavailable,
  };
}
