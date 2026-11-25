<script lang="ts">
  import type {
    ExternalGraphNode,
    ProjectGraphNode,
    VisualCitationContext,
    VisualCitationGraph,
    VisualCitationNode,
  } from '@maple/shared';
  import {
    BookOpen,
    ChevronDown,
    ExternalLink,
    Globe,
    List,
    LoaderCircle,
    Maximize2,
    Pencil,
    Plus,
    RefreshCw,
    Search,
    X,
  } from 'lucide-svelte';
  import { untrack } from 'svelte';
  import { authorYear, collectionPath } from '../../lib/sources';
  import { theme } from '../../lib/stores/theme.svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import Input from '../ui/Input.svelte';
  import { cn } from '../ui/utils';
  import {
    drawGraphCanvas,
    hitTestLayoutNode,
    readGraphPalette,
    screenToWorld,
  } from './graph-canvas';
  import {
    type CameraTransform,
    computeGraphLayout,
    defaultExternalThreshold,
    fitCameraToLayout,
    getPinnedNodeId,
    type GraphRoleFilter,
    type GraphSizeMode,
    type LayoutNode,
  } from './graph-layout';

  let canvas = $state<HTMLCanvasElement>();
  let stageWidth = $state(0);
  let stageHeight = $state(0);

  let collectionId = $state('');
  let thresholdOverride = $state<number | null>(null);
  let thresholdAfterPromotion = $state.raw<{
    collectionId: string;
    roleFilter: GraphRoleFilter;
    value: number;
  }>();
  let roleFilter = $state<GraphRoleFilter>('all');
  let sizeMode = $state<GraphSizeMode>('local');
  let searchQuery = $state('');
  let listOpen = $state(false);

  let selectedId = $state<string | null>(null);
  let hoveredId = $state<string | null>(null);
  let promotion = $state.raw<{
    id: string;
    graph: VisualCitationGraph;
  } | null>(null);
  let awaitingPromotedId = $state<string | null>(null);

  let camera = $state<CameraTransform>({ x: 0, y: 0, scale: 1 });
  let cameraInitialized = false;
  const positionsById = new Map<string, { x: number; y: number }>();

  let draggingNode = $state(false);
  let pointerGesture: {
    pointerId: number;
    nodeId: string | null;
    x: number;
    y: number;
    moved: boolean;
  } | null = null;

  let contextLoading = $state(false);
  let contextsByFromSource = $state<Record<string, VisualCitationContext[]>>({});
  let contextSeq = 0;

  let graph = $derived(promotion?.graph ?? workbench.visualCitationGraph);
  let collections = $derived(workbench.snapshot?.project.collections ?? []);
  let projectSources = $derived(
    new Map(
      (workbench.snapshot?.project.sources ?? []).map((item) => [item.id, item]),
    ),
  );
  let enrichmentStatus = $derived(workbench.citationEnrichmentStatus);
  let enriching = $derived(enrichmentStatus?.state === 'enriching');

  let effectiveThreshold = $derived.by(() => {
    if (thresholdOverride !== null) return thresholdOverride;
    if (
      thresholdAfterPromotion?.collectionId === collectionId &&
      thresholdAfterPromotion.roleFilter === roleFilter
    ) {
      return thresholdAfterPromotion.value;
    }
    return defaultExternalThreshold(graph, collectionId, roleFilter);
  });

  let hasDerivativeNodes = $derived(
    Boolean(
      graph?.nodes.some(
        (node) =>
          node.kind === 'external' &&
          (node.role === 'derivative' || node.role === 'both'),
      ),
    ),
  );
  let hasGlobalCounts = $derived(
    Boolean(graph?.nodes.some((node) => node.globalCitedByCount !== undefined)),
  );

  let graphFilter = $derived({
    collectionId,
    minProjectLinks: effectiveThreshold,
    roleFilter,
  });
  // Selection affects layout only when it keeps a filtered-out node visible.
  let pinnedNodeId = $derived(getPinnedNodeId(graph, graphFilter, selectedId));

  let layout = $derived.by(() => {
    if (!graph) {
      return {
        nodes: [],
        nodeById: new Map<string, LayoutNode>(),
        edges: [],
        similarityEdges: [],
      };
    }
    const next = computeGraphLayout(
      graph,
      { ...graphFilter, pinnedNodeId },
      sizeMode,
      positionsById,
    );
    for (const item of next.nodes) {
      positionsById.set(item.id, { x: item.x, y: item.y });
    }
    return next;
  });

  let matchedIds = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return null;
    const hits = new Set<string>();
    for (const item of layout.nodes) {
      const n = item.node;
      const haystack = [
        n.title,
        n.year,
        n.venue,
        n.doi,
        ...n.authors.map((a) => `${a.first ?? ''} ${a.last} ${a.literal ?? ''}`),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (haystack.includes(q)) hits.add(n.id);
    }
    return hits;
  });

  let selectedNode = $derived<VisualCitationNode | null>(
    (selectedId && layout.nodeById.get(selectedId)?.node) || null,
  );

  let selectedEdges = $derived.by(() => {
    if (!selectedNode) {
      return {
        citedBy: [] as VisualCitationNode[],
        cites: [] as VisualCitationNode[],
      };
    }
    const citedBy: VisualCitationNode[] = [];
    const cites: VisualCitationNode[] = [];
    for (const edge of layout.edges) {
      if (edge.to === selectedNode.id) {
        const from = layout.nodeById.get(edge.from)?.node;
        if (from) citedBy.push(from);
      } else if (edge.from === selectedNode.id) {
        const to = layout.nodeById.get(edge.to)?.node;
        if (to) cites.push(to);
      }
    }
    return { citedBy, cites };
  });

  let listNodes = $derived.by(() => {
    const base = matchedIds
      ? layout.nodes.filter((item) => matchedIds.has(item.id))
      : layout.nodes;
    return [...base].sort((a, b) => {
      if (a.node.kind !== b.node.kind) {
        return a.node.kind === 'external' ? -1 : 1;
      }
      return b.scopedDegree - a.scopedDegree || a.node.title.localeCompare(b.node.title);
    });
  });

  let unindexedPdfCount = $derived(
    (graph?.nodes ?? []).filter(
      (node): node is ProjectGraphNode =>
        node.kind === 'project' && node.hasPdf && !node.hasNoscoIndex,
    ).length,
  );

  // Load visual graph whenever Nosco fulltext is available and graph hasn't been fetched.
  $effect(() => {
    if (workbench.noscoFullAvailable && workbench.snapshot && !workbench.visualCitationGraph) {
      void workbench.refreshVisualCitationGraph();
    }
  });

  // Fit viewport once on initial populated layout.
  $effect(() => {
    const nodes = layout.nodes;
    const w = stageWidth;
    const h = stageHeight;
    if (!cameraInitialized && nodes.length > 0 && w > 0 && h > 0) {
      untrack(() => {
        camera = fitCameraToLayout(nodes, w, h);
        cameraInitialized = true;
      });
    }
  });

  // Reset collection filter if collection was deleted.
  $effect(() => {
    if (collectionId && !collections.some((c) => c.id === collectionId)) {
      collectionId = '';
    }
  });

  // Clear selection if selected node vanished from the graph entirely.
  $effect(() => {
    if (!selectedId || !graph) return;
    const present = graph.nodes.some((node) => node.id === selectedId);
    // A background refresh can supersede the import's own graph request.
    if (selectedId === awaitingPromotedId) {
      if (present) awaitingPromotedId = null;
    } else if (!present) {
      selectedId = null;
    }
  });

  // Lazy-fetch PDF citation contexts for the selected node.
  $effect(() => {
    const target = selectedNode;
    const citingProjectIds = selectedEdges.citedBy
      .filter((n): n is ProjectGraphNode => n.kind === 'project' && n.hasNoscoIndex)
      .map((n) => n.sourceId);
    const seq = ++contextSeq;
    contextsByFromSource = {};
    if (!target || !citingProjectIds.length) {
      contextLoading = false;
      return;
    }
    contextLoading = true;
    void window.maple.semantic
      .getCitationContexts(citingProjectIds.slice(0, 12), target.id)
      .catch(() => ({}))
      .then((bySource) => {
        if (seq !== contextSeq) return;
        contextsByFromSource = bySource;
        contextLoading = false;
      });
  });

  // Render canvas whenever layout, camera, hover/selection, search, size, or theme changes.
  $effect(() => {
    const el = canvas;
    const w = stageWidth;
    const h = stageHeight;
    void theme.dark;
    const currentLayout = layout;
    const currentCamera = camera;
    const currentState = { selectedId, hoveredId, matchedIds };
    if (!el || w <= 0 || h <= 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (el.width !== targetW) el.width = targetW;
    if (el.height !== targetH) el.height = targetH;
    const ctx = el.getContext('2d');
    if (!ctx) return;
    drawGraphCanvas(
      ctx,
      w,
      h,
      dpr,
      currentLayout,
      currentCamera,
      currentState,
      readGraphPalette(el),
    );
  });

  function fitView() {
    if (stageWidth > 0 && stageHeight > 0) {
      camera = fitCameraToLayout(layout.nodes, stageWidth, stageHeight);
      cameraInitialized = true;
    }
  }

  function focusNode(id: string) {
    selectedId = id;
    const item = layout.nodeById.get(id);
    if (item && stageWidth > 0 && stageHeight > 0) {
      const nextScale = Math.max(camera.scale, 0.9);
      camera = {
        x: stageWidth / 2 - item.x * nextScale,
        y: stageHeight / 2 - item.y * nextScale,
        scale: nextScale,
      };
    }
  }

  function nodeAtPointer(event: MouseEvent) {
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const world = screenToWorld(
      event.clientX - rect.left,
      event.clientY - rect.top,
      camera,
    );
    return hitTestLayoutNode(layout.nodes, world.x, world.y, camera.scale);
  }

  function handlePointerDown(event: PointerEvent) {
    if (event.button !== 0 || !canvas || pointerGesture) return;
    pointerGesture = {
      pointerId: event.pointerId,
      nodeId: nodeAtPointer(event)?.id ?? null,
      x: event.clientX,
      y: event.clientY,
      moved: false,
    };
    canvas.setPointerCapture(event.pointerId);
  }

  function handlePointerMove(event: PointerEvent) {
    const gesture = pointerGesture;
    if (!gesture) {
      hoveredId = nodeAtPointer(event)?.id ?? null;
      return;
    }
    if (gesture.pointerId !== event.pointerId) return;
    const dx = event.clientX - gesture.x;
    const dy = event.clientY - gesture.y;
    // Keep measuring from pointer-down until there is enough movement to drag.
    if (!gesture.moved && Math.hypot(dx, dy) <= 2) return;
    gesture.moved = true;
    gesture.x = event.clientX;
    gesture.y = event.clientY;

    if (gesture.nodeId === null) {
      camera = { ...camera, x: camera.x + dx, y: camera.y + dy };
      return;
    }
    const node = layout.nodeById.get(gesture.nodeId);
    if (!node) return;
    draggingNode = true;
    node.x += dx / camera.scale;
    node.y += dy / camera.scale;
    positionsById.set(node.id, { x: node.x, y: node.y });
    camera = { ...camera };
  }

  function finishPointerGesture(event: PointerEvent) {
    const gesture = pointerGesture;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if (event.type === 'pointerup' && !gesture.moved) {
      selectedId = gesture.nodeId;
    }
    pointerGesture = null;
    draggingNode = false;
  }

  function handleWheel(event: WheelEvent) {
    if (!canvas) return;
    event.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const sx = event.clientX - rect.left;
    const sy = event.clientY - rect.top;
    const factor = Math.exp(-event.deltaY * 0.0014);
    const nextScale = Math.max(0.2, Math.min(3.5, camera.scale * factor));
    const ratio = nextScale / camera.scale;
    camera = {
      x: sx - (sx - camera.x) * ratio,
      y: sy - (sy - camera.y) * ratio,
      scale: nextScale,
    };
  }

  function handleDoubleClick(event: MouseEvent) {
    const hit = nodeAtPointer(event);
    if (hit?.node.kind === 'project') {
      const source = projectSources.get(hit.node.sourceId);
      if (source) workbench.openSource(source, { target: 'sibling' });
    }
  }

  async function promoteExternal(node: ExternalGraphNode) {
    if (promotion || !graph) return;
    // Project updates can refresh the graph before the import returns its source ID.
    promotion = { id: node.id, graph };
    try {
      const result = await workbench.promoteGraphNode(node.importPayload);
      if (result) {
        const id = result.source.id;
        const position = positionsById.get(node.id);
        if (position && !positionsById.has(id)) {
          positionsById.set(id, position);
        }
        // A change in graph density can otherwise hide papers in the current view.
        thresholdAfterPromotion = {
          collectionId,
          roleFilter,
          value: effectiveThreshold,
        };
        if (selectedId === node.id) {
          awaitingPromotedId = id;
          selectedId = id;
        }
      }
    } finally {
      promotion = null;
    }
  }

  function jumpToCitation(context: VisualCitationContext) {
    if (!context.page) {
      workbench.openTab(
        { kind: 'pdf', sourceId: context.fromSourceId },
        { target: 'sibling' },
      );
      return;
    }
    workbench.jumpToLocation(
      context.fromSourceId,
      {
        page: context.page,
        bboxes: context.bboxes,
        snippet: context.paragraphText.slice(0, 140),
      },
      { target: 'sibling' },
    );
  }

  function nodeRoleLabel(node: VisualCitationNode): string {
    if (node.kind === 'project') {
      if (node.hasNoscoIndex) return 'In project · Indexed';
      if (node.hasPdf) return 'In project · PDF pending';
      return 'In project · Metadata only';
    }
    if (node.role === 'both') return 'Missing · Prior & citing work';
    if (node.role === 'derivative') return 'Missing · Cites project';
    return 'Missing · Referenced work';
  }
</script>

<div class="relative flex h-full min-h-0 min-w-0 flex-col bg-background">
  <div class="chrome flex min-h-9 shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-2.5 py-1 text-xs">
    {#if collections.length}
      <div class="relative flex items-center">
        <select
          aria-label="Filter by collection"
          class="h-6 max-w-44 appearance-none truncate rounded-sm border border-border bg-background pl-2 pr-6 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
          bind:value={collectionId}
        >
          <option value="">All sources</option>
          {#each collections as collection (collection.id)}
            <option value={collection.id}>{collectionPath(collections, collection.id)}</option>
          {/each}
        </select>
        <ChevronDown size={12} strokeWidth={1.75} class="pointer-events-none absolute right-2 text-muted-foreground" />
      </div>
    {/if}

    <div class="relative flex items-center">
      <select
        aria-label="External paper filter"
        class="h-6 appearance-none rounded-sm border border-border bg-background pl-2 pr-6 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
        value={String(effectiveThreshold)}
        onchange={(event) => {
          thresholdOverride = Number(event.currentTarget.value);
        }}
      >
        <option value="3">Linked to ≥3 papers</option>
        <option value="2">Linked to ≥2 papers</option>
        <option value="1">Linked to ≥1 paper</option>
        <option value="0">Project papers only</option>
      </select>
      <ChevronDown size={12} strokeWidth={1.75} class="pointer-events-none absolute right-2 text-muted-foreground" />
    </div>

    {#if hasDerivativeNodes && effectiveThreshold > 0}
      <div class="relative flex items-center">
        <select
          aria-label="Filter external paper direction"
          class="h-6 appearance-none rounded-sm border border-border bg-background pl-2 pr-6 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
          bind:value={roleFilter}
        >
          <option value="all">Prior &amp; citing</option>
          <option value="prior">Prior works</option>
          <option value="derivative">Citing works</option>
        </select>
        <ChevronDown size={12} strokeWidth={1.75} class="pointer-events-none absolute right-2 text-muted-foreground" />
      </div>
    {/if}

    {#if hasGlobalCounts}
      <div class="relative flex items-center">
        <select
          aria-label="Node size metric"
          class="h-6 appearance-none rounded-sm border border-border bg-background pl-2 pr-6 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
          bind:value={sizeMode}
        >
          <option value="local">Size: Project links</option>
          <option value="global">Size: Global citations</option>
        </select>
        <ChevronDown size={12} strokeWidth={1.75} class="pointer-events-none absolute right-2 text-muted-foreground" />
      </div>
    {/if}

    <div class="relative flex items-center">
      <Search size={12} strokeWidth={1.75} class="pointer-events-none absolute left-2 text-muted-foreground" />
      <Input
        aria-label="Search graph nodes"
        placeholder="Find paper…"
        bind:value={searchQuery}
        class="h-6 w-40 pl-6 pr-6 text-xs"
      />
      {#if searchQuery}
        <button
          type="button"
          aria-label="Clear search"
          class="absolute right-1.5 text-muted-foreground hover:text-foreground"
          onclick={() => { searchQuery = ''; }}
        >
          <X size={11} strokeWidth={1.75} />
        </button>
      {/if}
    </div>

    <div class="ml-auto flex items-center gap-1">
      {#if enriching}
        <span class="text-muted-foreground">{enrichmentStatus?.message ?? 'Enriching…'}</span>
        <Button size="sm" variant="outline" onclick={() => void workbench.cancelCitationEnrichment()}>
          <LoaderCircle size={12} class="animate-spin" /> Cancel
        </Button>
      {:else}
        <Button
          size="sm"
          variant="outline"
          title={graph?.enrichedAt ? `Last enriched ${new Date(graph.enrichedAt).toLocaleString()}` : 'Fetch citing works & citation counts from OpenAlex'}
          onclick={() => void workbench.enrichCitationGraph({ force: Boolean(graph?.enrichedAt) })}
        >
          {#if graph?.enrichedAt}
            <RefreshCw size={12} strokeWidth={1.75} /> Refresh online
          {:else}
            <Globe size={12} strokeWidth={1.75} /> Enrich online
          {/if}
        </Button>
      {/if}
      <Button
        size="icon"
        title="Paper list"
        aria-label="Toggle paper list"
        aria-pressed={listOpen}
        class={listOpen ? 'bg-accent text-foreground' : ''}
        onclick={() => { listOpen = !listOpen; }}
      >
        <List size={14} strokeWidth={1.75} />
      </Button>
      <Button size="icon" title="Fit view" aria-label="Fit graph to view" onclick={fitView}>
        <Maximize2 size={14} strokeWidth={1.75} />
      </Button>
    </div>
  </div>

  <div class="relative flex min-h-0 flex-1 overflow-hidden">
    {#if listOpen}
      <aside aria-label="Graph papers list" class="flex w-64 shrink-0 flex-col border-r border-border bg-sidebar/60">
        <div class="flex items-center justify-between border-b border-border px-2.5 py-1.5 text-xs text-muted-foreground">
          <span>{listNodes.length} paper{listNodes.length === 1 ? '' : 's'}</span>
          <button type="button" aria-label="Close list" class="hover:text-foreground" onclick={() => { listOpen = false; }}>
            <X size={12} />
          </button>
        </div>
        <div class="min-h-0 flex-1 overflow-auto p-1">
          {#each listNodes as item (item.id)}
            {@const active = selectedId === item.id}
            <button
              type="button"
              class={cn(
                'flex w-full items-start gap-2 rounded-sm px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent/70 focus-visible:ring-1 focus-visible:ring-ring',
                active && 'bg-accent text-foreground font-medium',
              )}
              onclick={() => focusNode(item.id)}
            >
              <span
                class={cn(
                  'mt-1 size-2 shrink-0 rounded-full',
                  item.node.kind === 'project'
                    ? 'bg-foreground'
                    : 'border border-dashed border-muted-foreground bg-background',
                )}
              ></span>
              <span class="min-w-0 flex-1">
                <span class="line-clamp-2 leading-snug">{item.node.title}</span>
                <span class="block truncate text-[11px] text-muted-foreground">
                  {authorYear(item.node)}{item.scopedDegree ? ` · ${item.scopedDegree} link${item.scopedDegree === 1 ? '' : 's'}` : ''}
                </span>
              </span>
            </button>
          {:else}
            <p class="px-2 py-3 text-xs text-muted-foreground">No matching papers.</p>
          {/each}
        </div>
      </aside>
    {/if}

    <div
      class="relative min-h-0 min-w-0 flex-1 overflow-hidden"
      bind:clientWidth={stageWidth}
      bind:clientHeight={stageHeight}
    >
      {#if !graph}
        <div class="grid h-full place-content-center text-xs text-muted-foreground">
          Loading citation graph…
        </div>
      {:else if !layout.nodes.length}
        <div class="grid h-full place-content-center justify-items-center gap-2 px-6 text-center text-xs text-muted-foreground">
          <p>No papers match the current filter.</p>
          {#if effectiveThreshold > 1}
            <Button size="sm" variant="outline" onclick={() => { thresholdOverride = 1; }}>Show all referenced papers</Button>
          {/if}
        </div>
      {:else}
        <canvas
          bind:this={canvas}
          aria-label="Citation graph canvas"
          class={cn(
            'block h-full w-full touch-none select-none',
            draggingNode ? 'cursor-grabbing' : hoveredId ? 'cursor-pointer' : 'cursor-grab',
          )}
          onpointerdown={handlePointerDown}
          onpointermove={handlePointerMove}
          onpointerup={finishPointerGesture}
          onpointercancel={finishPointerGesture}
          onlostpointercapture={finishPointerGesture}
          onwheel={handleWheel}
          ondblclick={handleDoubleClick}
        ></canvas>
      {/if}

      <div class="pointer-events-none absolute bottom-2.5 left-3 flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
        <span class="inline-flex items-center gap-1.5">
          <span class="size-2 rounded-full bg-foreground"></span> In project
        </span>
        <span class="inline-flex items-center gap-1.5">
          <span class="size-2 rounded-full border border-dashed border-muted-foreground bg-background"></span> Missing
        </span>
        {#if unindexedPdfCount > 0}
          <span>{unindexedPdfCount} PDF{unindexedPdfCount === 1 ? '' : 's'} not yet indexed</span>
        {/if}
        {#if graph?.enrichmentTruncated}
          <span>Citing works capped to top matches</span>
        {/if}
      </div>

      {#if selectedNode}
        <aside
          aria-label="Selected paper details"
          class="absolute right-3 top-3 flex max-h-[calc(100%-24px)] w-80 flex-col rounded-md border border-border bg-popover text-xs text-popover-foreground shadow-popover"
        >
          <div class="flex items-start justify-between gap-2 border-b border-border p-3">
            <div class="min-w-0">
              <p class="text-[11px] text-muted-foreground">{nodeRoleLabel(selectedNode)}</p>
              <h2 class="mt-0.5 text-sm font-medium leading-snug text-foreground">{selectedNode.title}</h2>
              {#if authorYear(selectedNode) || selectedNode.venue}
                <p class="mt-1 text-muted-foreground">
                  {[authorYear(selectedNode), selectedNode.venue].filter(Boolean).join(' · ')}
                </p>
              {/if}
              {#if selectedNode.globalCitedByCount !== undefined}
                <p class="mt-0.5 text-[11px] text-muted-foreground">
                  {selectedNode.globalCitedByCount.toLocaleString()} global citations
                </p>
              {/if}
            </div>
            <button
              type="button"
              aria-label="Close paper details"
              class="rounded-sm p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
              onclick={() => { selectedId = null; }}
            >
              <X size={14} strokeWidth={1.75} />
            </button>
          </div>

          <div class="flex flex-wrap gap-1.5 border-b border-border px-3 py-2">
            {#if selectedNode.kind === 'project'}
              {@const source = projectSources.get(selectedNode.sourceId)}
              {#if source?.pdfPath}
                <Button size="sm" variant="default" onclick={() => workbench.openTab({ kind: 'pdf', sourceId: source.id }, { target: 'sibling' })}>
                  <BookOpen size={12} strokeWidth={1.75} /> Open PDF
                </Button>
              {/if}
              {#if source}
                <Button size="sm" variant="outline" onclick={() => workbench.openTab({ kind: 'source', sourceId: source.id }, { target: 'sibling' })}>
                  <Pencil size={12} strokeWidth={1.75} /> Metadata
                </Button>
              {/if}
              <Button
                size="sm"
                variant="outline"
                disabled={enriching}
                onclick={() => void workbench.enrichCitationGraph({ focusSourceId: selectedNode.kind === 'project' ? selectedNode.sourceId : undefined })}
              >
                <Globe size={12} strokeWidth={1.75} /> Expand online
              </Button>
            {:else}
              {@const ext = selectedNode}
              <Button
                size="sm"
                variant="default"
                disabled={promotion !== null}
                onclick={() => void promoteExternal(ext)}
              >
                {#if promotion?.id === ext.id}
                  <LoaderCircle size={12} class="animate-spin" /> Adding…
                {:else}
                  <Plus size={12} strokeWidth={1.75} /> Add to project
                {/if}
              </Button>
              {#if ext.doi || ext.url}
                <Button
                  size="sm"
                  variant="outline"
                  onclick={() => void window.maple.shell.openExternal(ext.doi ? `https://doi.org/${ext.doi}` : (ext.url ?? ''))}
                >
                  <ExternalLink size={12} strokeWidth={1.75} /> Open online
                </Button>
              {/if}
            {/if}
          </div>

          <div class="grid min-h-0 flex-1 gap-3 overflow-auto p-3">
            {#if selectedEdges.citedBy.length}
              <section class="grid gap-1.5">
                <h3 class="text-[11px] font-medium text-muted-foreground">
                  Cited by ({selectedEdges.citedBy.length})
                </h3>
                {#each selectedEdges.citedBy as paper (paper.id)}
                  {@const contexts = paper.kind === 'project' ? (contextsByFromSource[paper.sourceId] ?? []) : []}
                  <div class="grid gap-1 rounded-sm border border-border/60 bg-background/60 p-2">
                    <button
                      type="button"
                      class="truncate text-left font-medium text-maple-link hover:underline"
                      title={paper.title}
                      onclick={() => focusNode(paper.id)}
                    >
                      {paper.title}
                    </button>
                    {#if authorYear(paper)}
                      <span class="text-[11px] text-muted-foreground">{authorYear(paper)}</span>
                    {/if}
                    {#if contexts.length}
                      <div class="grid gap-1 pt-0.5">
                        {#each contexts.slice(0, 2) as ctx, idx (`${ctx.fromSourceId}:${idx}`)}
                          <button
                            type="button"
                            class="rounded-sm bg-accent/50 px-1.5 py-1 text-left text-[11px] text-foreground hover:bg-accent"
                            onclick={() => jumpToCitation(ctx)}
                          >
                            <span class="font-medium text-maple-link">
                              {ctx.page ? `p. ${ctx.page}` : 'Open PDF'}{ctx.section ? ` · ${ctx.section}` : ''}
                            </span>
                            {#if ctx.paragraphText}
                              <span class="mt-0.5 line-clamp-2 block text-muted-foreground">{ctx.paragraphText}</span>
                            {/if}
                          </button>
                        {/each}
                      </div>
                    {:else if paper.kind === 'project' && contextLoading}
                      <span class="text-[11px] text-muted-foreground">Loading citation context…</span>
                    {/if}
                  </div>
                {/each}
              </section>
            {/if}

            {#if selectedEdges.cites.length}
              <section class="grid gap-1">
                <h3 class="text-[11px] font-medium text-muted-foreground">
                  References in view ({selectedEdges.cites.length})
                </h3>
                {#each selectedEdges.cites.slice(0, 25) as paper (paper.id)}
                  <button
                    type="button"
                    class="flex items-center gap-1.5 truncate rounded-sm px-1 py-0.5 text-left hover:bg-accent"
                    title={paper.title}
                    onclick={() => focusNode(paper.id)}
                  >
                    <span
                      class={cn(
                        'size-1.5 shrink-0 rounded-full',
                        paper.kind === 'project'
                          ? 'bg-foreground'
                          : 'border border-dashed border-muted-foreground',
                      )}
                    ></span>
                    <span class="truncate text-maple-link">{paper.title}</span>
                  </button>
                {/each}
              </section>
            {/if}
          </div>
        </aside>
      {/if}
    </div>
  </div>
</div>
