# Ziegel — Design Specification

Applies to the desktop app (Electron, Svelte 5, and Tailwind v4) and Ziegel Connector for Chromium and Firefox.

## 0. Principles

1. **Ink on paper.** Warm neutrals do the work. Ziegel red is a *signal*: active tab, focus, the one primary action, the brand mark. If a screen has more than ~3 red things, something is wrong.
2. **One line, one fact.** No subtitles under titles, no counts on folders, no status badges in lists. Secondary info goes in muted text on the same line, or in a tooltip or hover card.
3. **Chrome is quiet.** Hairline borders, no decorative cards, no gradients. Shadows only on things that float.
4. **Dense but legible.** 13px UI, 26px rows, a 4px grid. Content (notes, PDFs, Typst) gets the space, not the chrome.
5. **Paper is truth.** PDF and Typst pages stay paper-white in both themes. Dark mode only dims them a little.

The desktop renderer, mobile workspace, website, and connector share the palette from `@ziegel/ui/styles/tokens.css`.

---

## 1. Color palette & tokens

All values are OKLCH. Hex values (for Electron/manifest only) are in §1.4.

### 1.1 Shared design tokens

`@ziegel/ui/styles/tokens.css` owns the light and dark OKLCH palette including chrome, chart, highlight, and syntax tokens. The desktop imports it alongside Tailwind in `app.css` and maps the tokens to utilities with `@theme inline`. The connector bundles the shared palette through `popup.css`.

The light palette uses warm parchment and ink. The dark palette uses roasted walnut and warm cream. Both use terracotta for the brand and primary actions. The desktop reader can locally opt into the light palette with `.reader-light`.

### 1.2 Base layer

```css
@layer base {
  * { @apply border-border outline-ring/50; }
  :root { color-scheme: light; }
  .dark { color-scheme: dark; }
  html { font-size: 16px; }                 /* keep rem = 16px; UI zoom via webContents.setZoomFactor */
  body {
    @apply bg-background text-foreground font-sans text-sm antialiased;
    font-feature-settings: "cv11";          /* Inter single-storey a: a little softer */
    cursor: default;
  }
  ::selection { background: var(--ziegel-selection); }
  .chrome { user-select: none; }            /* titlebar, tabs, sidebar, toolbars */

  ::-webkit-scrollbar { width: 10px; height: 10px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb {
    background: var(--ziegel-scrollbar);
    border: 3px solid transparent; background-clip: content-box; border-radius: 999px;
  }
  ::-webkit-scrollbar-thumb:hover { border-width: 2px; }
  ::-webkit-scrollbar-corner { background: transparent; }
}
```

### 1.3 Usage rules

| Token | Use for | Never use for |
|---|---|---|
| `--sidebar` | All chrome: titlebar, sidebar, tab strips, PDF side panel | Content surfaces |
| `--background` | Pane content, active tab, toolbars inside panes | — |
| `--primary` | Active tab indicator, the single primary button per surface, checked controls, caret | Icons in lists, headings, links |
| `--ziegel-link` | Page-jump links, `@cite` keys, Markdown links | Buttons |
| `--accent` / `--sidebar-accent` | Hover (at `/60`) and selected (solid) row fills | Text |
| `--destructive` | Delete confirmation, errors | Decorative red, highlights |

### 1.4 Hex fallbacks (Electron / manifest only)

| Purpose | Light | Dark |
|---|---|---|
| `BrowserWindow.backgroundColor` (avoids flash) | `#fbf9f5` | `#1c1612` |
| `titleBarOverlay.color` (= `--sidebar`) | `#f5f0e9` | `#15100d` |
| `titleBarOverlay.symbolColor` | `#352c25` | `#d6d0c6` |
| Brand mark | `#ba4e38` | `#e37e67` |
| Extension toolbar icon (works on light and dark toolbars) | `#c55c46` | same |

---

## 2. PDF highlight palette

There are four colors, in this order: **Amber** (default), **Ziegel**, **Sage**, **Slate**. The keyboard shortcuts are `1`–`4`.

Overlays depend on the **page mode**, not the UI theme. PDF pages are paper in both themes. Swatch dots and note tints follow the **UI theme** (§1.1 `--hl-*`).

### 2.1 Values

| Color | Dot · Light | Dot · Dark | Overlay · Paper/Sepia (multiply) | Strong (pulse) | Overlay · Night page (normal) |
|---|---|---|---|---|---|
| Amber | `oklch(0.76 0.14 75)` | `oklch(0.80 0.13 78)` | `rgba(240, 180, 60, 0.40)` | `rgba(240, 180, 60, 0.70)` | `rgba(235, 179, 83, 0.24)` |
| Ziegel | `oklch(0.60 0.15 32)` | `oklch(0.70 0.14 32)` | `rgba(226, 104, 84, 0.32)` | `rgba(226, 104, 84, 0.58)` | `rgba(232, 122, 101, 0.24)` |
| Sage | `oklch(0.64 0.08 140)` | `oklch(0.74 0.08 140)` | `rgba(120, 170, 105, 0.36)` | `rgba(120, 170, 105, 0.62)` | `rgba(144, 184, 136, 0.24)` |
| Slate | `oklch(0.58 0.07 245)` | `oklch(0.72 0.07 245)` | `rgba(96, 140, 190, 0.34)` | `rgba(96, 140, 190, 0.60)` | `rgba(128, 170, 206, 0.24)` |

On a white page, multiply gives these results: Amber ≈ `#f9e0b1`, Ziegel ≈ `#f9cfc8`, Sage ≈ `#cfe0c9`, Slate ≈ `#c9d8e9`. Black text stays black, so contrast holds.

### 2.2 CSS

