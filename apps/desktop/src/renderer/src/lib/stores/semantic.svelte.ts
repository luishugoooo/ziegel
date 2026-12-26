import {
  type BibliographicFields,
  type ProjectCitationGraph,
  type SemanticPdfIndex,
  type SourceItem,
  sourceAttachment,
  type VisualCitationGraph,
} from '@ziegel/shared';
import type {
  CitationEnrichmentStatusEvent,
  NoscoAvailability,
  PromoteGraphNodeResult,
} from '../../../../shared/ipc';
import type { LayoutStore } from './layout.svelte';
import type { ProjectStore } from './project.svelte';
import { errorMessage } from './project.svelte';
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
    private readonly project: ProjectStore,
    private readonly layout: LayoutStore,
  ) {}
  semanticIndices = $state.raw<Record<string, SemanticPdfIndex | null>>({});
  citationGraph = $state.raw<ProjectCitationGraph | null>(null);
  noscoFullStatus = $state<'unknown' | 'available' | 'unavailable'>('unknown');
  visualCitationGraph = $state.raw<VisualCitationGraph | null>(null);
  citationEnrichmentStatus = $state.raw<CitationEnrichmentStatusEvent | null>(
    null,
  );
  private graphRequest = 0;
  private visualGraphRequest = 0;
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
    hash = this.project.sourcesById.get(sourceId)?.attachments[0]?.sha256,
  ) {
    if (!hash || Object.hasOwn(this.semanticIndices, hash)) return;
    if (this.indexRequests.has(hash)) return this.indexRequests.get(hash);
    const request = window.ziegel.semantic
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
    const generation = this.project.generation;
    try {
      const graph = await window.ziegel.semantic.getCitationGraph();
      if (
        request === this.graphRequest &&
        generation === this.project.generation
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
    } else if (this.project.snapshot && this.shouldRefreshVisualGraph()) {
      void this.refreshVisualCitationGraph();
    }
  }

  async refreshNoscoAvailability() {
    const request = ++this.noscoRequest;
    try {
      const availability = await window.ziegel.semantic.checkAvailability();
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
    if (!this.project.snapshot || !this.noscoFullAvailable) return;
    const request = ++this.visualGraphRequest;
    const generation = this.project.generation;
    try {
      const graph = await window.ziegel.semantic.getVisualCitationGraph();
      if (
        request === this.visualGraphRequest &&
        generation === this.project.generation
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
    const projectId = this.project.snapshot?.project.meta.id;
    if (
      !projectId ||
      !this.noscoFullAvailable ||
      this.citationEnrichmentStatus?.state === 'enriching'
    )
      return;
    const generation = this.project.generation;
    this.citationEnrichmentStatus = {
      projectId,
      state: 'enriching',
      message: 'Enriching citation graph…',
    };
    try {
      const result = await window.ziegel.semantic.enrichCitationGraph(options);
      if (generation !== this.project.generation || !this.noscoFullAvailable)
        return;
      this.citationEnrichmentStatus = result;
      if (result.state === 'error') {
        if (!quiet && result.error) this.project.notify(result.error, 'error');
      } else {
        await this.refreshVisualCitationGraph();
      }
    } catch (error) {
      if (generation !== this.project.generation || !this.noscoFullAvailable)
        return;
      const message = errorMessage(error);
      this.citationEnrichmentStatus = {
        projectId,
        state: 'error',
        error: message,
      };
      if (!quiet) this.project.notify(message, 'error');
    }
  }

  async promoteGraphNode(
    payload: BibliographicFields,
  ): Promise<PromoteGraphNodeResult | null> {
    const projectId = this.project.snapshot?.project.meta.id;
    if (!projectId || !this.noscoFullAvailable) return null;
    const generation = this.project.generation;
    const result = await this.project.run(() =>
      window.ziegel.semantic.promoteGraphNode({
        projectId,
        payload,
      }),
    );
    if (!result || generation !== this.project.generation) return null;
    this.project.notify(
      result.created
        ? 'Added paper to project'
        : 'Paper is already in this project',
      result.created ? 'success' : 'info',
    );
    await this.refreshVisualCitationGraph();
    return result;
  }

  indexUpdated(sourceId: string, index: SemanticPdfIndex | null) {
    const key =
      index?.sha256 ??
      this.project.sourcesById.get(sourceId)?.attachments[0]?.sha256;
    if (!key) return;
    this.indexRequests.delete(key);
    this.semanticIndices = {
      ...this.semanticIndices,
      [key]: index,
    };
    void this.refreshCitationGraph();
    if (this.shouldRefreshVisualGraph()) void this.refreshVisualCitationGraph();
  }

  invalidateIndex(sourceId: string) {
    const id = this.project.sourcesById.get(sourceId)?.attachments[0]?.sha256;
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
    this.noscoRequest++;
    this.indexRequests.clear();
    this.semanticIndices = {};
    this.citationGraph = null;
    this.visualCitationGraph = null;
    this.citationEnrichmentStatus = null;
    this.noscoFullStatus = 'unknown';
    void this.refreshNoscoAvailability();
  }

  disconnect() {
    this.graphRequest++;
    this.visualGraphRequest++;
    this.noscoRequest++;
    this.indexRequests.clear();
  }
}
