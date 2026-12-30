import {
  type BibliographicFields,
  type PaperCitationGraph,
  type SemanticPdfIndex,
  type SourceItem,
  sourceAttachment,
  type VisualCitationGraph,
  type WorkspaceCitationGraph,
} from '@ziegel/shared';
import type {
  CitationEnrichmentStatusEvent,
  NoscoAvailability,
  PromoteGraphNodeResult,
} from '../../../../shared/ipc';
import type { LayoutStore } from './layout.svelte';
import type { WorkspaceStore } from './workspace.svelte';
import { errorMessage } from './workspace.svelte';
export function sameCitationFields(before: SourceItem, after: SourceItem) {
  return (
    before.citekey === after.citekey &&
    before.type === after.type &&
    before.title === after.title &&
    before.year === after.year &&
    before.venue === after.venue &&
    before.doi === after.doi &&
    before.arxivId === after.arxivId &&
    before.pmid === after.pmid &&
    before.pmcid === after.pmcid &&
    before.isbn === after.isbn &&
    before.openAlexId === after.openAlexId &&
    before.attachments.length === after.attachments.length &&
    before.attachments.every((file, index) => {
      const other = after.attachments[index];
      if (
        file.path !== other?.path ||
        file.sha256 !== other?.sha256 ||
        file.name !== other?.name ||
        file.kind !== other?.kind
      ) {
        return false;
      }
      const beforeLabels = file.pageLabels;
      const afterLabels = other.pageLabels;
      if (beforeLabels === afterLabels) return true;
      if (
        !beforeLabels ||
        !afterLabels ||
        beforeLabels.length !== afterLabels.length
      ) {
        return false;
      }
      return beforeLabels.every((label, i) => label === afterLabels[i]);
    }) &&
    before.collectionIds.length === after.collectionIds.length &&
    before.collectionIds.every(
      (id, index) => id === after.collectionIds[index],
    ) &&
    before.authors.length === after.authors.length &&
    before.authors.every((author, index) => {
      const other = after.authors[index];
      if (author.kind === 'org')
        return other.kind === 'org' && author.name === other.name;
      return (
        other.kind === 'person' &&
        author.first === other.first &&
        author.last === other.last
      );
    })
  );
}

export class SemanticStore {
  constructor(
    private readonly workspace: WorkspaceStore,
    private readonly layout: LayoutStore,
  ) {}
  semanticIndices = $state.raw<Record<string, SemanticPdfIndex | null>>({});
  citationGraph = $state.raw<WorkspaceCitationGraph | null>(null);
  noscoFullStatus = $state<'unknown' | 'available' | 'unavailable'>('unknown');
  visualCitationGraph = $state.raw<VisualCitationGraph | null>(null);
  citationEnrichmentStatus = $state.raw<CitationEnrichmentStatusEvent | null>(
    null,
  );
  paperGraphs = $state.raw<Record<string, PaperCitationGraph | null>>({});
  paperEnrichmentStatus = $state.raw<
    Record<string, CitationEnrichmentStatusEvent>
  >({});
  private graphRequest = 0;
  private visualGraphRequest = 0;
  private paperGraphRequests = new Map<string, number>();
  private noscoRequest = 0;
  private indexRequests = new Map<string, Promise<void>>();
  get noscoFullAvailable() {
    return this.noscoFullStatus === 'available';
  }

  pageLabels(source: SourceItem, hash?: string) {
    const attachment = sourceAttachment(source, hash);
    if (attachment?.kind !== 'pdf') return;
    const index = this.semanticIndices[attachment.sha256];
    return (
      attachment.pageLabels ??
      (index?.sha256 === attachment.sha256 ? index.pageLabels : undefined)
    );
  }

  ensureSemanticIndex(
    sourceId: string,
    hash = this.workspace.sourcesById.get(sourceId)?.attachments[0]?.sha256,
  ) {
    if (!hash || Object.hasOwn(this.semanticIndices, hash)) return;
    if (this.indexRequests.has(hash)) return this.indexRequests.get(hash);
    const request = window.ziegel.nosco
      .getIndex(sourceId, hash)
      .then((index) => {
        if (this.indexRequests.get(hash) === request)
          this.semanticIndices = { ...this.semanticIndices, [hash]: index };
      })
      .catch(() => {})
      .finally(() => {
        if (this.indexRequests.get(hash) === request)
          this.indexRequests.delete(hash);
      });
    this.indexRequests.set(hash, request);
    return request;
  }

  async refreshCitationGraph() {
    const request = ++this.graphRequest;
    const generation = this.workspace.generation;
    try {
      const graph = await window.ziegel.nosco.getCitationGraph();
      if (
        request === this.graphRequest &&
        generation === this.workspace.generation
      )
        this.citationGraph = graph;
    } catch {
      // Keep the last graph while the semantic service is unavailable.
    }
  }