```css
/* Page overlay layer: between the PDF canvas and the text layer */
.hl-layer { position: absolute; inset: 0; pointer-events: none; mix-blend-mode: multiply; }
.hl-rect  { position: absolute; border-radius: 2px; background: var(--hl-fill); pointer-events: auto; cursor: pointer; }
.hl-rect:hover { box-shadow: 0 0 0 1px var(--hl-ring); }

.hl-rect[data-color="amber"] { --hl-fill: rgba(240,180,60,.40);  --hl-strong: rgba(240,180,60,.70);  --hl-ring: rgba(200,140,30,.55); }
.hl-rect[data-color="ziegel"] { --hl-fill: rgba(226,104,84,.32);  --hl-strong: rgba(226,104,84,.58);  --hl-ring: rgba(190,70,50,.50); }
.hl-rect[data-color="sage"]  { --hl-fill: rgba(120,170,105,.36); --hl-strong: rgba(120,170,105,.62); --hl-ring: rgba(80,130,70,.50); }
.hl-rect[data-color="slate"] { --hl-fill: rgba(96,140,190,.34);  --hl-strong: rgba(96,140,190,.60);  --hl-ring: rgba(60,100,150,.50); }

/* Page modes (set on the scroll container). Filter the page CANVAS only. Never filter the
   highlight/text layers, or Night mode would invert the overlays too. */
.pdf-view[data-page-mode="paper"] .pdf-page > canvas { filter: var(--ziegel-page-filter); }
.pdf-view[data-page-mode="sepia"] .pdf-page { background: #f2e8d4; }
.pdf-view[data-page-mode="sepia"] .pdf-page > canvas { filter: sepia(0.28) contrast(0.96); mix-blend-mode: multiply; }
.pdf-view[data-page-mode="night"] .pdf-page { background: oklch(0.18 0.01 55); }
.pdf-view[data-page-mode="night"] .pdf-page > canvas { filter: invert(0.88) hue-rotate(180deg) contrast(0.95); }
.pdf-view[data-page-mode="night"] { --ziegel-pdf-selection: oklch(0.85 0.03 70 / 0.25); }
.pdf-view[data-page-mode="night"] .hl-layer { mix-blend-mode: normal; }
.pdf-view[data-page-mode="night"] .hl-rect[data-color="amber"] { --hl-fill: rgba(235,179,83,.24);  --hl-strong: rgba(235,179,83,.48); }
.pdf-view[data-page-mode="night"] .hl-rect[data-color="ziegel"] { --hl-fill: rgba(232,122,101,.24); --hl-strong: rgba(232,122,101,.48); }
.pdf-view[data-page-mode="night"] .hl-rect[data-color="sage"]  { --hl-fill: rgba(144,184,136,.24); --hl-strong: rgba(144,184,136,.46); }
.pdf-view[data-page-mode="night"] .hl-rect[data-color="slate"] { --hl-fill: rgba(128,170,206,.24); --hl-strong: rgba(128,170,206,.48); }
.textLayer ::selection { background: var(--ziegel-pdf-selection); }

/* Swatch dot (toolbar, popover, side panel) */
.hl-dot { width: 14px; height: 14px; border-radius: 999px; background: var(--dot);
          box-shadow: inset 0 0 0 1px oklch(0 0 0 / 0.12); }
.dark .hl-dot { box-shadow: inset 0 0 0 1px oklch(1 0 0 / 0.14); }
.hl-dot[data-active] { outline: 1.5px solid var(--dot); outline-offset: 1.5px; }

/* Jump-from-note pulse: two 700ms beats, then settle */
@keyframes hl-pulse {
  0%   { background: var(--hl-strong); box-shadow: 0 0 0 0 var(--hl-ring); }
  40%  { box-shadow: 0 0 0 4px transparent; }
  100% { background: var(--hl-fill);   box-shadow: 0 0 0 0 transparent; }
}
.hl-rect[data-pulse] { animation: hl-pulse 700ms cubic-bezier(0.2, 0, 0, 1) 2; }
@media (prefers-reduced-motion: reduce) {
  .hl-rect[data-pulse] { animation: none; background: var(--hl-strong); transition: background 400ms 1200ms; }
}
```

Jump behavior: scroll so the highlight's top sits at 30% of the viewport height. Scroll smoothly if the target is within 1.5 viewports, otherwise jump instantly. Then set `data-pulse` and remove it on `animationend`.

---

## 3. Typography & density

### 3.1 Fonts (bundle locally via `@fontsource-variable/*`)

```css
@theme {
  --font-sans:  "Inter Variable", "Inter", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --font-serif: "Source Serif 4 Variable", "Source Serif 4", "Iowan Old Style", Charter, Georgia, serif;
  --font-mono:  "JetBrains Mono Variable", "JetBrains Mono", ui-monospace, "SF Mono", "Cascadia Code", Menlo, monospace;
}
```

- **UI:** Inter. **Notes:** Source Serif 4 by default, with a setting for Serif | Sans. **Typst/code:** JetBrains Mono with ligatures off (`font-variant-ligatures: none`).
- Use `tabular-nums` for page numbers, zoom %, counts, line/col, and years in lists.

### 3.2 Type scale (denser Tailwind text utilities)

```css
@theme {
  --text-2xs: 0.6875rem;  --text-2xs--line-height: 1rem;      /* 11/16 status bars, kbd, page refs */
  --text-xs:  0.75rem;    --text-xs--line-height: 1rem;       /* 12/16 tabs, toolbar labels, meta, tooltips */
  --text-sm:  0.8125rem;  --text-sm--line-height: 1.125rem;   /* 13/18 DEFAULT UI: rows, menus, inputs, buttons */
  --text-base: 0.875rem;  --text-base--line-height: 1.25rem;  /* 14/20 dialog titles, popup item title */
  --text-note: 0.9375rem; --text-note--line-height: 1.65;     /* 15 note body */
  --text-lg:  1.125rem;   --text-lg--line-height: 1.5rem;     /* 18 note H2 */
  --text-xl:  1.375rem;   --text-xl--line-height: 1.75rem;    /* 22 note H1 */
  --ease-snappy: cubic-bezier(0.2, 0, 0, 1);
}
```

