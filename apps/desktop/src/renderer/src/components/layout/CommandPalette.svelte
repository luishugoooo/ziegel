<script lang="ts" module>
  import type { Check } from "lucide-svelte";
  export interface PaletteCommand {
    label: string;
    icon: typeof Check;
    action: () => void;
    shortcut?: string;
    keywords?: string;
  }
</script>

<script lang="ts">
  import type { SearchHit, SourceItem } from "@ziegel/shared";
  import { Command } from "bits-ui";
  import {
    BookOpen,
    Cloud,
    FileCode2,
    FolderOpen,
    Highlighter,
    NotebookText,
    Plus,
    Search,
    X,
  } from "lucide-svelte";
  import { tick, untrack } from "svelte";
  import {
    loadPaletteRecents,
    mergeAndDiversifyHits,
    paletteZoneKeys,
    paletteZoneNames,
    paletteZonePrompts,
    paletteZones,
    parsePaletteQuery,
    planCompoundPassageSearch,
    recordPaletteRecent,
    scoreCommand,
    scoreNote,
    scoreSource,
    scoreTypstFile,
    scoreWorkspace,
    type PaletteZoneKey,
  } from "../../lib/command-palette";
  import { authorYear, collectionPath } from "../../lib/sources";
  import { openAddSource } from "../../lib/stores/modals.svelte";
  import { workbench } from "../../lib/stores/workbench.svelte";
  import SourceIcon from "../sources/SourceIcon.svelte";
  import Dialog from "../ui/Dialog.svelte";
  import { cn } from "../ui/utils";

  let {
    open = $bindable(false),
    quickOpen = false,
    commands,
  }: {
    open?: boolean;
    quickOpen?: boolean;
    commands: PaletteCommand[];
  } = $props();

  let snapshot = $derived(workbench.workspace.snapshot);
  let workspaceId = $derived(snapshot?.workspace.meta.id);
  let collections = $derived(snapshot?.workspace.collections ?? []);
  let noteCollections = $derived(snapshot?.workspace.noteCollections ?? []);
  let allSources = $derived(snapshot?.workspace.sources ?? []);
  let allNotes = $derived(snapshot?.notes ?? []);
  let allTypstFiles = $derived(snapshot?.typstFiles ?? []);

  let search = $state("");
  let selectedValue = $state("");
  let pointerSelectionDisabled = $state(true);
  let inputEl = $state<HTMLInputElement | null>(null);
  let listEl = $state<HTMLDivElement | null>(null);
  let recentWorkspaceKeys = $state.raw<string[]>([]);
  let recentGlobalKeys = $state.raw<string[]>([]);

  let parsed = $derived(parsePaletteQuery(search));
  let trimmed = $derived(parsed.trimmed);
  let actionsOnly = $derived(parsed.mode === "commands");
  let activeZones = $derived(parsed.zones);
  let primaryZone = $derived(parsed.primaryZone);
  let hasZoneFilter = $derived(activeZones.length > 0);
  let emptyQuery = $derived(
    actionsOnly
      ? parsed.text
      : parsed.atScope
        ? parsed.atScope.passageQuery
        : parsed.text,
  );

  let compoundPlan = $derived(
    open && !quickOpen && workspaceId
      ? planCompoundPassageSearch(allSources, parsed)
      : null,
  );
  let fullTextQuery = $derived(
    parsed.atScope ? parsed.atScope.passageQuery : parsed.text,
  );
  let searchEnabled = $derived(
    open &&
      !quickOpen &&
      !actionsOnly &&
      !parsed.identifier &&
      !!workspaceId &&
      ((fullTextQuery.length >= 2 &&
        (parsed.mode !== "sources" || Boolean(compoundPlan))) ||
        Boolean(compoundPlan)),
  );
  let searchScopeKey = $derived(
    searchEnabled
      ? JSON.stringify({
          workspaceId,
          zones: activeZones,
          query: fullTextQuery,
          compound: compoundPlan,
        })
      : "",
  );

  interface MergedHit {
    hit: SearchHit;
    paletteScore: number;
    scoped: boolean;
  }

  let hits = $state.raw<{ scopeKey: string; items: MergedHit[] }>();
  let searching = $state(false);
  let inputSettled = $state(false);
  let noMatchQuery = $state("");
  // Extending a miss keeps the status steady. Replacing it starts a fresh search.
  let showNoMatches = $derived(
    !searchEnabled || (!!noMatchQuery && trimmed.startsWith(noMatchQuery)),
  );
  let userNavigated = false;
  let lastSearch = "";
  let lastPointer: { x: number; y: number } | null = null;

  const MAX_SOURCES = 40;
  const MAX_FILES = 30;
  const MAX_RECENT = 6;

  interface PaletteRow {
    value: string;
    label: string;
    title?: string;
    meta?: string;
    metaTone?: "muted" | "warning";
    tabularMeta?: boolean;
    shortcut?: string;
    snippet?: string;
    icon?: typeof Check;
    source?: SourceItem;
    disabled?: boolean;
    score: number;
    usageKey?: string;
    onSelect: (sibling: boolean) => void;
  }

  interface PaletteGroup {
    id: string;
    heading?: string;
    items: PaletteRow[];
    footerNote?: string;
    score: number;
    order: number;
  }

  let openTabKeys = $derived.by(() => {
    const keys = new Set<string>();
    for (const tab of workbench.layout.allTabs) {
      if (tab.kind === "reader" || tab.kind === "source") {
        keys.add(`source:${tab.sourceId}`);
      } else if (tab.kind === "note") {
        keys.add(`note:${tab.notePath}`);
      } else if (tab.kind === "typst" || tab.kind === "typst-preview") {
        keys.add(`typst:${tab.filePath}`);
      }
    }
    return keys;
  });

  let workspaceRecentRank = $derived(
    new Map(recentWorkspaceKeys.map((key, idx) => [key, idx])),
  );
  let globalRecentRank = $derived(
    new Map(recentGlobalKeys.map((key, idx) => [key, idx])),
  );

  function recencyBoost(key: string): number {
    const idx = workspaceRecentRank.get(key) ?? globalRecentRank.get(key);
    return (idx !== undefined ? Math.max(1, 6 - idx * 0.5) : 0) + (openTabKeys.has(key) ? 4 : 0);
  }

  function openHit(hit: SearchHit, sibling: boolean) {
    const target = sibling ? ({ target: "sibling" } as const) : {};
    if (hit.notePath && hit.highlightId) {
      workbench.openNoteAtHighlight(
        hit.notePath,
        hit.highlightId,
        0,
        sibling ? "sibling" : undefined,
      );
    } else if (hit.notePath) {
      workbench.layout.openTab(
        { kind: "note", notePath: hit.notePath },
        { preview: true, ...target },
      );
    } else if (hit.sourceId) {
      const source = snapshot?.workspace.sources.find(({ id }) => id === hit.sourceId);
      if (source?.attachments.length) {
        workbench.jumpToLocation(
          source.id,
          {
            attachmentSha256: hit.attachmentSha256,
            page: hit.page ?? 1,
            bboxes: hit.bboxes,
            snippet: hit.snippet,
            highlightId: hit.highlightId,
          },
          { preview: true, ...target },
        );
      } else if (source) {
        workbench.sources.openSource(source, { preview: true, ...target });
      }
    }
  }

  function hitLocation(hit: SearchHit) {
    const section = hit.section?.trim() || paletteZoneNames[hit.zone];
    return [section, hit.page ? `p. ${hit.page}` : ""].filter(Boolean).join(" · ");
  }

  function toCommandRow(item: PaletteCommand, score: number): PaletteRow {
    const value = `cmd:${item.label}`;
    return {
      value,
      usageKey: value,
      label: item.label,
      shortcut: item.shortcut,
      icon: item.icon,
      score,
      onSelect: () => item.action(),
    };
  }

  function toSourceRow(source: SourceItem, score: number): PaletteRow {
    const value = `source:${source.id}`;
    return {
      value,
      usageKey: value,
      label: source.title,
      meta: authorYear(source) || undefined,
      tabularMeta: true,
      source,
      score,
      onSelect: (sibling) =>
        workbench.sources.openSource(source, sibling ? { target: "sibling" } : {}),
    };
  }

  function toNoteRow(note: (typeof allNotes)[number], score: number): PaletteRow {
    const value = `note:${note.path}`;
    const colId = note.collectionIds[0];
    return {
      value,
      usageKey: value,
      label: note.title,
      meta: colId ? collectionPath(noteCollections, colId) || undefined : undefined,
      icon: NotebookText,
      score,
      onSelect: (sibling) =>
        workbench.layout.openTab(
          { kind: "note", notePath: note.path },
          sibling ? { target: "sibling" } : {},
        ),
    };
  }

  function toTypstRow(file: (typeof allTypstFiles)[number], score: number): PaletteRow {
    const value = `typst:${file.path}`;
    return {
      value,
      usageKey: value,
      label: file.path.replace(/^typst\//, ""),
      icon: FileCode2,
      score,
      onSelect: (sibling) =>
        workbench.layout.openTab(
          { kind: "typst", filePath: file.path },
          sibling ? { target: "sibling" } : {},
        ),
    };
  }

  let groups = $derived.by<PaletteGroup[]>(() => {
    const result: PaletteGroup[] = [];
    const shownRecent = new Set<string>();

    // Empty query: surface open tabs & MRU items first.
    if (!trimmed) {
      const byKey = new Map<string, PaletteRow>();
      if (!quickOpen) {
        for (const item of commands) byKey.set(`cmd:${item.label}`, toCommandRow(item, 0));
      }
      for (const source of allSources) byKey.set(`source:${source.id}`, toSourceRow(source, 0));
      for (const note of allNotes) byKey.set(`note:${note.path}`, toNoteRow(note, 0));
      for (const file of allTypstFiles) byKey.set(`typst:${file.path}`, toTypstRow(file, 0));

      const activeTab = workbench.layout.activeTab;
      const activeKey =
        activeTab?.kind === "reader" || activeTab?.kind === "source"
          ? `source:${activeTab.sourceId}`
          : activeTab?.kind === "note"
            ? `note:${activeTab.notePath}`
            : activeTab?.kind === "typst" || activeTab?.kind === "typst-preview"
              ? `typst:${activeTab.filePath}`
              : undefined;

      const recentRows: PaletteRow[] = [];
      for (const key of [
        ...recentWorkspaceKeys,
        ...recentGlobalKeys,
        ...[...openTabKeys].filter((k) => k !== activeKey),
        ...(activeKey ? [activeKey] : []),
      ]) {
        if (shownRecent.has(key)) continue;
        const row = byKey.get(key);
        if (!row) continue;
        shownRecent.add(key);
        recentRows.push(row);
        if (recentRows.length >= MAX_RECENT) break;
      }
      if (recentRows.length) {
        result.push({ id: "recent", heading: "Recent", items: recentRows, score: 0, order: 0 });
      }
    }

    // Commands
    if ((!quickOpen || actionsOnly) && !hasZoneFilter && parsed.mode !== "sources") {
      const items = !trimmed || (actionsOnly && !parsed.terms.length)
        ? commands
            .filter((item) => !shownRecent.has(`cmd:${item.label}`))
            .map((item) => toCommandRow(item, 0))
        : commands
            .flatMap((item) => {
              const s = scoreCommand(item, parsed);
              return s < 0 ? [] : [toCommandRow(item, s + recencyBoost(`cmd:${item.label}`))];
            })
            .sort((a, b) => b.score - a.score);
      if (items.length) {
        result.push({ id: "commands", heading: "Commands", items, score: items[0].score, order: 1 });
      }
    }

    // Workspaces
    if (!quickOpen && parsed.mode === "all" && !hasZoneFilter) {
      const localRows = workbench.workspace.recentWorkspaces
        .filter((entry) => entry.id !== workspaceId)
        .flatMap((entry): PaletteRow[] => {
          const s = trimmed ? scoreWorkspace(entry, parsed) : 0;
          if (s < 0) return [];
          const value = `workspace:${entry.id}`;
          return [{
            value,
            usageKey: value,
            label: entry.name,
            title: entry.path,
            meta: entry.managed ? undefined : entry.path,
            icon: FolderOpen,
            score: s + recencyBoost(value),
            onSelect: () =>
              void workbench.workspace.changeWorkspace(() =>
                window.ziegel.workspaces.openRecent(entry.id),
              ),
          }];
        });
      const remoteRows = workbench.remoteWorkspaces.flatMap((entry): PaletteRow[] => {
        const s = trimmed ? scoreWorkspace({ name: entry.name, path: "synced cloud" }, parsed) : 0;
        if (s < 0) return [];
        const paused = entry.syncAvailability === "billing_paused";
        const value = `remote-workspace:${entry.id}`;
        return [{
          value,
          usageKey: value,
          label: entry.name,
          meta: paused ? "Billing paused" : "Synced",
          metaTone: paused ? "warning" : "muted",
          icon: Cloud,
          disabled: paused,
          score: s + recencyBoost(value),
          onSelect: () => {
            if (!paused) void workbench.openRemoteWorkspace(entry.id);
          },
        }];
      });
      const items = trimmed
        ? [...localRows, ...remoteRows].sort((a, b) => b.score - a.score)
        : [...localRows, ...remoteRows];
      if (items.length) {
        result.push({ id: "workspaces", heading: "Workspaces", items, score: items[0].score, order: 5 });
      }
    }

    // Sources
    let matchedSourceCount = 0;
    if (!actionsOnly && !hasZoneFilter) {
      const sourceQuery = parsed.atScope ? parsePaletteQuery(`@${parsed.atScope.sourceQuery}`) : parsed;
      const items = !trimmed
        ? allSources
            .filter((s) => !shownRecent.has(`source:${s.id}`))
            .map((s) => toSourceRow(s, recencyBoost(`source:${s.id}`)))
            .sort((a, b) => b.score - a.score)
        : allSources
            .flatMap((s) => {
              const score = scoreSource(s, sourceQuery, collections);
              return score < 0 ? [] : [toSourceRow(s, score + recencyBoost(`source:${s.id}`))];
            })
            .sort((a, b) => b.score - a.score);
      matchedSourceCount = items.length;
      if (items.length) {
        result.push({
          id: "sources",
          heading: "Sources",
          items: items.slice(0, MAX_SOURCES),
          footerNote:
            items.length > MAX_SOURCES
              ? `Showing ${MAX_SOURCES} of ${items.length} matching sources — keep typing to narrow.`
              : undefined,
          score: parsed.atScope ? Math.min(items[0].score, 35) : items[0].score,
          order: 2,
        });
      }
    }

    // Smart action: paste DOI / arXiv / ISBN / PMID / URL not in workspace → instant lookup
    if (snapshot && !quickOpen && parsed.identifier && matchedSourceCount === 0) {
      const id = parsed.identifier;
      result.push({
        id: "smart",
        items: [{
          value: `smart:add-id:${id.lookupInput}`,
          label: `Add source from ${id.label}`,
          meta: "Look up",
          icon: Plus,
          score: 200,
          onSelect: () => openAddSource("identifier", "", id.lookupInput),
        }],
        score: 200,
        order: 0,
      });
    }

    // Notes
    if (!actionsOnly && !hasZoneFilter && parsed.mode !== "sources") {
      const items = !trimmed
        ? allNotes
            .filter((n) => !shownRecent.has(`note:${n.path}`))
            .map((n) => toNoteRow(n, recencyBoost(`note:${n.path}`)))
            .sort((a, b) => b.score - a.score)
            .slice(0, MAX_FILES)
        : allNotes
            .flatMap((n) => {
              const s = scoreNote(n, parsed, noteCollections);
              return s < 0 ? [] : [toNoteRow(n, s + recencyBoost(`note:${n.path}`))];
            })
            .sort((a, b) => b.score - a.score)
            .slice(0, MAX_FILES);
      if (items.length) {
        result.push({ id: "notes", heading: "Notes", items, score: items[0].score, order: 3 });
      }
    }

    // Typst files
    if (!actionsOnly && !hasZoneFilter && parsed.mode !== "sources") {
      const items = !trimmed
        ? allTypstFiles
            .filter((f) => !shownRecent.has(`typst:${f.path}`))
            .map((f) => toTypstRow(f, recencyBoost(`typst:${f.path}`)))
            .sort((a, b) => b.score - a.score)
            .slice(0, MAX_FILES)
        : allTypstFiles
            .flatMap((f) => {
              const s = scoreTypstFile(f, parsed);
              return s < 0 ? [] : [toTypstRow(f, s + recencyBoost(`typst:${f.path}`))];
            })
            .sort((a, b) => b.score - a.score)
            .slice(0, MAX_FILES);
      if (items.length) {
        result.push({ id: "typst", heading: "Typst", items, score: items[0].score, order: 4 });
      }
    }

    // Full-text hits (PDFs / Highlights / Notes)
    const activeHits = searchEnabled && hits?.scopeKey === searchScopeKey ? hits.items : [];
    const toHitRow = ({ hit, paletteScore }: MergedHit): PaletteRow => ({
      value: `hit:${hit.id}`,
      usageKey: hit.notePath
        ? `note:${hit.notePath}`
        : hit.sourceId
          ? `source:${hit.sourceId}`
          : undefined,
      label: hit.title,
      meta: hitLocation(hit) || undefined,
      tabularMeta: true,
      snippet: hit.snippet,
      icon: hit.zone === "note" ? NotebookText : hit.zone === "highlight" ? Highlighter : BookOpen,
      score: paletteScore,
      onSelect: (sibling) => openHit(hit, sibling),
    });
    const pdfHitRows = activeHits.filter(({ hit }) => hit.zone !== "note").map(toHitRow);
    const noteHitRows = activeHits.filter(({ hit }) => hit.zone === "note").map(toHitRow);
    if (pdfHitRows.length) {
      result.push({
        id: "pdf-hits",
        heading: primaryZone === "hl" ? "Highlights" : "In PDFs",
        items: pdfHitRows,
        score: pdfHitRows[0].score,
        order: 6,
      });
    }
    if (noteHitRows.length) {
      result.push({
        id: "note-hits",
        heading: "In notes",
        items: noteHitRows,
        score: noteHitRows[0].score,
        order: 7,
      });
    }

    return trimmed
      ? result.sort((a, b) => b.score - a.score || a.order - b.order)
      : result.sort((a, b) => a.order - b.order);
  });

  let rowsByValue = $derived(
    new Map(groups.flatMap((g) => g.items).map((row) => [row.value, row])),
  );
  let selectableValues = $derived(
    groups.flatMap((g) => g.items.filter((row) => !row.disabled).map((row) => row.value)),
  );
  let hasResults = $derived(groups.some((g) => g.items.length > 0));

  $effect.pre(() => {
    if (open) {
      search = "";
      hits = undefined;
      searching = false;
      userNavigated = false;
      lastSearch = "";
      pointerSelectionDisabled = true;
      lastPointer = null;
      const wsId = workspaceId;
      untrack(() => {
        const recents = loadPaletteRecents(wsId);
        recentWorkspaceKeys = recents.workspace;
        recentGlobalKeys = recents.global;
        void workbench.refreshRemoteWorkspaces();
      });
    }
  });

  $effect.pre(() => {
    if (!open) return;
    const currentSearch = search;
    const items = selectableValues;
    const searchChanged = currentSearch !== lastSearch;
    lastSearch = currentSearch;
    if (searchChanged) {
      userNavigated = false;
      pointerSelectionDisabled = true;
      lastPointer = null;
      selectedValue = items[0] ?? "";
      return;
    }
    const current = untrack(() => selectedValue);
    if (!userNavigated || !current || !items.includes(current)) {
      selectedValue = items[0] ?? "";
    }
  });

  $effect.pre(() => {
    if (!searchEnabled) {
      hits = undefined;
      searching = false;
      return;
    }
    const scopeKey = searchScopeKey;
    const query = fullTextQuery;
    const queryZones = activeZones.length
      ? activeZones.map((key) => paletteZones[key])
      : undefined;
    const plan = compoundPlan;
    let live = true;
    searching = true;
    const timer = setTimeout(async () => {
      const [generalHits, scopedHits] = await Promise.all([
        plan?.explicit || query.length < 2
          ? Promise.resolve<SearchHit[]>([])
          : window.ziegel.workspaces.search(query, queryZones).catch(() => []),
        plan
          ? window.ziegel.workspaces
              .search(plan.query, queryZones, { sourceIds: plan.sourceIds })
              .catch(() => [])
          : Promise.resolve<SearchHit[]>([]),
      ]);
      if (live) {
        hits = {
          scopeKey,
          items: mergeAndDiversifyHits(generalHits, scopedHits, {
            maxPerSource: plan?.explicit ? 0 : 3,
          }),
        };
        searching = false;
      }
    }, 45);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  });

  $effect.pre(() => {
    inputSettled = false;
    if (!searchEnabled || !trimmed) return;
    const timer = setTimeout(() => {
      inputSettled = true;
    }, 300);
    return () => clearTimeout(timer);
  });

  $effect.pre(() => {
    if (!searchEnabled || hasResults) {
      noMatchQuery = "";
    } else if (inputSettled) {
      noMatchQuery = searching ? "" : trimmed;
    }
  });

  function setZoneFilter(next?: PaletteZoneKey) {
    const stripped = search
      .trimStart()
      .replace(/(?:^|\s)(?:abs|abstract|body|cap|caption|ref|reference|hl|highlight|note):/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    search = next ? `${next}: ${stripped}` : stripped;
    inputEl?.focus();
  }

  function handleKeyDownCapture(event: KeyboardEvent) {
    if (
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key === "Enter"
    ) {
      const row = rowsByValue.get(selectedValue);
      if (row && !row.disabled) {
        event.preventDefault();
        event.stopPropagation();
        void choose(row, true);
        return;
      }
    }
    if (
      event.key === "ArrowDown" ||
      event.key === "ArrowUp" ||
      event.key === "Home" ||
      event.key === "End"
    ) {
      userNavigated = true;
      pointerSelectionDisabled = true;
      lastPointer = null;
    }
  }

  function handlePointerMoveCapture(event: PointerEvent) {
    if (!pointerSelectionDisabled) return;
    if (!lastPointer) {
      lastPointer = { x: event.clientX, y: event.clientY };
      return;
    }
    if (
      Math.abs(event.clientX - lastPointer.x) > 1 ||
      Math.abs(event.clientY - lastPointer.y) > 1
    ) {
      pointerSelectionDisabled = false;
      userNavigated = true;
    }
  }

  const groupClass =
    "min-w-0 [&+[data-command-group]]:mt-1.5 [&+[data-command-group]]:border-t [&+[data-command-group]]:border-border/60 [&+[data-command-group]]:pt-1.5";
  const headingClass =
    "px-2 pt-0.5 pb-1 text-2xs font-medium text-muted-foreground";
  const rowClass =
    "group/row flex h-8 w-full min-w-0 cursor-default items-center gap-2.5 rounded-sm px-2 text-sm outline-none data-selected:bg-accent data-selected:text-accent-foreground";
  const iconClass =
    "shrink-0 text-muted-foreground group-data-selected/row:text-foreground/75";

  $effect(() => {
    void search;
    if (listEl) listEl.scrollTop = 0;
  });

  async function choose(item: PaletteRow, sibling = false) {
    if (item.disabled) return;
    if (item.usageKey) recordPaletteRecent(item.usageKey, workspaceId);
    open = false;
    await tick();
    item.onSelect(sibling);
  }
</script>

<Dialog
  bind:open
  title={quickOpen ? "Open a file" : "Search or run a command"}
  compact
  class="top-[15vh] max-w-xl translate-y-0 gap-0 overflow-hidden p-0"
>
  <Command.Root
    label="Workbench commands"
    loop
    shouldFilter={false}
    vimBindings={false}
    bind:value={selectedValue}
    disablePointerSelection={pointerSelectionDisabled}
    onkeydowncapture={handleKeyDownCapture}
    onpointermovecapture={handlePointerMoveCapture}
    class="flex min-w-0 flex-col overflow-hidden"
  >
    <div
      class="flex h-11 shrink-0 items-center gap-2.5 border-b px-3.5 text-muted-foreground"
    >
      <Search size={14} strokeWidth={1.75} class="shrink-0" />
      <Command.Input
        bind:ref={inputEl}
        aria-label={quickOpen
          ? "Find a source or file"
          : "Search or run a command"}
        bind:value={search}
        placeholder={quickOpen
          ? "Find a source or file"
          : "Search or run a command"}
        class="h-full min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
      />
      {#if search}
        <button
          type="button"
          tabindex={-1}
          aria-label="Clear search"
          class="grid size-5 shrink-0 place-items-center rounded-sm text-muted-foreground transition-colors duration-75 motion-reduce:transition-none hover:bg-accent hover:text-foreground"
          onmousedown={(event) => event.preventDefault()}
          onclick={() => {
            search = "";
            inputEl?.focus();
          }}
        >
          <X size={12} strokeWidth={1.75} />
        </button>
      {/if}
      <kbd
        class="inline-flex h-5 shrink-0 items-center rounded-sm border border-border/80 bg-muted/60 px-1.5 text-2xs text-muted-foreground"
        >Esc</kbd
      >
    </div>

    <Command.List
      bind:ref={listEl}
      class="max-h-[min(56dvh,384px)] overflow-y-auto overflow-x-hidden p-1.5"
    >
      {#if !hasResults}
        <div
          class="flex min-h-20 flex-col items-center justify-center gap-1 px-4 py-6 text-center text-xs text-muted-foreground"
          role="status"
        >
          {#if hasZoneFilter && !parsed.text}
            <span
              >Type to search in {primaryZone
                ? paletteZonePrompts[primaryZone]
                : activeZones.map((key) => paletteZonePrompts[key]).join(" & ")}…</span
            >
          {:else if emptyQuery}
            <span>{showNoMatches ? "No matches" : "Searching…"}</span>
            {#if hasZoneFilter}
              <button
                type="button"
                tabindex={-1}
                class="mt-0.5 text-2xs text-ziegel-link hover:underline"
                onmousedown={(event) => event.preventDefault()}
                onclick={() => setZoneFilter(undefined)}
              >
                Search all zones
              </button>
            {/if}
          {:else}
            <span
              >{quickOpen
                ? "No files in this workspace yet"
                : "No matches"}</span
            >
          {/if}
        </div>
      {/if}

      {#each groups as group (group.id)}
        <Command.Group class={groupClass}>
          {#if group.heading}
            <Command.GroupHeading class={headingClass}
              >{group.heading}</Command.GroupHeading
            >
          {/if}
          {#each group.items as item (item.value)}
            <Command.Item
              value={item.value}
              disabled={item.disabled}
              class={item.snippet
                ? cn(rowClass, "h-auto min-h-8 items-start py-1.5")
                : rowClass}
              onSelect={() => void choose(item)}
            >
              {#if item.source}
                <SourceIcon source={item.source} size={14} strokeWidth={1.75} />
              {:else if item.icon}
                <item.icon
                  size={14}
                  strokeWidth={1.75}
                  class={item.snippet ? cn(iconClass, "mt-0.5") : iconClass}
                />
              {/if}

              {#if item.snippet}
                <div class="min-w-0 flex-1">
                  <div class="flex min-w-0 items-baseline gap-2">
                    <span
                      class="min-w-0 flex-1 truncate font-medium text-foreground"
                      >{item.label}</span
                    >
                    {#if item.meta}
                      <span
                        class="max-w-[42%] shrink-0 truncate text-2xs text-muted-foreground tabular-nums"
                        >{item.meta}</span
                      >
                    {/if}
                  </div>
                  <div class="mt-0.5 truncate text-xs text-muted-foreground">
                    {item.snippet}
                  </div>
                </div>
              {:else}
                <span title={item.title} class="min-w-0 flex-1 truncate"
                  >{item.label}</span
                >
                {#if item.shortcut}
                  <kbd
                    class="ml-auto shrink-0 pl-2 text-2xs text-muted-foreground"
                    >{item.shortcut}</kbd
                  >
                {:else if item.meta}
                  <span
                    title={item.title}
                    class={cn(
                      "max-w-[42%] shrink-0 truncate text-2xs",
                      item.metaTone === "warning"
                        ? "text-ziegel-warning"
                        : "text-muted-foreground",
                      item.tabularMeta && "tabular-nums",
                    )}>{item.meta}</span
                  >
                {/if}
              {/if}
            </Command.Item>
          {/each}
          {#if group.footerNote}
            <div class="px-2 py-1 text-2xs text-muted-foreground">
              {group.footerNote}
            </div>
          {/if}
        </Command.Group>
      {/each}
    </Command.List>

    <div
      class="flex h-8 shrink-0 items-center justify-between gap-3 border-t bg-muted/30 px-3.5 text-2xs text-muted-foreground"
    >
      {#if snapshot && !quickOpen && !actionsOnly && parsed.mode === "all"}
        <div class="flex min-w-0 items-center gap-1 overflow-hidden">
          <span class="mr-0.5 shrink-0">Narrow</span>
          {#each paletteZoneKeys as key (key)}
            {const active = $derived(activeZones.includes(key))}
            <button
              type="button"
              tabindex={-1}
              aria-pressed={active}
              onmousedown={(event) => event.preventDefault()}
              onclick={() => setZoneFilter(primaryZone === key ? undefined : key)}
              class={cn(
                "rounded-sm px-1.5 py-0.5 font-mono transition-colors duration-75 motion-reduce:transition-none",
                active
                  ? "bg-accent font-medium text-foreground"
                  : "hover:bg-accent/70 hover:text-foreground",
              )}
            >
              {key}:
            </button>
          {/each}
        </div>
      {:else}
        <span class="truncate"
          >{quickOpen
            ? "Quick open"
            : actionsOnly
              ? "Commands"
              : parsed.mode === "sources"
                ? "Sources"
                : "Type > for commands"}</span
        >
      {/if}
      <div class="hidden shrink-0 items-center gap-2 sm:flex">
        <span>↑↓ navigate</span>
        <span aria-hidden="true">·</span>
        <span>↵ {actionsOnly ? "run" : "open"}</span>
      </div>
    </div>
  </Command.Root>
</Dialog>