  shouldRefreshVisualGraph() {
    return (
      this.noscoFullAvailable &&
      (this.visualCitationGraph !== null ||
        this.layout.allTabs.some((tab) => tab.kind === 'graph'))
    );
  }

  applyNoscoAvailability(availability: NoscoAvailability | null | undefined) {
    const full = Boolean(
      availability?.available && availability.modelMode === 'full',
    );
    this.noscoFullStatus = full ? 'available' : 'unavailable';
    if (!full) {
      this.visualGraphRequest++;
      this.visualCitationGraph = null;
      this.citationEnrichmentStatus = null;
      this.layout.closeGraphTabs();
    } else if (this.workspace.snapshot && this.shouldRefreshVisualGraph()) {
      void this.refreshVisualCitationGraph();
    }
  }

  async refreshNoscoAvailability() {
    const request = ++this.noscoRequest;
    try {
      const availability = await window.ziegel.nosco.checkAvailability();
      if (request === this.noscoRequest) {
        this.applyNoscoAvailability(availability);
      }
    } catch {
      if (request === this.noscoRequest) {
        this.applyNoscoAvailability(null);
      }
    }
  }

  async refreshVisualCitationGraph() {
    if (!this.workspace.snapshot || !this.noscoFullAvailable) return;
    const request = ++this.visualGraphRequest;
    const generation = this.workspace.generation;
    try {
      const graph = await window.ziegel.nosco.getVisualCitationGraph();
      if (
        request === this.visualGraphRequest &&
        generation === this.workspace.generation
      ) {
        this.visualCitationGraph = graph;
      }
    } catch {
      // Keep the last visual graph if a transient read fails.
    }
  }

  async enrichCitationGraph({
    quiet,
    ...options
  }: {
    force?: boolean;
    focusSourceId?: string;
    quiet?: boolean;
  } = {}) {
    const workspaceId = this.workspace.snapshot?.workspace.meta.id;
    if (
      !workspaceId ||
      !this.noscoFullAvailable ||
      this.citationEnrichmentStatus?.state === 'enriching'
    )
      return;
    const generation = this.workspace.generation;
    this.citationEnrichmentStatus = {
      workspaceId,
      state: 'enriching',
      message: 'Enriching citation graph…',
    };
    try {
      const result = await window.ziegel.nosco.enrichCitationGraph(options);
      if (generation !== this.workspace.generation || !this.noscoFullAvailable)
        return;
      this.citationEnrichmentStatus = result;
      if (result.state === 'error') {
        if (!quiet && result.error)
          this.workspace.notify(result.error, 'error');
      } else {
        await this.refreshVisualCitationGraph();
      }
    } catch (error) {
      if (generation !== this.workspace.generation || !this.noscoFullAvailable)
        return;
      const message = errorMessage(error);
      this.citationEnrichmentStatus = {
        workspaceId,
        state: 'error',
        error: message,
      };
      if (!quiet) this.workspace.notify(message, 'error');
    }
  }

  async refreshPaperCitationGraph(sourceId: string) {
    if (!this.workspace.snapshot) return;
    const request = (this.paperGraphRequests.get(sourceId) ?? 0) + 1;
    this.paperGraphRequests.set(sourceId, request);
    const generation = this.workspace.generation;
    try {
      const graph = await window.ziegel.nosco.getPaperCitationGraph(sourceId);
      if (
        this.paperGraphRequests.get(sourceId) === request &&
        generation === this.workspace.generation
      ) {
        this.paperGraphs = { ...this.paperGraphs, [sourceId]: graph };
      }
    } catch {
      // Keep the last paper graph if a transient read fails.
    }
  }

  isPaperGraphOpen(sourceId: string) {
    return this.layout.allTabs.some(
      (tab) => tab.kind === 'paper-graph' && tab.sourceId === sourceId,
    );
  }

  async refreshOpenPaperGraphs() {
    if (!this.workspace.snapshot) return;
    const openIds = new Set<string>();
    for (const tab of this.layout.allTabs) {
      if (tab.kind === 'paper-graph') openIds.add(tab.sourceId);
    }
    const existingKeys = Object.keys(this.paperGraphs);
    if (existingKeys.some((id) => !openIds.has(id))) {
      const next: Record<string, PaperCitationGraph | null> = {};
      for (const id of existingKeys) {
        if (openIds.has(id)) next[id] = this.paperGraphs[id];
        else this.paperGraphRequests.delete(id);
      }
      this.paperGraphs = next;
    }
    const statusKeys = Object.keys(this.paperEnrichmentStatus);
    if (statusKeys.some((id) => !this.workspace.sourcesById.has(id))) {
      const nextStatus: Record<string, CitationEnrichmentStatusEvent> = {};
      for (const id of statusKeys) {
        if (this.workspace.sourcesById.has(id)) {
          nextStatus[id] = this.paperEnrichmentStatus[id];
        }
      }
      this.paperEnrichmentStatus = nextStatus;
    }
    if (!openIds.size) return;
    await Promise.all(
      [...openIds].map((id) => this.refreshPaperCitationGraph(id)),
    );
  }