Weights: 400 body, 500 for active/emphasized rows and buttons, 600 for section headers and titles. No 700 in the UI. No uppercase labels. Everything is sentence case.

### 3.3 Metrics (4px grid; 2px half-steps allowed only for rows and tabs; Tailwind classes in parentheses)

| Element | Size |
|---|---|
| Titlebar | 36px (`h-9`) |
| Tab bar / tab | 34px (`h-8.5`) |
| Pane toolbar (PDF, preview) | 32px (`h-8`) |
| Diagnostics bar | 24px (`h-6`) |
| Sidebar tabs / toolbar | 34px (`h-8.5`) / 32px (`h-8`) |
| Sidebar row | 26px (`h-6.5`), indent 16px/level, base padding-left 8px |
| Menu / command item | 28px (`h-7`); command palette 32px (`h-8`) |
| Button: default / sm / lg | 28 / 24 / 32px (`h-7` / `h-6` / `h-8`) |
| Icon button | 24px (`size-6`), 20px compact (`size-5`) |
| Input / select | 28px (`h-7`); inline filter 24px (`h-6`) |
| Icons | Lucide (`@lucide/svelte`), `stroke-width={1.75}`, 14px default, 16px titlebar, 12px inside 20px buttons |
| Sidebar width | 248px default, 200–400 resizable, collapsible (`Ctrl/Cmd+Shift+B`) |
| Min pane width | 320px |

### 3.4 Borders, radius, elevation

- **Borders:** always 1px `border-border` (`border-sidebar-border` in chrome). Adjacent regions share one border. Never use border and shadow on the same docked element.
- **Radius:** rows, tabs, chips → `rounded-sm` (4px). Buttons, inputs, popovers, menus → `rounded-md` (6px). Dialogs, popup sections → `rounded-lg` (8px). Paper pages → 0.
- **Elevation:**

| Level | Elements | Style |
|---|---|---|
| 0 | Panes, sidebar, toolbars | flat, hairline borders |
| 1 | PDF/Typst pages | `shadow-paper`, on `bg-ziegel-canvas` |
| 2 | Popovers, menus, autocomplete, selection toolbar, hover cards, tooltips | `bg-popover border shadow-popover rounded-md` |
| 3 | Dialogs, command palette | `bg-popover border shadow-dialog rounded-lg`; overlay `bg-black/25 dark:bg-black/50`, no blur |

- **Focus:** Use `focus-visible:ring-2 focus-visible:ring-ring/40` on controls. Rows and tabs use `focus-visible:ring-1 ring-inset ring-sidebar-ring/60`. Inset field rings and leave clearance for outer rings at scroll edges.
- **Motion:** 100ms for color/hover, 150ms for popover in (fade + `scale-[.98]`), 200ms for collapse/expand. Easing `--ease-snappy`. No bounce. Respect `prefers-reduced-motion`.

### 3.5 UI primitives

Desktop primitives in `apps/desktop/src/renderer/src/components/ui` use Bits UI for headless interaction and Tailwind for styling. Shared Svelte components in `@ziegel/ui` use scoped CSS and the shared tokens.

| Component | Styling |
|---|---|
| Button | sizes per §3.3. `ghost` is the default in chrome/toolbars. `default` (primary) at most once per surface |
| Tooltip | `bg-foreground text-background text-xs px-2 py-1 rounded-sm`, 500ms delay. Shortcut shown as `opacity-60 ml-2` |
| Dropdown / context menu | item `h-7 px-2 gap-2 text-sm rounded-sm`, shortcut `ml-auto text-2xs text-muted-foreground`, `min-w-44`, separator `my-1` |
| Input | `h-7 px-2 text-sm`, focus `border-ring ring-2 ring-inset ring-ring/25` |
| Dialog | `max-w-md p-5 gap-4`. Title `text-base font-semibold`. Omit Description unless it carries required info |
| Checkbox / Switch | checked fill `bg-primary`. Checkbox 14px, `rounded-[3px]` |

---

## 4. Layout & components

### 4.1 Window frame

```
+--------------------------+-----------------------------------------------------------------+
| * Thesis 2026 v      [|] |     [ Search or run a command...  Ctrl Shift P ]       - [] x  |  36 titlebar (bg-sidebar, drag)
+--------------------------+--------------------------------+--------------------------------+
|                          |=============                   |==============                  |  <- 2px ziegel indicator (focused)
|  Sources   Notes   Typst | Smith 2021  x | Lee 2019   || ..| Smith 2021 notes  x         .. |  34 tab bars (one per pane)
|--------------------------+--------------------------------+--------------------------------+
|  Filter sources     ↕  + | [|]  12 / 34  - 110% +  oooo H / N|                                |  32 pane toolbar (PDF)
|  > Methods               |                                |  Smith 2021 notes              |
|  v Theory                |      +------------------+      |  | "quoted passage..."  p.12 > |
|    Situated co… Smith 21 |      |                  |      |  | my comment                  |
|    Embodied mi…   Lee 19 |      |     PDF page     |      |                                |
|                          |      |                  |      |                                |
+--------------------------+--------------------------------+--------------------------------+
  sidebar 248px               left pane (focused)              right pane (sibling)
```

- **No global status bar.** Status lives where it matters: the diagnostics bar in Typst panes, the find bar in the PDF view, and toasts for background work.
- Frameless window. macOS: `titleBarStyle: "hiddenInset"`, `trafficLightPosition: { x: 14, y: 12 }`, and 76px of left padding in the titlebar's sidebar segment. Windows/Linux: `titleBarOverlay: { height: 36, color, symbolColor }` (§1.4), updated on theme change via `win.setTitleBarOverlay`.

### 4.2 Titlebar

