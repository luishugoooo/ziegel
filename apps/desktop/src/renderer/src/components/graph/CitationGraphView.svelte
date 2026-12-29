<script lang="ts">
  import { formatAuthorName } from '@ziegel/shared';
  import { attachmentLabel } from '@ziegel/shared';
  import type {
    ExternalGraphNode,
    WorkspaceGraphNode,
    VisualCitationContext,
    VisualCitationGraph,
    VisualCitationNode,
  } from '@ziegel/shared';
  import {
    BookOpen,
    CircleAlert,
    ExternalLink,
    Globe,
    List,
    LoaderCircle,
    Maximize2,
    Pencil,
    Plus,
    Search,
    X,
  } from 'lucide-svelte';
  import { untrack } from 'svelte';
  import { authorYear, collectionPath } from '../../lib/sources';
  import { theme } from '../../lib/stores/theme.svelte';
  import { workbench } from '../../lib/stores/workbench.svelte';
  import Button from '../ui/Button.svelte';
  import Input from '../ui/Input.svelte';
  import Select from '../ui/Select.svelte';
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
    connectedPaperIds,
    fitCameraToLayout,
    scopeGraph,
    type GraphRoleFilter,
    type GraphSizeMode,
    type LayoutNode,
  } from './graph-layout';

  let canvas = $state<HTMLCanvasElement>();
  let viewWidth = $state(0);
  let stageWidth = $state(0);
  let stageHeight = $state(0);

  let collectionId = $state('');
  let roleFilter = $state<GraphRoleFilter>('all');
  let sizeMode = $state<GraphSizeMode>('local');
  let searchQuery = $state('');
  let listOpen = $state(false);
  let listLimit = $state(60);
  let referenceLimit = $state(25);
  let detailsAtStart = $state(false);
  const sidePanelWidth = 344;
  const narrowWidth = 2 * sidePanelWidth;
  let narrow = $derived(stageWidth < narrowWidth);
  let fullWidthList = $derived(viewWidth < 560);

  let selectedId = $state<string | null>(null);
  let hoveredId = $state<string | null>(null);
  let promotion = $state.raw<{
    id: string;
    graph: VisualCitationGraph;
  } | null>(null);
  let awaitingPromotedId = $state<string | null>(null);

  let camera = $state<CameraTransform>({ x: 0, y: 0, scale: 1 });
  let cameraMode = $state<'overview' | 'focus' | 'manual'>('overview');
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

  let graph = $derived(promotion?.graph ?? workbench.semantic.visualCitationGraph);
  let collections = $derived(workbench.workspace.collections);
  let workspaceSources = $derived(workbench.workspace.sourcesById);
  let enrichmentStatus = $derived(workbench.semantic.citationEnrichmentStatus);
  let enriching = $derived(enrichmentStatus?.state === 'enriching');
  let enrichedAt = $derived(graph?.enrichedAt);
  let enrichmentError = $derived(enrichmentStatus?.state === 'error');
  let enrichmentAction = $derived(
    enrichmentError ? 'Retry OpenAlex enrichment' : 'Refresh OpenAlex data',
  );
  let enrichmentTitle = $derived(
    enrichmentError && enrichmentStatus?.error
      ? `${enrichmentAction} · ${enrichmentStatus.error}`
      : enrichedAt
        ? `${enrichmentAction} · Last updated ${new Date(enrichedAt).toLocaleString()}`
        : enrichmentAction,
  );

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

  // Promoted papers are initially unfiled. Keep one in its original collection
  // view until the reader moves on.
  let promotedId = $state<string | null>(null);
  let pinnedNodeId = $derived(selectedId === promotedId ? promotedId : null);
  let scope = $derived(graph && scopeGraph(graph, { collectionId, roleFilter, pinnedNodeId }));
  let extraId = $derived(selectedId && !scope?.overviewIds.has(selectedId) ? selectedId : null);

  let layout = $derived.by(() => {
    if (!scope) {
      return {
        nodes: [],
        nodeById: new Map<string, LayoutNode>(),
        edges: [],
        similarityEdges: [],
      };
    }
    const next = computeGraphLayout(scope, extraId, sizeMode, positionsById);
    for (const item of next.nodes) {
      positionsById.set(item.id, { x: item.x, y: item.y });
    }
    return next;
  });

  let matchedIds = $derived.by(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return null;
    const hits = new Set<string>();
    for (const n of scope?.nodes ?? []) {
      const haystack = [
        n.title,
        n.year,
        n.venue,
        n.doi,
        n.kind === 'workspace' ? n.citekey : undefined,
        ...n.authors.map(formatAuthorName),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (haystack.includes(q)) hits.add(n.id);
    }
    return hits;
  });

  let selectedNode = $derived<VisualCitationNode | null>(
    (selectedId && scope?.nodeById.get(selectedId)) || null,
  );

  let selectedEdges = $derived.by(() => {
    const citedBy: VisualCitationNode[] = [];
    const cites: VisualCitationNode[] = [];
    if (!selectedNode || !scope) return { citedBy, cites };
    for (const edge of scope.edges) {
      if (edge.to === selectedNode.id) {
        const from = scope.nodeById.get(edge.from);
        if (from) citedBy.push(from);
      } else if (edge.from === selectedNode.id) {
        const to = scope.nodeById.get(edge.to);
        if (to) cites.push(to);
      }
    }
    // List visible connections first, then the rest of the bibliography.
    const { overviewIds } = scope;
    const compare = (a: VisualCitationNode, b: VisualCitationNode) =>
      Number(overviewIds.has(b.id)) - Number(overviewIds.has(a.id)) || a.title.localeCompare(b.title);
    return { citedBy: citedBy.sort(compare), cites: cites.sort(compare) };
  });

  let listVisible = $derived(listOpen || matchedIds !== null);
  let listNodes = $derived.by(() => {
    if (!listVisible || !scope) return [];
    const { nodes, scopedDegreeById } = scope;
    return nodes
      .filter((node) => !matchedIds || matchedIds.has(node.id))
      .map((node) => ({ node, id: node.id, scopedDegree: scopedDegreeById.get(node.id) ?? 0 }))
      .sort((a, b) => b.scopedDegree - a.scopedDegree || a.node.title.localeCompare(b.node.title));
  });

  function closeList() {
    searchQuery = '';
    listOpen = false;
    listLimit = 60;
  }

  function changeFilter() {
    promotedId = null;
    hoveredId = null;
    cameraMode = 'overview';
  }

  $effect(() => {
    if (!workbench.semantic.noscoFullAvailable || !workbench.workspace.snapshot) return;
    if (!graph) {
      untrack(() => void workbench.semantic.refreshVisualCitationGraph());
    } else if (!enrichmentStatus && graph.nodes.some((node) => node.kind === 'workspace')) {
      untrack(() => void workbench.semantic.enrichCitationGraph({ quiet: true }));
    }
  });

  // A direct click keeps the paper under the pointer. Navigating from a
  // list instead frames its neighborhood, including after the list closes.
  $effect(() => {
    if (cameraMode === 'manual' || !stageWidth || !stageHeight) return;
    let nodes = layout.nodes;
    if (cameraMode === 'focus' && selectedNode) {
      const connected = connectedPaperIds(layout, selectedNode.id);
      nodes = nodes.filter((item) => connected.has(item.id));
    }
    const width = stageWidth;
    const height = stageHeight;
    untrack(() => framePapers(nodes, width, height));
  });

  // Reset collection filter if collection was deleted.
  $effect(() => {
    if (collectionId && !collections.some((c) => c.id === collectionId)) {
      changeFilter();
      collectionId = '';
    }
  });

  // Keep the selection across filters when the paper is still in scope.
  $effect(() => {
    if (!selectedId || !scope) return;
    const present = scope.nodeById.has(selectedId);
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
    referenceLimit = 25;
    const citingWorkspaceIds = selectedEdges.citedBy
      .filter((n): n is WorkspaceGraphNode => n.kind === 'workspace' && n.hasNoscoIndex)
      .map((n) => n.sourceId);
    const seq = ++contextSeq;
    contextsByFromSource = {};
    if (!target || !citingWorkspaceIds.length) {
      contextLoading = false;
      return;
    }
    contextLoading = true;
    void window.ziegel.nosco
      .getCitationContexts(citingWorkspaceIds.slice(0, 12), target.id)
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
    const currentState = { selectedId: selectedNode?.id ?? null, hoveredId, matchedIds };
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

  function framePapers(nodes: LayoutNode[], width: number, height: number) {
    const insetX = selectedNode && width >= narrowWidth ? sidePanelWidth : 0;
    const insetY = selectedNode && width < narrowWidth ? height / 2 : 0;
    const fit = fitCameraToLayout(nodes, width - insetX, height - insetY);
    if (detailsAtStart) {
      fit.x += insetX;
      fit.y += insetY;
    }
    camera = fit;
  }

  function fitView() {
    cameraMode = 'overview';
    framePapers(layout.nodes, stageWidth, stageHeight);
  }

  function closeDetails() {
    selectedId = null;
    hoveredId = null;
    if (cameraMode !== 'manual') fitView();
  }

  function focusNode(id: string) {
    cameraMode = 'focus';
    hoveredId = null;
    selectedId = id;
    detailsAtStart = false;
    searchQuery = '';
    if (narrow || fullWidthList) closeList();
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
    cameraMode = 'manual';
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
      if (!gesture.nodeId) closeDetails();
      else if (matchedIds) focusNode(gesture.nodeId);
      else if (canvas) {
        if (cameraMode === 'focus') cameraMode = 'manual';
        selectedId = gesture.nodeId;
        const rect = canvas.getBoundingClientRect();
        detailsAtStart = narrow
          ? event.clientY - rect.top > rect.height / 2
          : event.clientX - rect.left > rect.width / 2;
      }
    }
    pointerGesture = null;
    draggingNode = false;
  }

  function handleWheel(event: WheelEvent) {
    if (!canvas) return;
    event.preventDefault();
    cameraMode = 'manual';
    const rect = canvas.getBoundingClientRect();
    const sx = event.clientX - rect.left;
    const sy = event.clientY - rect.top;
    const factor = Math.exp(-event.deltaY * 0.0014);
    const minScale = Math.min(0.2, camera.scale);
    const nextScale = Math.max(minScale, Math.min(3.5, camera.scale * factor));
    const ratio = nextScale / camera.scale;
    camera = {
      x: sx - (sx - camera.x) * ratio,
      y: sy - (sy - camera.y) * ratio,
      scale: nextScale,
    };
  }

  function handleDoubleClick(event: MouseEvent) {
    const hit = nodeAtPointer(event);
    if (hit?.node.kind === 'workspace') {
      const source = workspaceSources.get(hit.node.sourceId);
      if (source) workbench.sources.openSource(source, { target: 'sibling' });
    }
  }

  async function promoteExternal(node: ExternalGraphNode) {
    if (promotion || !graph) return;
    // Workspace updates can refresh the graph before the import returns its source ID.
    promotion = { id: node.id, graph };
    try {
      const result = await workbench.semantic.promoteGraphNode(node.importPayload);
      if (result) {
        const id = result.source.id;
        const position = positionsById.get(node.id);
        if (position && !positionsById.has(id)) {
          positionsById.set(id, position);
        }
        if (selectedId === node.id) {
          promotedId = id;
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
      workbench.layout.openTab(
        { kind: 'reader', sourceId: context.fromSourceId },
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
    if (node.kind === 'workspace') {
      if (node.hasNoscoIndex) return 'In workspace · Indexed';
      if (node.hasPdf) return 'In workspace · PDF pending';
      return 'In workspace · Metadata only';
    }
    if (node.role === 'both') return 'Prior & citing work';
    if (node.role === 'derivative') return 'Cites this workspace';
    return 'Referenced work';
  }
</script>

<div class="relative flex h-full min-h-0 min-w-0 flex-col bg-background">
  <div class="chrome flex min-h-8 shrink-0 flex-wrap items-center gap-1.5 border-b border-border px-2 py-0.5 text-xs">
    {#if collections.length}
      <Select
        label="Filter by collection"
        class="h-6 w-auto max-w-44 rounded-sm border-border text-xs"
        bind:value={collectionId}
        onValueChange={changeFilter}
        options={[
          { value: '', label: 'All sources' },
          ...collections.map((collection) => ({
            value: collection.id,
            label: collectionPath(collections, collection.id),
          })),
        ]}
      />
    {/if}

    {#if hasDerivativeNodes}
      <Select
        label="Filter external paper direction"
        class="h-6 w-auto rounded-sm border-border text-xs"
        bind:value={roleFilter}
        onValueChange={changeFilter}
        options={[
          { value: 'all', label: 'Prior & citing' },
          { value: 'prior', label: 'Prior works' },
          { value: 'derivative', label: 'Citing works' },
        ]}
      />
    {/if}

    {#if hasGlobalCounts}
      <Select
        label="Node size metric"
        class="h-6 w-auto rounded-sm border-border text-xs"
        bind:value={sizeMode}
        options={[
          { value: 'local', label: 'Size: Workspace links' },
          { value: 'global', label: 'Size: Global citations' },
        ]}
      />
    {/if}

    <div class="relative flex items-center">
      <Search size={12} strokeWidth={1.75} class="pointer-events-none absolute left-2 text-muted-foreground" />
      <Input
        aria-label="Search graph nodes"
        placeholder="Find paper…"
        bind:value={searchQuery}
        oninput={() => { listLimit = 60; }}
        onkeydown={(event) => {
          if (event.isComposing) return;
          if (event.key === 'Escape') searchQuery = '';
          if (event.key === 'Enter' && matchedIds && listNodes[0]) focusNode(listNodes[0].id);
        }}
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
        {const message = $derived(enrichmentStatus?.message ?? 'Checking OpenAlex…')}
        <span class="grid size-6 place-items-center text-muted-foreground" role="status" title={message}>
          <LoaderCircle size={14} aria-hidden="true" class="animate-spin motion-reduce:animate-none" />
          <span class="sr-only">{message}</span>
        </span>
      {:else if enrichmentError || enrichedAt}
        <Button
          size="icon"
          class="text-muted-foreground"
          title={enrichmentTitle}
          aria-label={enrichmentAction}
          onclick={() => void workbench.semantic.enrichCitationGraph({ force: Boolean(enrichedAt && !enrichmentError), quiet: true })}
        >
          {#if enrichmentError}
            <CircleAlert size={14} strokeWidth={1.75} />
          {:else}
            <Globe size={14} strokeWidth={1.75} />
          {/if}
        </Button>
      {/if}
      <Button
        size="icon"
        title="Paper list"
        aria-label="Toggle paper list"
        aria-pressed={listVisible}
        class={listVisible ? 'bg-accent text-foreground' : ''}
        onclick={() => { if (listVisible) closeList(); else listOpen = true; }}
      >
        <List size={14} strokeWidth={1.75} />
      </Button>
      <Button size="icon" title="Fit view" aria-label="Fit graph to view" onclick={fitView}>
        <Maximize2 size={14} strokeWidth={1.75} />
      </Button>
    </div>
  </div>

  <div bind:clientWidth={viewWidth} class="relative flex min-h-0 flex-1 overflow-hidden">
    {#if listVisible}
      <aside
        aria-label="Graph papers list"
        class={cn(
          'flex shrink-0 flex-col',
          fullWidthList ? 'absolute inset-0 z-10 bg-sidebar' : 'w-64 border-r border-border bg-sidebar/60',
        )}
      >
        <div class="flex items-center justify-between border-b border-border px-2.5 py-1.5 text-xs text-muted-foreground">
          <span>{listNodes.length} paper{listNodes.length === 1 ? '' : 's'}</span>
          <button type="button" aria-label="Close list" class="hover:text-foreground" onclick={closeList}>
            <X size={12} />
          </button>
        </div>
        <div class="min-h-0 flex-1 overflow-auto p-1">
          {#each listNodes.slice(0, listLimit) as item (item.id)}
            {const active = $derived(selectedId === item.id)}
            <button
              type="button"
              class={cn(
                'flex w-full items-start gap-2 rounded-sm px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent/60 focus-visible:ring-1 focus-visible:ring-ring',
                active && 'bg-accent text-foreground font-medium',
              )}
              onclick={() => focusNode(item.id)}
            >
              <span
                class={cn(
                  'mt-1 size-2 shrink-0 rounded-full',
                  item.node.kind === 'workspace'
                    ? 'bg-foreground'
                    : 'border border-muted-foreground/70 bg-transparent',
                )}
              ></span>
              <span class="min-w-0 flex-1">
                <span class="line-clamp-2 leading-snug">{item.node.title}</span>
                <span class="block truncate text-2xs text-muted-foreground">
                  {authorYear(item.node)}{item.scopedDegree ? ` · ${item.scopedDegree} link${item.scopedDegree === 1 ? '' : 's'}` : ''}
                </span>
              </span>
            </button>
          {:else}
            <p class="px-2 py-3 text-xs text-muted-foreground">No matching papers.</p>
          {/each}
          {#if listNodes.length > listLimit}
            <Button size="sm" onclick={() => { listLimit += 60; }}>Show more papers</Button>
          {/if}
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
        <div class="grid h-full place-content-center px-6 text-center text-xs text-muted-foreground">
          <p>{!workbench.workspace.sources.length ? 'No sources yet' : 'No papers match the current filter.'}</p>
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
          onpointerleave={() => { hoveredId = null; }}
          onpointerup={finishPointerGesture}
          onpointercancel={finishPointerGesture}
          onlostpointercapture={finishPointerGesture}
          onwheel={handleWheel}
          ondblclick={handleDoubleClick}
        ></canvas>
      {/if}

      {#if selectedNode}
        {#key selectedNode.id}
        <aside
          aria-label="Selected paper details"
          class={cn(
            'absolute rounded-md border border-border bg-popover text-xs text-popover-foreground shadow-popover',
            narrow ? 'inset-x-3 max-h-[calc(50%-12px)] overflow-auto' : 'top-3 flex max-h-[calc(100%-24px)] w-80 flex-col overflow-auto',
            narrow ? (detailsAtStart ? 'top-3' : 'bottom-3') : (detailsAtStart ? 'left-3' : 'right-3'),
          )}
        >
          <div class="flex items-start justify-between gap-2 border-b border-border p-3">
            <div class="min-w-0">
              <p class="text-2xs text-muted-foreground">{nodeRoleLabel(selectedNode)}</p>
              <h2 class="mt-0.5 text-sm font-medium leading-snug text-foreground">{selectedNode.title}</h2>
              {#if authorYear(selectedNode) || selectedNode.venue}
                <p class="mt-1 text-muted-foreground">
                  {[authorYear(selectedNode), selectedNode.venue].filter(Boolean).join(' · ')}
                </p>
              {/if}
              {#if selectedNode.globalCitedByCount !== undefined}
                <p class="mt-0.5 text-2xs text-muted-foreground tabular-nums">
                  {selectedNode.globalCitedByCount.toLocaleString()} global citations
                </p>
              {/if}
            </div>
            <button
              type="button"
              aria-label="Close paper details"
              class="rounded-sm p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
              onclick={closeDetails}
            >
              <X size={14} strokeWidth={1.75} />
            </button>
          </div>

          <div class="flex flex-wrap gap-1.5 border-b border-border px-3 py-2">
            {#if selectedNode.kind === 'workspace'}
              {const source = $derived(workspaceSources.get(selectedNode.sourceId))}
              {const primary = $derived(source?.attachments[0])}
              {#if source && primary}
                <Button size="sm" variant="default" onclick={() => workbench.layout.openTab({ kind: 'reader', sourceId: source.id }, { target: 'sibling' })}>
                  {#if primary.kind === 'snapshot'}<Globe size={12} strokeWidth={1.75} />{:else}<BookOpen size={12} strokeWidth={1.75} />{/if} Open {attachmentLabel(primary.kind)}
                </Button>
              {/if}
              {#if source}
                <Button size="sm" variant="outline" onclick={() => workbench.layout.openTab({ kind: 'source', sourceId: source.id }, { target: 'sibling' })}>
                  <Pencil size={12} strokeWidth={1.75} /> Metadata
                </Button>
              {/if}
              <Button
                size="sm"
                variant="outline"
                title="Expand online via OpenAlex"
                disabled={enriching}
                onclick={() => void workbench.semantic.enrichCitationGraph({ focusSourceId: selectedNode.kind === 'workspace' ? selectedNode.sourceId : undefined })}
              >
                <Globe size={12} strokeWidth={1.75} /> Expand
              </Button>
            {:else}
              {const ext = $derived(selectedNode)}
              <Button
                size="sm"
                variant="default"
                disabled={promotion !== null}
                onclick={() => void promoteExternal(ext)}
              >
                {#if promotion?.id === ext.id}
                  <LoaderCircle size={12} class="animate-spin" /> Adding…
                {:else}
                  <Plus size={12} strokeWidth={1.75} /> Add to workspace
                {/if}
              </Button>
              {#if ext.doi || ext.url}
                <Button
                  size="sm"
                  variant="outline"
                  onclick={() => void window.ziegel.shell.openExternal(ext.doi ? `https://doi.org/${ext.doi}` : (ext.url ?? ''))}
                >
                  <ExternalLink size={12} strokeWidth={1.75} /> Open online
                </Button>
              {/if}
            {/if}
          </div>

          <div class="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-auto p-3">
            {#if selectedEdges.citedBy.length}
              <section class="grid gap-1.5">
                <h3 class="text-2xs font-medium text-muted-foreground">
                  Cited by ({selectedEdges.citedBy.length})
                </h3>
                {#each selectedEdges.citedBy as paper (paper.id)}
                  {const contexts = $derived(paper.kind === 'workspace' ? (contextsByFromSource[paper.sourceId] ?? []) : [])}
                  <div class="grid gap-1 border-b border-border/60 pb-2 last:border-b-0 last:pb-0">
                    <button
                      type="button"
                      class="truncate text-left font-medium text-ziegel-link hover:underline"
                      title={paper.title}
                      onpointerenter={() => { if (layout.nodeById.has(paper.id)) hoveredId = paper.id; }}
                      onpointerleave={() => { hoveredId = null; }}
                      onclick={() => focusNode(paper.id)}
                    >
                      {paper.title}
                    </button>
                    {#if authorYear(paper)}
                      <span class="text-2xs text-muted-foreground">{authorYear(paper)}</span>
                    {/if}
                    {#if contexts.length}
                      <div class="grid gap-1 pt-0.5">
                        {#each contexts.slice(0, 2) as ctx, idx (`${ctx.fromSourceId}:${idx}`)}
                          <button
                            type="button"
                            class="rounded-sm bg-accent/50 px-1.5 py-1 text-left text-2xs text-foreground hover:bg-accent"
                            onclick={() => jumpToCitation(ctx)}
                          >
                            <span class="font-medium text-ziegel-link">
                              {ctx.page ? `p. ${ctx.page}` : 'Open PDF'}{ctx.section ? ` · ${ctx.section}` : ''}
                            </span>
                            {#if ctx.paragraphText}
                              <span class="mt-0.5 line-clamp-2 text-muted-foreground">{ctx.paragraphText}</span>
                            {/if}
                          </button>
                        {/each}
                      </div>
                    {:else if paper.kind === 'workspace' && contextLoading}
                      <span class="text-2xs text-muted-foreground">Loading citation context…</span>
                    {/if}
                  </div>
                {/each}
              </section>
            {/if}

            {#if selectedEdges.cites.length}
              <section class="grid gap-1">
                <h3 class="text-2xs font-medium text-muted-foreground">
                  References ({selectedEdges.cites.length})
                </h3>
                {#each selectedEdges.cites.slice(0, referenceLimit) as paper (paper.id)}
                  <button
                    type="button"
                    class="flex items-center gap-1.5 truncate rounded-sm px-1 py-0.5 text-left hover:bg-accent"
                    title={paper.title}
                    onpointerenter={() => { if (layout.nodeById.has(paper.id)) hoveredId = paper.id; }}
                    onpointerleave={() => { hoveredId = null; }}
                    onclick={() => focusNode(paper.id)}
                  >
                    <span
                      class={cn(
                        'size-1.5 shrink-0 rounded-full',
                        paper.kind === 'workspace'
                          ? 'bg-foreground'
                          : 'border border-muted-foreground/70 bg-transparent',
                      )}
                    ></span>
                    <span class="truncate text-ziegel-link">{paper.title}</span>
                  </button>
                {/each}
                {#if selectedEdges.cites.length > referenceLimit}
                  <Button size="sm" onclick={() => { referenceLimit += 25; }}>Show more references</Button>
                {/if}
              </section>
            {/if}
          </div>
        </aside>
        {/key}
      {/if}
    </div>
  </div>
</div>