  async enrichPaperCitationGraph(
    sourceId: string,
    {
      quiet,
      ...options
    }: {
      force?: boolean;
      quiet?: boolean;
    } = {},
  ) {
    const workspaceId = this.workspace.snapshot?.workspace.meta.id;
    if (
      !workspaceId ||
      this.paperEnrichmentStatus[sourceId]?.state === 'enriching'
    )
      return;
    const generation = this.workspace.generation;
    this.paperEnrichmentStatus = {
      ...this.paperEnrichmentStatus,
      [sourceId]: {
        workspaceId,
        sourceId,
        state: 'enriching',
        message: 'Building citation net…',
      },
    };
    try {
      const result = await window.ziegel.nosco.enrichPaperCitationGraph(
        sourceId,
        options,
      );
      if (generation !== this.workspace.generation) return;
      this.paperEnrichmentStatus = {
        ...this.paperEnrichmentStatus,
        [sourceId]: result,
      };
      if (result.state === 'error') {
        if (!quiet && result.error)
          this.workspace.notify(result.error, 'error');
      } else {
        await this.refreshPaperCitationGraph(sourceId);
      }
    } catch (error) {
      if (generation !== this.workspace.generation) return;
      const message = errorMessage(error);
      this.paperEnrichmentStatus = {
        ...this.paperEnrichmentStatus,
        [sourceId]: {
          workspaceId,
          sourceId,
          state: 'error',
          error: message,
        },
      };
      if (!quiet) this.workspace.notify(message, 'error');
    }
  }

  async promoteGraphNode(
    payload: BibliographicFields,
  ): Promise<PromoteGraphNodeResult | null> {
    const workspaceId = this.workspace.snapshot?.workspace.meta.id;
    if (!workspaceId) return null;
    const generation = this.workspace.generation;
    const result = await this.workspace.run(() =>
      window.ziegel.nosco.promoteGraphNode({
        workspaceId,
        payload,
      }),
    );
    if (!result || generation !== this.workspace.generation) return null;
    this.workspace.notify(
      result.created
        ? 'Added paper to workspace'
        : 'Paper is already in this workspace',
      result.created ? 'success' : 'info',
    );
    await Promise.all([
      this.shouldRefreshVisualGraph()
        ? this.refreshVisualCitationGraph()
        : Promise.resolve(),
      this.refreshOpenPaperGraphs(),
    ]);
    return result;
  }

  indexUpdated(sourceId: string, index: SemanticPdfIndex | null) {
    const key =
      index?.sha256 ??
      this.workspace.sourcesById.get(sourceId)?.attachments[0]?.sha256;
    if (!key) return;
    this.indexRequests.delete(key);
    this.semanticIndices = {
      ...this.semanticIndices,
      [key]: index,
    };
    void this.refreshCitationGraph();
    if (this.shouldRefreshVisualGraph()) void this.refreshVisualCitationGraph();
    void this.refreshOpenPaperGraphs();
  }

  invalidateIndex(sourceId: string) {
    const id = this.workspace.sourcesById.get(sourceId)?.attachments[0]?.sha256;
    if (!id) return;
    if (Object.hasOwn(this.semanticIndices, id)) {
      const next = { ...this.semanticIndices };
      delete next[id];
      this.semanticIndices = next;
    }
    this.indexRequests.delete(id);
  }

  reset() {
    this.graphRequest++;
    this.visualGraphRequest++;
    this.paperGraphRequests.clear();
    this.noscoRequest++;
    this.indexRequests.clear();
    this.semanticIndices = {};
    this.citationGraph = null;
    this.visualCitationGraph = null;
    this.citationEnrichmentStatus = null;
    this.paperGraphs = {};
    this.paperEnrichmentStatus = {};
    this.noscoFullStatus = 'unknown';
    void this.refreshNoscoAvailability();
  }

  disconnect() {
    this.graphRequest++;
    this.visualGraphRequest++;
    this.paperGraphRequests.clear();
    this.noscoRequest++;
    this.indexRequests.clear();
  }
}