- `h-9 bg-sidebar border-b border-sidebar-border chrome`, `-webkit-app-region: drag`. Interactive children use `no-drag`.
- **Left segment** (same width as the sidebar, `border-r border-sidebar-border`):
  - **Workspace switcher:** ghost button `h-6.5 px-2 gap-1.5 rounded-md`, containing the brick mark (20px, `text-ziegel-mark`), the workspace name (`text-sm font-medium truncate`), and `chevron-down` 12px `text-muted-foreground`. The menu lists recent workspaces (`h-7` rows; the active one has a `check`), then a separator, then *New workspace…*, *Open workspace…*, *Settings* `Ctrl ,`.
  - **Sidebar toggle:** `panel-left` icon button, right-aligned in the segment. When the sidebar is collapsed, the segment shrinks to fit the switcher and toggle.
- **Center:** command trigger `h-6.5 w-full max-w-80 rounded-md border bg-background/60 px-2 text-xs text-muted-foreground`. Placeholder "Search or run a command", with a `kbd` hint on the right (`text-2xs`). It opens the command palette (level 3).
- **Right:** The OS window controls sit at the edge. For the current linked workspace, show a clickable 6px sync status dot beside them. During sync, replace the dot with a 14px progress ring. Use an indeterminate arc until progress is measurable and respect reduced motion. The tooltip includes the state, completed and total items when known, and the workspace role when available. Clicking the indicator opens Share / Sync workspace.

### 4.3 Tab bar & split panes

- Strip: `h-8.5 bg-sidebar border-b border-sidebar-border flex items-stretch`. Overflow scrolls horizontally, with no visible scrollbar and 16px fade masks at the edges.
- **Tab:** `relative flex items-center gap-1.5 px-2.5 max-w-50 min-w-0 text-xs border-r border-sidebar-border`.
  - Inactive: `text-muted-foreground hover:text-foreground hover:bg-sidebar-accent/50`.
  - Active: `bg-background text-foreground -mb-px` (merges into the pane), plus a **2px top indicator**: `before:absolute before:inset-x-0 before:top-0 before:h-0.5 before:bg-ziegel-indicator`. In an unfocused pane the indicator uses `before:bg-ziegel-indicator-idle`. This is the *only* focus cue for panes.
  - Contents: type icon 14px, then label (`truncate`), then close button `size-4 rounded-sm`. The close button is visible on the active tab and on hover, otherwise `opacity-0`.
  - Dirty state: a 6px `bg-foreground/50` dot replaces the close button and turns into `x` on hover.
  - Preview tabs (single-click open) have an *italic* label.
  - Type icons: PDF `book-open` · Note `notebook-text` · Typst `file-code-2` · Preview `eye` · Library `library`. Icons are monochrome; the label carries identity.
