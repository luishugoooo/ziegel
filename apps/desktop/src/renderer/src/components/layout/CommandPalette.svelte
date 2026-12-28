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
  import {
    balancePdfSearchHits,
    EMBEDDING_MIN_QUERY_LENGTH,
    type SemanticSearchHit,
  } from "@ziegel/shared";
  import { Command } from "bits-ui";
  import {
    BookOpen,
    Cloud,
    FileCode2,
    FileText,
    FolderOpen,
    NotebookText,
    Search,
    X,
  } from "lucide-svelte";
  import { tick, untrack } from "svelte";
  import type { SemanticVectorSearchHit } from "../../../../shared/ipc";
  import { authorYear } from "../../lib/sources";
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
  let snapshot = $derived(workbench.project.snapshot);
  let projectId = $derived(snapshot?.project.meta.id);
  let search = $state("");
  let selectedValue = $state("");
  let pointerSelectionDisabled = $state(true);
  let inputEl = $state<HTMLInputElement | null>(null);
  let listEl = $state<HTMLDivElement | null>(null);
  let trimmed = $derived(search.trim());
  let actionsOnly = $derived(search.trimStart().startsWith(">"));

  const zones = {
    abs: "abstract",
    body: "body",
    cap: "caption",
    ref: "reference",
    note: "note",
  } satisfies Record<string, SemanticSearchHit["zone"]>;
  type ZonePrefix = keyof typeof zones;
  const zoneKeys: ZonePrefix[] = ["abs", "body", "cap", "ref", "note"];
  const zonePrompts: Record<ZonePrefix, string> = {
    abs: "abstracts",
    body: "body text",
    cap: "captions",
    ref: "references",
    note: "notes",
  };
  const zoneNames: Record<SemanticSearchHit["zone"], string> = {
    abstract: "Abstract",
    body: "Body",
    caption: "Caption",
    reference: "Reference",
    highlight: "Highlight",
    note: "Note",
  };

  let prefix = $derived(
    trimmed.match(/^(abs|body|cap|ref|note):/i)?.[1]?.toLowerCase() as
      | ZonePrefix
      | undefined,
  );
  let prefixQuery = $derived(
    prefix ? trimmed.slice(prefix.length + 1).trim() : trimmed,
  );
  let emptyQuery = $derived(
    actionsOnly
      ? search.trimStart().slice(1).trim()
      : prefix
        ? prefixQuery
        : trimmed,
  );
  let searchKey = $derived(JSON.stringify([projectId, prefix]));
  let searchEnabled = $derived(
    open && !quickOpen && !actionsOnly && !!projectId && trimmed.length >= 2 && !!prefixQuery,
  );
  let selectedZones = $derived(prefix ? [zones[prefix]] : undefined);
  let hits = $state.raw<Array<SemanticSearchHit & { y?: number }>>([]);
  let hitsKey = $state<string | undefined>(undefined);
  let searching = $state(false);
  let vectorHits = $state.raw<SemanticVectorSearchHit[]>([]);
  let vectorHitsKey = $state<string | undefined>(undefined);
  let vectorSearching = $state(false);
  let vectorRequestSeq = 0;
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
  let words = $derived(
    (actionsOnly ? search.trimStart().slice(1) : search)
      .toLowerCase()
      .trim()
      .split(/\s+/)
      .filter(Boolean),
  );

  function matches(words: string[], text: string) {
    const haystack = text.toLowerCase();
    return words.every((word) => haystack.includes(word));
  }

  let filteredCommands = $derived(
    (quickOpen && !actionsOnly) || prefix
      ? []
      : commands.filter((item) =>
          matches(
            words,
            item.keywords ? `${item.label} ${item.keywords}` : item.label,
          ),
        ),
  );
  let projects = $derived(
    quickOpen || actionsOnly || prefix
      ? []
      : workbench.project.recentProjects.filter(
          (entry) =>
            entry.id !== projectId &&
            matches(words, `${entry.name} ${entry.path}`),
        ),
  );
  let remoteProjects = $derived(
    quickOpen || actionsOnly || prefix
      ? []
      : workbench.remoteProjects.filter((entry) =>
          matches(words, `${entry.name} synced cloud`),
        ),
  );
  let sources = $derived(
    actionsOnly || prefix
      ? []
      : (snapshot?.project.sources ?? []).filter((source) =>
          matches(
            words,
            `${source.title} ${source.citekey} ${authorYear(source)}`,
          ),
        ),
  );
  let visibleSources = $derived(sources.slice(0, MAX_SOURCES));
  let notes = $derived(
    actionsOnly || prefix
      ? []
      : (snapshot?.notes ?? [])
          .filter((note) => matches(words, `${note.title} ${note.path}`))
          .slice(0, MAX_FILES),
  );
  let typstFiles = $derived(
    actionsOnly || prefix
      ? []
      : (snapshot?.typstFiles ?? [])
          .filter((file) => matches(words, file.path))
          .slice(0, MAX_FILES),
  );
  let pdfHits = $derived(
    searchEnabled && hitsKey === searchKey ? hits.filter((hit) => hit.zone !== "note") : [],
  );
  let noteHits = $derived(
    searchEnabled && hitsKey === searchKey ? hits.filter((hit) => hit.zone === "note") : [],
  );
  let activeVectorHits = $derived(
    searchEnabled &&
      vectorHitsKey === searchKey &&
      prefix !== "ref" &&
      prefix !== "note" &&
      prefixQuery.length >= EMBEDDING_MIN_QUERY_LENGTH
      ? vectorHits
      : [],
  );
  let balancedPdf = $derived(balancePdfSearchHits(pdfHits, activeVectorHits));
  let hitGroups = $derived(
    balancedPdf.semanticFirst
      ? [
          {
            label: "Related in PDFs",
            items: balancedPdf.semanticHits,
            isNote: false,
          },
          { label: "In PDFs", items: balancedPdf.lexicalHits, isNote: false },
          { label: "In notes", items: noteHits, isNote: true },
        ]
      : [
          { label: "In PDFs", items: balancedPdf.lexicalHits, isNote: false },
          { label: "In notes", items: noteHits, isNote: true },
          {
            label: "Related in PDFs",
            items: balancedPdf.semanticHits,
            isNote: false,
          },
        ],
  );
  let visibleValues = $derived([
    ...filteredCommands.map((item) => `cmd:${item.label}`),
    ...projects.map((entry) => `project:${entry.id}`),
    ...remoteProjects.map((entry) => `remote-project:${entry.id}`),
    ...visibleSources.map((source) => `source:${source.id}`),
    ...notes.map((note) => `note:${note.path}`),
    ...typstFiles.map((file) => `typst:${file.path}`),
    ...hitGroups.flatMap((group) => group.items.map((hit) => `hit:${hit.id}`)),
  ]);
  let hasResults = $derived(visibleValues.length > 0);

  $effect.pre(() => {
    if (open) {
      search = "";
      hits = [];
      hitsKey = undefined;
      searching = false;
      vectorHits = [];
      vectorHitsKey = undefined;
      vectorSearching = false;
      userNavigated = false;
      lastSearch = "";
      pointerSelectionDisabled = true;
      lastPointer = null;
      untrack(() => {
        void workbench.refreshRemoteProjects();
      });
    }
  });

  $effect.pre(() => {
    if (!open) return;
    const currentSearch = search;
    const items = visibleValues;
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
    const key = searchKey;
    if (!searchEnabled) {
      hits = [];
      hitsKey = undefined;
      searching = false;
      return;
    }
    const query = prefixQuery;
    const queryZones = selectedZones;
    if (untrack(() => hitsKey) !== key) {
      hits = [];
      hitsKey = key;
    }
    let live = true;
    searching = true;
    const timer = setTimeout(() => {
      void window.ziegel.semantic
        .search(query, queryZones)
        .then((results) => {
          if (live) {
            hits = results;
            hitsKey = key;
          }
        })
        .catch(() => {
          if (live) hits = [];
        })
        .finally(() => {
          if (live) searching = false;
        });
    }, 50);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  });

  $effect.pre(() => {
    const key = searchKey;
    if (
      !searchEnabled ||
      prefix === "ref" ||
      prefix === "note" ||
      prefixQuery.length < EMBEDDING_MIN_QUERY_LENGTH
    ) {
      vectorHits = [];
      vectorHitsKey = undefined;
      vectorSearching = false;
      return;
    }
    const query = prefixQuery;
    const queryZones = selectedZones;
    if (untrack(() => vectorHitsKey) !== key) {
      vectorHits = [];
      vectorHitsKey = key;
    }
    const requestId = `palette-${++vectorRequestSeq}`;
    let live = true;
    let started = false;
    vectorSearching = true;
    const timer = setTimeout(() => {
      if (!live) return;
      started = true;
      void window.ziegel.semantic
        .searchVectors({
          requestId,
          query,
          zones: queryZones,
          limit: 12,
        })
        .then((results) => {
          if (live) {
            vectorHits = results;
            vectorHitsKey = key;
          }
        })
        .catch(() => {
          if (live) vectorHits = [];
        })
        .finally(() => {
          if (live) vectorSearching = false;
        });
    }, 150);
    return () => {
      live = false;
      clearTimeout(timer);
      if (started) {
        void window.ziegel.semantic.cancelVectorSearch(requestId).catch(() => {});
      }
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
      noMatchQuery = searching || vectorSearching ? "" : trimmed;
    }
  });

  function hitLocation(hit: SemanticSearchHit) {
    const section = hit.section?.trim() || zoneNames[hit.zone];
    return [section, hit.page ? `p. ${hit.page}` : ""]
      .filter(Boolean)
      .join(" · ");
  }

  function openHit(hit: SemanticSearchHit & { y?: number; lexicalIds?: string[] }) {
    if (hit.notePath && hit.highlightId) {
      workbench.openNoteAtHighlight(hit.notePath,hit.highlightId);
    } else if (hit.notePath) {
      workbench.layout.openTab(
        { kind: "note", notePath: hit.notePath },
        { preview: true },
      );
    } else if (hit.sourceId) {
      const source = snapshot?.project.sources.find(
        ({ id }) => id === hit.sourceId,
      );
      if (source?.attachments.length)
        workbench.jumpToLocation(
          source.id,
          {
            attachmentSha256:hit.attachmentSha256,
            page: hit.page ?? 1,
            y: hit.y,
            bboxes: hit.bboxes,
            chunkIds: hit.lexicalIds?.length ? hit.lexicalIds : [hit.id],
            snippet: hit.snippet,
            highlightId: hit.highlightId,
          },
          { preview: true },
        );
      else if (source) workbench.sources.openSource(source, { preview: true });
    }
  }

  function setPrefix(next?: ZonePrefix) {
    const stripped = search
      .trimStart()
      .replace(/^(?:abs|body|cap|ref|note):\s*/i, "");
    search = next ? `${next}: ${stripped}` : stripped;
    inputEl?.focus();
  }

  function togglePrefix(key: ZonePrefix) {
    setPrefix(prefix === key ? undefined : key);
  }

  function handleKeyDownCapture(event: KeyboardEvent) {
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
  const row =
    "group/row flex h-8 w-full min-w-0 cursor-default items-center gap-2.5 rounded-sm px-2 text-sm outline-none data-selected:bg-accent data-selected:text-accent-foreground";
  const iconClass =
    "shrink-0 text-muted-foreground group-data-selected/row:text-foreground/75";

  $effect(() => {
    void search;
    if (listEl) listEl.scrollTop = 0;
  });

  async function choose(action: () => void) {
    open = false;
    await tick();
    action();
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
          {#if prefix && !prefixQuery}
            <span>Type to search in {zonePrompts[prefix]}…</span>
          {:else if emptyQuery}
            <span>{showNoMatches ? "No matches" : "Searching…"}</span>
            {#if prefix}
              <button
                type="button"
                tabindex={-1}
                class="mt-0.5 text-2xs text-ziegel-link hover:underline"
                onmousedown={(event) => event.preventDefault()}
                onclick={() => setPrefix(undefined)}
              >
                Search all zones
              </button>
            {/if}
          {:else}
            <span
              >{quickOpen ? "No files in this project yet" : "No matches"}</span
            >
          {/if}
        </div>
      {/if}

      {#if filteredCommands.length}
        <Command.Group class={groupClass}>
          <Command.GroupHeading class={headingClass}
            >Commands</Command.GroupHeading
          >
          {#each filteredCommands as item (item.label)}
            <Command.Item
              value={`cmd:${item.label}`}
              class={row}
              onSelect={() => void choose(item.action)}
            >
              <item.icon size={14} strokeWidth={1.75} class={iconClass} />
              <span class="min-w-0 flex-1 truncate">{item.label}</span>
              {#if item.shortcut}
                <kbd
                  class="ml-auto shrink-0 pl-2 text-2xs text-muted-foreground"
                  >{item.shortcut}</kbd
                >
              {/if}
            </Command.Item>
          {/each}
        </Command.Group>
      {/if}

      {#if projects.length || remoteProjects.length}
        <Command.Group class={groupClass}>
          <Command.GroupHeading class={headingClass}
            >Projects</Command.GroupHeading
          >
          {#each projects as entry (entry.id)}
            <Command.Item
              value={`project:${entry.id}`}
              class={row}
              onSelect={() =>
                void choose(
                  () =>
                    void workbench.project.changeProject(() =>
                      window.ziegel.projects.openRecent(entry.id),
                    ),
                )}
            >
              <FolderOpen size={14} strokeWidth={1.75} class={iconClass} />
              <span class="min-w-0 flex-1 truncate">{entry.name}</span>
              <span
                title={entry.path}
                class="max-w-[42%] shrink-0 truncate text-2xs text-muted-foreground"
                >{entry.managed ? "Managed" : entry.path}</span
              >
            </Command.Item>
          {/each}
          {#each remoteProjects as entry (entry.id)}
            {const billingPaused = $derived(entry.syncAvailability === 'billing_paused')}
            <Command.Item
              value={`remote-project:${entry.id}`}
              disabled={billingPaused}
              class={row}
              onSelect={() => {
                if (!billingPaused) {
                  void choose(() => void workbench.openRemoteProject(entry.id));
                }
              }}
            >
              <Cloud size={14} strokeWidth={1.75} class={iconClass} />
              <span class="min-w-0 flex-1 truncate">{entry.name}</span>
              <span
                class="max-w-[42%] shrink-0 truncate text-2xs {billingPaused
                  ? 'text-ziegel-warning'
                  : 'text-muted-foreground'}"
                >{billingPaused ? "Billing paused" : "Synced"}</span
              >
            </Command.Item>
          {/each}
        </Command.Group>
      {/if}

      {#if visibleSources.length}
        <Command.Group class={groupClass}>
          <Command.GroupHeading class={headingClass}
            >Sources</Command.GroupHeading
          >
          {#each visibleSources as source (source.id)}
            {const meta = $derived(authorYear(source))}
            <Command.Item
              value={`source:${source.id}`}
              class={row}
              onSelect={() => void choose(() => workbench.sources.openSource(source))}
            >
              <SourceIcon {source} size={14} strokeWidth={1.75} />
              <span class="min-w-0 flex-1 truncate">{source.title}</span>
              {#if meta}
                <span
                  class="max-w-[34%] shrink-0 truncate text-2xs text-muted-foreground tabular-nums"
                  >{meta}</span
                >
              {/if}
            </Command.Item>
          {/each}
          {#if sources.length > MAX_SOURCES}
            <div class="px-2 py-1 text-2xs text-muted-foreground">
              Showing {MAX_SOURCES} of {sources.length} matching sources — keep typing
              to narrow.
            </div>
          {/if}
        </Command.Group>
      {/if}

      {#if notes.length}
        <Command.Group class={groupClass}>
          <Command.GroupHeading class={headingClass}>Notes</Command.GroupHeading
          >
          {#each notes as note (note.path)}
            <Command.Item
              value={`note:${note.path}`}
              class={row}
              onSelect={() =>
                void choose(() =>
                  workbench.layout.openTab({ kind: "note", notePath: note.path }),
                )}
            >
              <NotebookText size={14} strokeWidth={1.75} class={iconClass} />
              <span class="min-w-0 flex-1 truncate">{note.title}</span>
            </Command.Item>
          {/each}
        </Command.Group>
      {/if}

      {#if typstFiles.length}
        <Command.Group class={groupClass}>
          <Command.GroupHeading class={headingClass}>Typst</Command.GroupHeading
          >
          {#each typstFiles as file (file.path)}
            <Command.Item
              value={`typst:${file.path}`}
              class={row}
              onSelect={() =>
                void choose(() =>
                  workbench.layout.openTab({ kind: "typst", filePath: file.path }),
                )}
            >
              <FileCode2 size={14} strokeWidth={1.75} class={iconClass} />
              <span class="min-w-0 flex-1 truncate"
                >{file.path.slice("typst/".length)}</span
              >
            </Command.Item>
          {/each}
        </Command.Group>
      {/if}

      {#each hitGroups as group (group.label)}
        {#if group.items.length}
          <Command.Group class={groupClass}>
            <Command.GroupHeading class={headingClass}
              >{group.label}</Command.GroupHeading
            >
            {#each group.items as hit (hit.id)}
              {const location = $derived(hitLocation(hit))}
              <Command.Item
                value={`hit:${hit.id}`}
                class={cn(row, "h-auto min-h-8 items-start py-1.5")}
                onSelect={() => void choose(() => openHit(hit))}
              >
                {#if group.isNote}
                  <NotebookText
                    size={14}
                    strokeWidth={1.75}
                    class={cn(iconClass, "mt-0.5")}
                  />
                {:else}
                  <BookOpen
                    size={14}
                    strokeWidth={1.75}
                    class={cn(iconClass, "mt-0.5")}
                  />
                {/if}
                <div class="min-w-0 flex-1">
                  <div class="flex min-w-0 items-baseline gap-2">
                    <span
                      class="min-w-0 flex-1 truncate font-medium text-foreground"
                      >{hit.title}</span
                    >
                    {#if location}
                      <span
                        class="max-w-[42%] shrink-0 truncate text-2xs text-muted-foreground tabular-nums"
                        >{location}</span
                      >
                    {/if}
                  </div>
                  <div class="mt-0.5 truncate text-xs text-muted-foreground">
                    {hit.snippet}
                  </div>
                </div>
              </Command.Item>
            {/each}
          </Command.Group>
        {/if}
      {/each}
    </Command.List>

    <div
      class="flex h-7 shrink-0 items-center justify-between gap-3 border-t bg-muted/30 px-3.5 text-2xs text-muted-foreground"
    >
      {#if snapshot && !quickOpen && !actionsOnly}
        <div class="flex min-w-0 items-center gap-1 overflow-hidden">
          <span class="shrink-0">Narrow</span>
          {#each zoneKeys as key (key)}
            {const active = $derived(prefix === key)}
            <button
              type="button"
              tabindex={-1}
              aria-pressed={active}
              onmousedown={(event) => event.preventDefault()}
              onclick={() => togglePrefix(key)}
              class={cn(
                "rounded-sm px-1 py-0.5 font-mono transition-colors duration-75 motion-reduce:transition-none",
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