- **Tab bar actions** (right side, `px-1 gap-0.5`, icon buttons `size-6`, `text-muted-foreground`): `columns-2` *Split right* (`Ctrl \`) and `ellipsis` (close others, move to another pane, close pane).
- **Panes:** one or more side-by-side panes, each with its own tab strip. Allow approximately `floor(containerWidth / 320px)` panes, accounting for 1px splitters and always allowing a single pane. Disable additional splits when they would take a pane below 320px.
  - **Splitter:** 1px `bg-border` with a 7px invisible hit area and `cursor-col-resize`. On hover (150ms delay) or drag it shows a 2px `bg-primary/60` line. Double-click equalizes the two adjacent panes.
  - **Drag a tab to a pane half:** the drop zone shows `bg-[var(--ziegel-drop)] ring-1 ring-inset ring-primary/40 rounded-md m-1`, with a 120ms fade.
- **Linked pairs:** opening a note from a reader, a page-jump link, or a Typst preview targets the adjacent pane on the right, or the one on the left when the current pane is rightmost. With one pane, split if space permits. If the destination tab is already open elsewhere, reveal it there.
- **Empty pane:** the brick mark at 32px with `opacity-15 dark:opacity-10`, and below it 3 shortcut lines in `text-xs text-muted-foreground` (`Ctrl P` open, `Ctrl N` new note, `Ctrl Shift P` commands). No illustration and no heading.

### 4.4 Sidebar

- Use `bg-sidebar text-sidebar-foreground border-r border-sidebar-border chrome`. Keep the tabs and toolbar fixed above the scrolling list.
- **Tabs** share the width equally and align with the pane tab bar. Use 12px muted labels for Sources, Notes and Typst. The active label uses medium weight, foreground text and a 2px terracotta underline. Left and right arrows switch tabs when the tab strip has focus.
- Remember the selected tab per workspace, defaulting to Sources. Opening a document leaves the sidebar tab unchanged. Each tab keeps its own scroll position, filter, sort order and folder expansion when switching tabs.
- **Toolbar** contains a 24px inline filter, a sort menu and a plus menu for the current tab. Sort by name in either direction or by most recent update.
  - **Sources** offers source import, new collections, the library table and the citation graph when available.
  - **Notes** offers new notes and note collections.
  - **Typst** offers new files, templates, folders and imports.
- **Filtering** uses `/` to focus the current filter from within the sidebar. `Esc` clears the query and returns focus to the selected tab. Sources match title, author, year and citekey in a flat list with collection paths. Notes match standalone note titles. Typst matches file, asset and folder names, showing ancestors of matches and the contents of matching folders.
- **Rows** (`h-6.5 flex items-center gap-1.5 rounded-sm mx-1 pr-2 text-sm`, `padding-left: calc(8px + level * 16px)`):
  - **Collection:** Show a 12px disclosure chevron for nonempty folders, followed by a muted 14px folder icon and the name. Align file icons with folder icons at the same depth. Omit the chevron space in flat lists. No counts. Source collections (`Sources`) and note collections (`Notes`) are strictly disjoint.
  - **Attachments:** Keep one sidebar row per source. Open its primary file by default. When several files are attached, offer *Open attachment* in the context menu and a compact file switcher in the reader toolbar. The inspector lists all files with a star on the primary and a menu on each row. Highlight links retain their original file.
  - **Source:** type icon 14px muted (`book-open` has attachment · `globe` web/snapshot · `book` book · `file` metadata only), then title `truncate flex-1`, then trailing `text-2xs text-muted-foreground tabular-nums shrink-0` "Smith 2021". Hide the author and year when the sidebar is narrower than 280px. Unfiled sources are listed at root level after collections.
  - **Note** — All Markdown files appear in Notes, organized by note collections. Show `notebook-text` followed by the title. A note can belong to a collection regardless of how it was created.
  - **Typst file:** `file-code-2` (`.typ`) or `image`. Sort all files equally. Show the path in the tooltip and use `font-medium` for the selected file. No badge.
  - States:
    - hover: `bg-sidebar-accent/60`
    - selected: `bg-sidebar-accent text-sidebar-accent-foreground`
    - open in focused tab: selected + `font-medium`
    - drag-over collection: `bg-[var(--ziegel-drop)] ring-1 ring-inset ring-primary/40`
    - transient work (fetching metadata, importing): a 12px spinner replaces the trailing text
- **Empty tab:** one line `px-3 py-1 text-xs text-muted-foreground`, e.g. "No notes yet ·" followed by an inline `text-ziegel-link` action "New note".
- No footer, no counts, no badges, no item-type labels.

#### Library table

Keep row actions visible when columns scroll. Fit the default title, author and year columns to the pane before scrolling. Preserve manual column widths. Below 560px, choose the collection in Library filters. Below 480px, show only the filter icon.

### 4.5 PDF reader

- **Toolbar:** `h-8 px-1.5 flex items-center gap-2 bg-background border-b`. All buttons are ghost `size-6`. Use a hairline divider between annotation tools and reader actions.
  - Left: `panel-left` (side panel toggle).
  - Immediately before the page input, `arrow-left` (*Jump back*, `⌘ [` / `Alt ←`) returns to the reading position before the last jump in this PDF. Repeated clicks retrace earlier jumps, consecutive Find steps coalesce, and ordinary scrolling leaves the history unchanged. Disable the button when history is empty.
  - Center: page input `w-10 h-6 text-center text-xs tabular-nums rounded-sm border-input`, followed by `/ 34` (`text-xs text-muted-foreground`). Then zoom: `minus` · `110%` button (`text-xs tabular-nums w-12`; its menu offers Fit width, Fit page, 50–400%) · `plus`.
  - Right:
    - 4 swatch buttons `size-5`, each with a `.hl-dot` 12px. The active one shows its outline.
    - `whole-word` toggle (*Select whole words*), on by default. When off, drags select by character.
    - `highlighter` toggle (*Highlight on select*). When pressed it shows `bg-accent text-foreground`.
    - `search` (find bar).
    - `book-plus` (*Create note from source…*) opens a form with a suggested name and options for a citation and current highlights. The source menu and inspector offer the same action. It creates an ordinary Markdown file once and opens it alongside the reader. Include passages in reading order, skipping ink without a comment. New highlights stay in the reader until the writer chooses to use them.
    - `ellipsis`: Page mode (Paper / Sepia / Night), Rotate, Open externally, Edit metadata.
- **Find bar** (under the toolbar, `h-8 px-2 border-b gap-1`): input `h-6 w-56`, `3 / 12` (`text-2xs text-muted-foreground tabular-nums`), `chevron-up`, `chevron-down`, `x`.
- **Side panel** (inside the tab, left side): `w-56 bg-sidebar border-r`. At the top is an icon segmented control `h-7`: annotations, outline, 120px thumbnails and references when available.
  - **Annotations** opens first. Filter by passage, comment, section, location, and color. Show matching and total counts while a filter is active.
  - List annotations in reading order. Give each row a 3px color bar and place the location above the passage and muted comment. Clamp each text block to four lines. Click to jump to the passage, drag to embed it, or use **Add to note…** on hover or keyboard focus.
- **Canvas:** `bg-ziegel-canvas`, pages centered, 12px gap, 16px scroll padding. Each page is `bg-ziegel-paper shadow-paper` with the page-mode filter from §2.2. Default page mode is Paper in both themes (dark dims via `--ziegel-page-filter`).
- **Selection popover** (level 2, appears 80ms after mouseup, anchored to the end of the selection; placed on top with an 8px offset, flips to bottom):
  - Layout: `h-8 p-1 flex items-center gap-0.5 rounded-lg`.
  - Contents: `[● ● ● ●] │ [message-square-plus] [copy] [quote]`. That is: 4 swatch buttons `size-6` (dot 14px), a separator `w-px h-4 bg-border mx-0.5`, then *Comment*, *Copy*, and *Copy citation*.
  - Keys: `1`–`4` highlight, `C` comment, `Esc` dismiss. If *Highlight on select* is on, the highlight is created immediately in the current color and the popover opens in the "existing highlight" state.
  - **Comment composer** grows to `w-72`. A borderless textarea offers flat note links with `[[` and source citations with `@`. Enter accepts an open suggestion before saving. Shift+Enter adds a line, Esc cancels and leaving the field saves.
  - **Existing highlight** outlines the selected color. Show **Comment** first after the swatches only when the comment is empty. Click existing comment text to edit it in place. Note and source links remain clickable. **Copy citation** copies plain APA in-text citations such as `Smith (2021, pp. 12–14)` using the PDF page labels when available. **Used in N notes** lists each live embed, grouping repeated uses by note and jumping to the selected occurrence in the sibling pane.
  - **Add to note…** searches all notes by title, collection, or path. Pick a note to append a live embed or create a new note. Figure capture uses the same picker to insert the image, caption, and page link.
  - Drag an annotation row or the popover's **Copy highlight** button to a note to embed it. Copying an existing highlight puts a live reference and a portable Markdown block on the clipboard. Copying an ordinary reader selection still copies text.
- **Jump-to pulse:** see §2.2.

### 4.6 Markdown note editor

Notes use CodeMirror 6 in two modes. **Edit** is Live Preview with editable Markdown and inline decorations. **Source** shows raw Markdown. Use `Mod-Shift-E` (`Cmd-Shift-E` on macOS, `Ctrl-Shift-E` elsewhere) to toggle between them.

- **Column:** `max-w-[72ch] mx-auto px-10 pt-8 pb-[40vh]`, `font-serif text-note`. Paragraph spacing `0.75em`.
- **Headings:** `font-sans font-semibold tracking-[-0.01em]`.
  - H1 `text-xl mt-8 mb-3` (the first H1 is the note title; there is no separate title field).
  - H2 `text-lg mt-6 mb-2`.
  - H3 `text-[15px] mt-5 mb-1.5`.
  - `#` markers show only on the active line, in `text-muted-foreground/60`.
- Writers control note contents. Highlight edits update the rendered card. Source deletion leaves the note and its references intact. Renaming, filing, or deleting a note leaves source data intact.
- **Synced highlight card:** Store each highlight as a single `![[hl:<id>]]` line. Edit mode renders the line as one atomic card with the quote, page link, and annotation. Source mode exposes the embed line.

  ```
  ┃ "Quoted passage from the PDF, which may wrap                 p. 12 ↗
  ┃  across several lines."
  ┃ Comment from the PDF annotation (editable, syncs back).
  ```

  - Set embedded highlights slightly smaller than body prose in the same typeface, with a 2px highlight-colored rule. The inline page link includes author and year, falling back to the title for an unnamed author. Show comments below in muted sans text. Click to write or edit a comment directly. Reveal options and the empty comment placeholder on hover or keyboard focus. Changes to color or comment sync to the reader and every embed. Prose outside the block belongs to that note.
  - Copying live blocks preserves references when pasted into another note with those highlights available. Other applications receive ordinary Markdown. A pasted or dropped embed occupies its own line.
  - A note's **Backlinks** includes annotations linking to it, once per highlight. Show a short passage, source and location, and the comment. Click the passage to jump to the reader or use **Embed** to insert it in the note.
  - The options menu contains color swatches, **Copy highlight**, **Unlink highlight** (convert to ordinary Markdown), **Remove embed**, and **Delete highlight everywhere**.
  - An unresolved embed displays "Highlight unavailable" and retains the option to remove the embed.

- **Page-jump link** (inline or in a block):

  ```css
  .page-link {
    font: 500 0.8125em/1 var(--font-sans); font-variant-numeric: tabular-nums;
    color: var(--ziegel-link); padding: 1px 3px; border-radius: 4px; cursor: pointer;
    text-decoration: underline dotted; text-underline-offset: 3px;
    text-decoration-color: color-mix(in oklab, var(--ziegel-link) 45%, transparent);
  }
  .page-link:hover { background: var(--accent); text-decoration-style: solid; }
  .page-link::after { content: " ↗"; opacity: 0; transition: opacity 100ms; }
  .page-link:hover::after { opacity: .7; }
  ```

  - Rendered as an atomic widget: "p. 12", or "Smith 2021, p. 12" when it's outside its source's note.
  - Click → reveal the PDF in the sibling pane, scroll, and pulse. `Ctrl/Cmd+click` opens it in a new tab in the same pane (or reveals it in place if already open in another pane). In Source mode (and on editable `@citekey` text in Edit mode), where plain click places the caret, `Ctrl/Cmd+click` follows the link into the sibling pane.
- **Citations in notes (`[@citekey]`, `[@citekey, p. 12]`, `@citekey`, `@citekey [p. 12]`):** Edit mode renders resolved citations as clickable APA-style links (`(Smith, 2021)`, `(Smith, 2021, p. 12)`, `Smith (2021)`, `Smith (2021, p. 12)`) in `text-ziegel-link` inheriting the prose font with a subtle hover underline. Click opens the reader (and jumps to the page when a locator is present) in the sibling pane; `Ctrl/Cmd+click` opens in the current pane. Moving the caret into a citation reveals its raw syntax. After 350ms of hover it shows a hover card `w-80 p-3`: title `text-sm font-medium`, authors · year `text-xs text-muted-foreground`, and an open button ("Open reader" or "Open p. 12"). Typing `@` opens citation autocomplete. **Insert highlight** (`Ctrl Shift H`, `⌘ Shift H` on macOS) searches highlights directly.
- **Typing:** Inline formatting requires paired delimiters. At word boundaries, pair stars, underscores, backticks, double tildes and double equals signs. Typing a closing marker steps over the generated character. Backspace removes an empty pair. Preserve literal input in code, math, URLs and pasted text.
- **Arrows:** Render ASCII arrows only between whitespace or line boundaries. In Edit mode, typing `>` at the start of a bullet's content converts it to `-> `. Type `-` there to restore a dash bullet. Preserve indentation and the item's text.
- **Other Markdown:**
  - Links: `text-ziegel-link underline underline-offset-3 decoration-ziegel-link/40`.
  - Math uses LaTeX syntax with `$...$` for inline equations and `$$` on its own lines for display equations. Edit mode renders equations with KaTeX. Moving the caret into an equation reveals its source.
  - Inline code: `font-mono text-[0.85em] bg-muted px-1 rounded-sm`.
  - Code blocks: `bg-muted rounded-md p-3 font-mono text-[13px]`, using `--syn-*`.
  - Plain blockquote: `border-l-2 border-border pl-3 text-muted-foreground`.
  - List markers: `text-muted-foreground`.
  - `hr`: `border-t border-border my-6`.
  - Task checkbox: 14px, `rounded-[3px] border-input`; checked `bg-primary`.
- **No formatting toolbar.** `/` opens a slash menu that uses the autocomplete component from §4.7 (`h-7` single-line rows with icon and label).

### 4.7 Typst editor & live preview

- **Layout:** the editor and the preview are separate tabs. *Open preview* (`Ctrl Shift V`) opens the document preview in the sibling pane.
- **Editor:** CodeMirror 6, `font-mono text-[13px] leading-[1.6]`.
  - Gutter: line numbers `text-2xs text-muted-foreground/70 tabular-nums`, min 32px wide, 12px right padding. The active line number is `text-foreground`.
  - Active line: `--ziegel-active-line`. Caret: 2px `--primary`. Selection: `--ziegel-selection`.
  - Indent guides: 1px `border-border/60`. Matching bracket: `bg-accent outline outline-1 outline-border`.
  - Lint: wavy underline (`--destructive` / `--ziegel-warning`).
- The word count tooltip identifies the manuscript by its path when the document spans multiple files.
- **Syntax mapping:**

  | Token | Var | Style |
  |---|---|---|
  | `#let #set #show #import` | `--syn-keyword` | |
  | function calls | `--syn-function` | |
  | `"strings"` | `--syn-string` | |
  | numbers, lengths | `--syn-number` | |
  | `$math$` | `--syn-math` | |
  | `@key`, `<label>` | `--syn-ref` | unresolved key: wavy destructive underline + quick fix "Add source…" |
  | `= Heading` | foreground | `font-semibold` |
  | `*strong*` / `_emph_` | foreground | bold / italic |
  | `// comments` | `--syn-comment` | italic |
  | punctuation | `--syn-punct` | |

- `Ctrl/Cmd+click` on a citation key or its page supplement opens the attached PDF at the first cited page. Resolve printed page labels before using physical page numbers.
- **Diagnostics bar** (bottom of the editor pane): `h-6 px-2 border-t flex items-center gap-3 text-2xs text-muted-foreground tabular-nums chrome`.
  - Left side, one of three states:
    - OK: `check` 12px `text-ziegel-success` and "Compiled · 84 ms".
    - Compiling: 12px spinner and "Compiling…".
    - Errors: `circle-x` 12px `text-destructive` with "2", and `triangle-alert` 12px `text-ziegel-warning` with "1".
  - Right side: "Ln 12, Col 4".
  - Clicking the counts toggles the **diagnostics panel**, which slides up (`h-[min(40%,240px)] border-t`, 200ms) and has no header.
    - Rows: `h-6 px-2 gap-2 text-xs hover:bg-accent/60`, each with icon 12px, message `truncate`, and `main.typ:12:4` (`font-mono text-2xs text-muted-foreground`).
    - Click jumps to the location. `F8` / `Shift F8` cycles through diagnostics. `Esc` closes the panel.
- **Preview toolbar:** `h-8` like the PDF toolbar.
  - Left: `3 / 12` page indicator.
  - Center: zoom `minus · 100% · plus` and `scan` (fit width).
  - Right: `link-2` *Sync scroll* toggle, `download` *Export PDF*, `ellipsis`.
- **Preview canvas:** `bg-ziegel-canvas p-6`, pages centered with a 16px gap. Pages are `shadow-paper`, rendered as SVG at true colors, with `filter: var(--ziegel-page-filter)` (setting: "Dim pages in dark mode").
  - Zoom: `Ctrl+wheel` / pinch around the cursor. Steps: 50 · 67 · 80 · 90 · 100 · 110 · 125 · 150 · 175 · 200 · 250 · 300 · 400%.
  - **Compile feedback:** a 2px indeterminate bar `bg-primary/60` at the top of the canvas, shown only for compiles over 300ms. On error the preview keeps the last good render and shows a pill top-center: `h-6 px-2.5 rounded-full bg-popover border shadow-popover text-xs gap-1.5` with `circle-x text-destructive` and "Showing last successful build". Clicking the pill opens the diagnostics panel.
  - **Source ↔ preview:** clicking preview text moves the caret to the source. Moving the caret flashes the matching preview region with `outline: 1.5px solid color-mix(in oklab, var(--primary) 50%, transparent); border-radius: 2px`, fading out over 900ms.
- **`@cite` autocomplete** (opens on `@` after whitespace/punctuation/`[`, or inside `cite(<`):
  - Popover: `w-90 max-h-[296px] p-1 rounded-md bg-popover border shadow-popover`. It shows 7 rows before scrolling.
  - Row: `h-10 px-2 rounded-sm flex flex-col justify-center`.
    - Line 1: title, `text-sm truncate`.
    - Line 2: `text-2xs text-muted-foreground truncate`, showing `@smith2021` in `font-mono` · "Smith, Lee · 2021". Matched characters are `text-foreground font-medium`.
  - Selected row: `bg-accent`.
  - Fuzzy matching on key, authors, title, and year.
  - Footer: clickable action buttons with keycap hints — **Cite** (`Enter`), **In-text** (`Shift+Enter`), and **Highlights** in Markdown or **From note** in Typst (`Tab`). In Typst, **Cite** inserts `@smith2021` and **In-text** inserts `#cite(<smith2021>, form: "prose")`; in Markdown notes, **Cite** inserts `[@smith2021]` (`(Smith, 2021)`) and **In-text** inserts `@smith2021` (`Smith (2021)`).
- **Insert highlight** in Markdown and **Cite from note** in Typst open from the toolbar, `Ctrl Shift H` (`⌘ Shift H` on macOS), or `Tab` on a citation autocomplete row.
  - Use a popover up to 420 px wide. The single-line header shows the menu title or current source or note. Only Typst shows the Highlights / Notes control. Show a back button when viewing a single source or an open note. Dismiss with `Esc` or a click outside.
  - Focus the filter on open. Use the placeholder "Filter highlights…", "Filter notes…", or "Filter excerpts…" for the current view. Rank fuzzy matches before limiting the list to 100 results. Terms can match across the passage, comment, section, and source metadata. Use the same matching for notes and excerpts.
  - Rows: `px-2.5 py-1.5 flex gap-2 hover:bg-accent/60`.
    - Highlights get a 3px dot-color bar; notes get `notebook-text` 12px.
    - Clamp highlight text to three lines. Put the page number at the top right and any annotation, source, or section below the excerpt.
  - Click a highlight or use the arrow keys to select it. Show the selected citation preview in the footer under the insertion actions once the page label is known. Use the PDF's embedded page label when available and the physical page number otherwise.
    - In Markdown outside citation groups, **Embed** inserts a synced block. `Enter` embeds on a blank line and cites in prose. `Ctrl/Cmd+Enter` invokes the other action. Double-click follows the Enter default. Annotation-only highlights offer embedding.
    - **Cite page** (`Enter` in Typst and within prose) inserts `@smith2021[p. 12]` in Typst or `[@smith2021, p. 12]` in Markdown (`(Smith, 2021, p. 12)`). For a highlight without a page number, **Cite source** inserts `@smith2021` or `[@smith2021]`.
    - **In-text** (`Shift+Enter`) inserts `#cite(<smith2021>, form: "prose", supplement: [p. 12])` in Typst (or `#cite(<smith2021>, form: "prose")` without a page) and `@smith2021 [p. 12]` in Markdown (`Smith (2021, p. 12)`).
    - **Inline quote** (`Alt+Enter`, `⌥ Enter` on macOS) inserts `#quote[Quoted text] @smith2021[p. 12]` in Typst or `"Quoted text" [@smith2021, p. 12]` in Markdown.
  - In the Typst Notes tab, `Enter` opens the selected note or inserts the selected excerpt as Typst markup. `Esc` goes back or closes the popover.

### 4.8 Browser extension popup ("Ziegel Connector")

The popup bundles the shared palette from `@ziegel/ui`. It follows `prefers-color-scheme` by adding `.dark` on `<html>`.

```
+--------------------------------------+  340px
| * Ziegel                      o  [S]  |  h-10, border-b   (o = status dot, S = settings)
+--------------------------------------+
| Situated cognition and the           |  p-3
| culture of learning                  |  text-base semibold, clamp 3
| Smith, Lee - 2021 - Educ. Researcher |  text-xs muted, 1 line
|                                      |
| Workspace   [ Thesis 2026        v ] |  grid 72px | 1fr, gap-2, h-7 selects
| Collection  [ Theory             v ] |
| [x] Attach PDF  2.1 MB               |  checkbox row, size muted
+--------------------------------------+
| [          Save to Ziegel           ] |  p-3, h-8 primary, full width
+--------------------------------------+
```

- `body { width: 340px; max-height: 560px; }`, `bg-background text-sm`. No outer card, no rounded container. Sections are divided by `border-b`.
- **Header:** `h-10 px-3 flex items-center gap-2`. Brick mark 16px `text-ziegel-mark`, then "Ziegel" (`text-sm font-semibold`), then a spacer. Next is a connection dot `size-1.5 rounded-full`: `bg-ziegel-success` when connected, `bg-muted-foreground/50` when the app is offline. The dot has a tooltip and no label. Last is a `settings` icon button `size-6`.
- **Item:** `p-3 space-y-1`. Type icon 14px muted, inline-start. Title `text-base font-semibold line-clamp-3`. The pencil button toggles an inline title input. The edited title is used when saving. Meta `text-xs text-muted-foreground truncate`.
- **Options:** `px-3 pb-3 grid grid-cols-[72px_1fr] items-center gap-x-2 gap-y-2`.
  - Labels `text-xs text-muted-foreground`. Selects `h-7`; the collection select includes "None".
  - Attachment row: checkbox and "Attach PDF", with the size in `text-muted-foreground`. Regular webpages offer "Save snapshot". Select it by default only when no PDF is available.
- **Footer:** `p-3 border-t`. Primary button `h-8 w-full`, "Save to Ziegel". `Enter` submits.
- **States:**
  - Saving: button disabled, with a spinner and "Saving…".
  - Saved: button becomes `variant="secondary"` with `check text-ziegel-success` and "Saved · Open in Ziegel" (deep link `ziegel://`). Optional auto-close after 2.5s (setting).
  - Pairing required: show a pairing screen where the user pastes the token from Ziegel Settings. A successful connection returns to capture.
  - PDF unavailable: keep the saved source and offer "Save webpage snapshot instead" for a regular webpage. The fallback attaches the snapshot to the existing source.
  - No metadata: the title is the page title, the meta is the domain, and the button reads "Save webpage".
  - App offline: the item and options are replaced by `p-4 space-y-2`: `plug-zap` 16px muted, "Ziegel isn't running" (`text-sm font-medium`), "Open the desktop app to save sources." (`text-xs text-muted-foreground`), and an outline button `h-7` "Retry".
  - Error: one `text-xs text-destructive` line above the button.
- **Toolbar icon:** brick-mark PNGs at 16/32/48/128 in `#c55c46`. Use `chrome.action.setIcon` to switch between the solid mark (a savable item was detected) and a 45%-opacity mark (nothing detected). No badge text.

---

## 5. Brand mark

The Ziegel mark depicts a brick in perspective, with six holes in its top face and two visible sides. The canonical paths and viewBox are defined in `@ziegel/ui/brand-mark`. The shared `ZiegelMark.svelte` component and the icon and popup generators consume that definition.


- **Sizes:** 16px (popup header), 20px (desktop titlebar), 24px (about and onboarding), 32px (empty pane). Use the same 64-unit viewBox at every size.
- **Color:** always `currentColor`, using `text-ziegel-mark` for brand moments and `text-muted-foreground` for watermark use. Never use gradients, outlines, or multi-color fills.
- **App icon** (1024px): a rounded square with a 225.28px corner radius filled with `#a74430`. The 64-unit mark is scaled by 16 and filled with `#fbf9f5`.
- **Wordmark:** "Ziegel" in Inter 600, tracking −0.01em, set beside the mark with a gap of 0.4× the mark size. There is no custom logotype.
