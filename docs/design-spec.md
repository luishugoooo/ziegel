# Ziegel — Design Specification

Status: v1, implementation-ready. Applies to the desktop app (Electron + Svelte 5 + Tailwind v4 + shadcn-svelte) and the Chromium extension ("Ziegel Connector").

## 0. Principles

1. **Ink on paper.** Warm neutrals do the work. Ziegel red is a *signal*: active tab, focus, the one primary action, the brand mark. If a screen has more than ~3 red things, something is wrong.
2. **One line, one fact.** No subtitles under titles, no counts on folders, no status badges in lists. Secondary info goes in muted text on the same line, or in a tooltip or hover card.
3. **Chrome is quiet.** Hairline borders, no decorative cards, no gradients. Shadows only on things that float.
4. **Dense but legible.** 13px UI, 26px rows, a 4px grid. Content (notes, PDFs, Typst) gets the space, not the chrome.
5. **Paper is truth.** PDF and Typst pages stay paper-white in both themes. Dark mode only dims them a little.

Shared tokens live in a monorepo package (suggested: `packages/ui/src/styles/ziegel.css`), imported by both the desktop renderer and the extension.

---

## 1. Color palette & tokens

All values are OKLCH. Hex values (for Electron/manifest only) are in §1.4.

### 1.1 `ziegel.css` — copy as-is

```css
@import "tailwindcss";
@import "tw-animate-css";

@custom-variant dark (&:is(.dark *));

/* ───────────── LIGHT · warm parchment ───────────── */
:root {
  --radius: 0.5rem; /* → sm 4px · md 6px · lg 8px · xl 12px */

  --background: oklch(0.982 0.006 82);          /* editor / content surface  #fbf9f5 */
  --foreground: oklch(0.235 0.018 55);          /* warm ink                  #251c16 */
  --card: oklch(0.99 0.004 85);
  --card-foreground: oklch(0.235 0.018 55);
  --popover: oklch(0.994 0.003 85);
  --popover-foreground: oklch(0.235 0.018 55);
  --primary: oklch(0.515 0.135 33);             /* ziegel red                 #a74430 */
  --primary-foreground: oklch(0.985 0.008 80);
  --secondary: oklch(0.94 0.013 78);
  --secondary-foreground: oklch(0.30 0.02 55);
  --muted: oklch(0.948 0.011 78);
  --muted-foreground: oklch(0.505 0.02 60);     /* 5.6:1 on background */
  --accent: oklch(0.928 0.016 76);              /* hover / selected fill */
  --accent-foreground: oklch(0.235 0.018 55);
  --destructive: oklch(0.545 0.19 24);          /* crimson, distinct from ziegel rust */
  --border: oklch(0.892 0.014 76);
  --input: oklch(0.865 0.016 74);
  --ring: oklch(0.60 0.12 34);

  --chart-1: oklch(0.76 0.14 75);
  --chart-2: oklch(0.60 0.15 32);
  --chart-3: oklch(0.64 0.08 140);
  --chart-4: oklch(0.58 0.07 245);
  --chart-5: oklch(0.55 0.06 330);

  --sidebar: oklch(0.958 0.011 78);             /* chrome: sidebar, titlebar, tab strip  #f5f0e9 */
  --sidebar-foreground: oklch(0.30 0.018 55);
  --sidebar-primary: oklch(0.515 0.135 33);
  --sidebar-primary-foreground: oklch(0.985 0.008 80);
  --sidebar-accent: oklch(0.918 0.017 74);
  --sidebar-accent-foreground: oklch(0.22 0.02 50);
  --sidebar-border: oklch(0.885 0.014 76);
  --sidebar-ring: oklch(0.60 0.12 34);

  /* Ziegel-specific */
  --ziegel-mark: oklch(0.56 0.145 33);           /* brand mark */
  --ziegel-indicator: var(--primary);            /* active tab, focused pane */
  --ziegel-indicator-idle: oklch(0.80 0.02 70);  /* active tab, unfocused pane */
  --ziegel-canvas: oklch(0.925 0.012 75);        /* behind PDF / Typst pages */
  --ziegel-paper: oklch(0.997 0.002 90);
  --ziegel-page-filter: none;
  --ziegel-link: oklch(0.48 0.12 34);            /* page-jump links, @cite keys */
  --ziegel-selection: oklch(0.515 0.135 33 / 0.16);
  --ziegel-pdf-selection: oklch(0.45 0.04 60 / 0.24);
  --ziegel-active-line: oklch(0.955 0.011 78);
  --ziegel-drop: oklch(0.515 0.135 33 / 0.08);   /* split / drag drop zones */
  --ziegel-success: oklch(0.56 0.09 145);
  --ziegel-warning: oklch(0.66 0.14 70);
  --ziegel-info: oklch(0.55 0.07 245);
  --ziegel-scrollbar: oklch(0.235 0.018 55 / 0.18);

  --ziegel-shadow-popover: 0 1px 2px oklch(0.3 0.03 50 / 0.06), 0 4px 16px -2px oklch(0.3 0.03 50 / 0.12);
  --ziegel-shadow-dialog:  0 2px 4px oklch(0.3 0.03 50 / 0.06), 0 16px 40px -8px oklch(0.3 0.03 50 / 0.22);
  --ziegel-shadow-paper:   0 0 0 1px oklch(0.3 0.03 50 / 0.06), 0 1px 3px oklch(0.3 0.03 50 / 0.10);

  /* Highlight swatches (UI dots, note-block borders). See §2 for page overlays. */
  --hl-amber: oklch(0.76 0.14 75);
  --hl-ziegel: oklch(0.60 0.15 32);
  --hl-sage:  oklch(0.64 0.08 140);
  --hl-slate: oklch(0.58 0.07 245);
  --hl-tint-mix: 12%;

  /* Syntax (Typst + Markdown code) */
  --syn-keyword:  oklch(0.48 0.12 340);   /* #let #set #show #import */
  --syn-function: oklch(0.48 0.10 250);
  --syn-string:   oklch(0.50 0.10 140);
  --syn-number:   oklch(0.52 0.09 200);
  --syn-math:     oklch(0.52 0.11 70);    /* $ … $ */
  --syn-ref:      oklch(0.48 0.12 34);    /* @key, <label> */
  --syn-comment:  oklch(0.62 0.02 70);    /* italic */
  --syn-punct:    oklch(0.505 0.02 60);
}

/* ───────────── DARK · roasted walnut ───────────── */
.dark {
  --background: oklch(0.205 0.012 55);          /* #1c1612 */
  --foreground: oklch(0.91 0.016 78);           /* warm cream #e7e0d6 */
  --card: oklch(0.232 0.013 55);
  --card-foreground: oklch(0.91 0.016 78);
  --popover: oklch(0.248 0.014 55);
  --popover-foreground: oklch(0.91 0.016 78);
  --primary: oklch(0.68 0.12 34);               /* rosy ziegel #d87b66 */
  --primary-foreground: oklch(0.20 0.02 45);
  --secondary: oklch(0.27 0.013 55);
  --secondary-foreground: oklch(0.88 0.014 78);
  --muted: oklch(0.255 0.012 55);
  --muted-foreground: oklch(0.68 0.018 70);     /* 6.2:1 on background */
  --accent: oklch(0.29 0.015 55);
  --accent-foreground: oklch(0.94 0.012 78);
  --destructive: oklch(0.66 0.18 24);
  --border: oklch(0.30 0.013 58);
  --input: oklch(0.34 0.014 58);
  --ring: oklch(0.68 0.12 34);

  --chart-1: oklch(0.80 0.13 78);
  --chart-2: oklch(0.70 0.14 32);
  --chart-3: oklch(0.74 0.08 140);
  --chart-4: oklch(0.72 0.07 245);
  --chart-5: oklch(0.70 0.06 330);

  --sidebar: oklch(0.178 0.011 55);             /* #15100d */
  --sidebar-foreground: oklch(0.86 0.015 78);
  --sidebar-primary: oklch(0.68 0.12 34);
  --sidebar-primary-foreground: oklch(0.20 0.02 45);
  --sidebar-accent: oklch(0.265 0.015 55);
  --sidebar-accent-foreground: oklch(0.95 0.012 78);
  --sidebar-border: oklch(0.27 0.012 58);
  --sidebar-ring: oklch(0.68 0.12 34);

  --ziegel-mark: oklch(0.70 0.13 34);
  --ziegel-indicator-idle: oklch(0.40 0.015 60);
  --ziegel-canvas: oklch(0.155 0.01 55);
  --ziegel-paper: oklch(0.997 0.002 90);         /* pages stay paper */
  --ziegel-page-filter: brightness(0.93);        /* gentle dim; user can disable */
  --ziegel-link: oklch(0.76 0.11 36);
  --ziegel-selection: oklch(0.68 0.12 34 / 0.26);
  --ziegel-active-line: oklch(0.232 0.013 55);
  --ziegel-drop: oklch(0.68 0.12 34 / 0.10);
  --ziegel-success: oklch(0.74 0.09 145);
  --ziegel-warning: oklch(0.80 0.13 78);
  --ziegel-info: oklch(0.72 0.07 245);
  --ziegel-scrollbar: oklch(0.91 0.016 78 / 0.16);

  --ziegel-shadow-popover: 0 1px 2px oklch(0 0 0 / 0.30), 0 8px 24px -6px oklch(0 0 0 / 0.60);
  --ziegel-shadow-dialog:  0 2px 6px oklch(0 0 0 / 0.35), 0 24px 56px -12px oklch(0 0 0 / 0.70);
  --ziegel-shadow-paper:   0 0 0 1px oklch(0 0 0 / 0.40), 0 2px 8px oklch(0 0 0 / 0.45);

  --hl-amber: oklch(0.80 0.13 78);
  --hl-ziegel: oklch(0.70 0.14 32);
  --hl-sage:  oklch(0.74 0.08 140);
  --hl-slate: oklch(0.72 0.07 245);
  --hl-tint-mix: 16%;

  --syn-keyword:  oklch(0.76 0.10 340);
  --syn-function: oklch(0.78 0.08 250);
  --syn-string:   oklch(0.78 0.09 140);
  --syn-number:   oklch(0.78 0.08 200);
  --syn-math:     oklch(0.80 0.10 75);
  --syn-ref:      oklch(0.76 0.11 36);
  --syn-comment:  oklch(0.58 0.02 70);
  --syn-punct:    oklch(0.68 0.018 70);
}

@theme inline {
  --color-background: var(--background);
  --color-foreground: var(--foreground);
  --color-card: var(--card);
  --color-card-foreground: var(--card-foreground);
  --color-popover: var(--popover);
  --color-popover-foreground: var(--popover-foreground);
  --color-primary: var(--primary);
  --color-primary-foreground: var(--primary-foreground);
  --color-secondary: var(--secondary);
  --color-secondary-foreground: var(--secondary-foreground);
  --color-muted: var(--muted);
  --color-muted-foreground: var(--muted-foreground);
  --color-accent: var(--accent);
  --color-accent-foreground: var(--accent-foreground);
  --color-destructive: var(--destructive);
  --color-border: var(--border);
  --color-input: var(--input);
  --color-ring: var(--ring);
  --color-chart-1: var(--chart-1);
  --color-chart-2: var(--chart-2);
  --color-chart-3: var(--chart-3);
  --color-chart-4: var(--chart-4);
  --color-chart-5: var(--chart-5);
  --color-sidebar: var(--sidebar);
  --color-sidebar-foreground: var(--sidebar-foreground);
  --color-sidebar-primary: var(--sidebar-primary);
  --color-sidebar-primary-foreground: var(--sidebar-primary-foreground);
  --color-sidebar-accent: var(--sidebar-accent);
  --color-sidebar-accent-foreground: var(--sidebar-accent-foreground);
  --color-sidebar-border: var(--sidebar-border);
  --color-sidebar-ring: var(--sidebar-ring);

  --color-ziegel-mark: var(--ziegel-mark);
  --color-ziegel-indicator: var(--ziegel-indicator);
  --color-ziegel-indicator-idle: var(--ziegel-indicator-idle);
  --color-ziegel-canvas: var(--ziegel-canvas);
  --color-ziegel-paper: var(--ziegel-paper);
  --color-ziegel-link: var(--ziegel-link);
  --color-ziegel-success: var(--ziegel-success);
  --color-ziegel-warning: var(--ziegel-warning);
  --color-ziegel-info: var(--ziegel-info);
  --color-hl-amber: var(--hl-amber);
  --color-hl-ziegel: var(--hl-ziegel);
  --color-hl-sage: var(--hl-sage);
  --color-hl-slate: var(--hl-slate);

  --radius-sm: calc(var(--radius) - 4px);
  --radius-md: calc(var(--radius) - 2px);
  --radius-lg: var(--radius);
  --radius-xl: calc(var(--radius) + 4px);

  --shadow-popover: var(--ziegel-shadow-popover);
  --shadow-dialog: var(--ziegel-shadow-dialog);
  --shadow-paper: var(--ziegel-shadow-paper);
}
```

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
| Amber | `oklch(0.76 0.14 75)` | `oklch(0.80 0.13 78)` | `rgba(240, 180, 60, 0.40)` | `rgba(240, 180, 60, 0.70)` | `rgba(235, 179, 83, 0.30)` |
| Ziegel | `oklch(0.60 0.15 32)` | `oklch(0.70 0.14 32)` | `rgba(226, 104, 84, 0.32)` | `rgba(226, 104, 84, 0.58)` | `rgba(232, 122, 101, 0.30)` |
| Sage | `oklch(0.64 0.08 140)` | `oklch(0.74 0.08 140)` | `rgba(120, 170, 105, 0.36)` | `rgba(120, 170, 105, 0.62)` | `rgba(144, 184, 136, 0.28)` |
| Slate | `oklch(0.58 0.07 245)` | `oklch(0.72 0.07 245)` | `rgba(96, 140, 190, 0.34)` | `rgba(96, 140, 190, 0.60)` | `rgba(128, 170, 206, 0.30)` |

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
.pdf-view[data-page-mode="sepia"] .pdf-page > canvas { filter: sepia(0.22) brightness(0.97); }
.pdf-view[data-page-mode="night"] .pdf-page > canvas { filter: invert(0.88) hue-rotate(180deg) contrast(0.95); }
.pdf-view[data-page-mode="night"] { --ziegel-pdf-selection: oklch(0.85 0.03 70 / 0.25); }
.pdf-view[data-page-mode="night"] .hl-layer { mix-blend-mode: normal; }
.pdf-view[data-page-mode="night"] .hl-rect[data-color="amber"] { --hl-fill: rgba(235,179,83,.30);  --hl-strong: rgba(235,179,83,.55); }
.pdf-view[data-page-mode="night"] .hl-rect[data-color="ziegel"] { --hl-fill: rgba(232,122,101,.30); --hl-strong: rgba(232,122,101,.55); }
.pdf-view[data-page-mode="night"] .hl-rect[data-color="sage"]  { --hl-fill: rgba(144,184,136,.28); --hl-strong: rgba(144,184,136,.52); }
.pdf-view[data-page-mode="night"] .hl-rect[data-color="slate"] { --hl-fill: rgba(128,170,206,.30); --hl-strong: rgba(128,170,206,.55); }
.textLayer ::selection { background: var(--ziegel-pdf-selection); }

/* Swatch dot (toolbar, popover, side panel) */
.hl-dot { width: 14px; height: 14px; border-radius: 999px; background: var(--dot);
          box-shadow: inset 0 0 0 1px oklch(0 0 0 / 0.12); }
.dark .hl-dot { box-shadow: inset 0 0 0 1px oklch(1 0 0 / 0.14); }
.hl-dot[data-active] { outline: 2px solid var(--dot); outline-offset: 2px; }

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

### 3.2 Type scale (overrides Tailwind defaults on purpose, so shadcn components get denser automatically)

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
| Sidebar section header | 28px (`h-7`) |
| Sidebar row | 26px (`h-6.5`), indent 12px/level, base padding-left 8px |
| Menu / command item | 28px (`h-7`); command palette 32px (`h-8`) |
| Button: default / sm / lg | 28 / 24 / 32px (`h-7` / `h-6` / `h-8`) |
| Icon button | 24px (`size-6`), 20px compact (`size-5`) |
| Input / select | 28px (`h-7`); inline filter 24px (`h-6`) |
| Icons | Lucide (`@lucide/svelte`), `stroke-width={1.75}`, 14px default, 16px titlebar, 12px inside 20px buttons |
| Sidebar width | 248px default, 200–400 resizable, collapsible (`Ctrl/Cmd+B`) |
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

- **Focus:** shadcn's 3px ring is too heavy. Use `focus-visible:ring-2 focus-visible:ring-ring/40` on controls. Rows and tabs use `focus-visible:ring-1 ring-inset ring-sidebar-ring/60`. Inset field rings and leave clearance for outer rings at scroll edges.
- **Motion:** 100ms for color/hover, 150ms for popover in (fade + `scale-[.98]`), 200ms for collapse/expand. Easing `--ease-snappy`. No bounce. Respect `prefers-reduced-motion`.

### 3.5 shadcn-svelte overrides (apply once in `components/ui`)

| Component | Override |
|---|---|
| Button | sizes per §3.3. `ghost` is the default in chrome/toolbars. `default` (primary) at most once per surface |
| Tooltip | `bg-foreground text-background text-xs px-2 py-1 rounded-sm`, 500ms delay. Shortcut shown as `opacity-60 ml-2` (shadcn's `bg-primary` tooltip is too loud) |
| Dropdown / context menu | item `h-7 px-2 gap-2 text-sm rounded-sm`, shortcut `ml-auto text-2xs text-muted-foreground`, `min-w-44`, separator `my-1` |
| Input | `h-7 px-2 text-sm`, focus `border-ring ring-2 ring-inset ring-ring/25` |
| Dialog | `max-w-md p-5 gap-4`. Title `text-base font-semibold`. Omit Description unless it carries required info |
| Checkbox / Switch | checked fill `bg-primary`. Checkbox 14px, `rounded-[3px]` |

---

## 4. Layout & components

### 4.1 Window frame

```
+--------------------------+-----------------------------------------------------------------+
| * Thesis 2026 v      [|] |        [ Search or run a command...    Ctrl K ]         - [] x  |  36 titlebar (bg-sidebar, drag)
+--------------------------+--------------------------------+--------------------------------+
| v Sources          / +   |=============                   |==============                  |  <- 2px ziegel indicator (focused)
|   > Methods              | Smith 2021  x | Lee 2019   || ..| Smith 2021 notes  x         .. |  34 tab bars (one per pane)
|   v Theory               +--------------------------------+--------------------------------+
|     Situated co… Smith 21| [|]  12 / 34  - 110% +  oooo H / N|                                |  32 pane toolbar (PDF)
|     Embodied mi…   Lee 19|                                |  Smith 2021 notes              |
| v Notes              +   |      +------------------+      |  | "quoted passage..."  p.12 > |
|     Smith 2021 notes     |      |                  |      |  | my comment                  |
| v Typst              +   |      |     PDF page     |      |                                |
|     main.typ             |      |                  |      |                                |
+--------------------------+--------------------------------+--------------------------------+
  sidebar 248px               left pane (focused)              right pane (sibling)
```

- **No global status bar.** Status lives where it matters: the diagnostics bar in Typst panes, the find bar in the PDF view, and toasts for background work.
- Frameless window. macOS: `titleBarStyle: "hiddenInset"`, `trafficLightPosition: { x: 14, y: 12 }`, and 76px of left padding in the titlebar's sidebar segment. Windows/Linux: `titleBarOverlay: { height: 36, color, symbolColor }` (§1.4), updated on theme change via `win.setTitleBarOverlay`.

### 4.2 Titlebar

- `h-9 bg-sidebar border-b border-sidebar-border chrome`, `-webkit-app-region: drag`. Interactive children use `no-drag`.
- **Left segment** (same width as the sidebar, `border-r border-sidebar-border`):
  - **Project switcher:** ghost button `h-6.5 px-2 gap-1.5 rounded-md`, containing the brick mark (16px, `text-ziegel-mark`), the project name (`text-sm font-medium truncate`), and `chevron-down` 12px `text-muted-foreground`. The menu lists recent projects (`h-7` rows; the active one has a `check`), then a separator, then *New project…*, *Open project…*, *Settings* `Ctrl ,`.
  - **Sidebar toggle:** `panel-left` icon button, right-aligned in the segment. When the sidebar is collapsed, the segment shrinks to fit the switcher and toggle.
- **Center:** command trigger `h-6.5 w-full max-w-80 rounded-md border bg-background/60 px-2 text-xs text-muted-foreground`. Placeholder "Search or run a command", with a `kbd` hint on the right (`text-2xs`). It opens the command palette (level 3).
- **Right:** OS window controls only. Theme, settings, and sync live in the palette and the project menu, not in the chrome.

### 4.3 Tab bar & split panes

- Strip: `h-8.5 bg-sidebar border-b border-sidebar-border flex items-stretch`. Overflow scrolls horizontally, with no visible scrollbar and 16px fade masks at the edges.
- **Tab:** `relative flex items-center gap-1.5 px-2.5 max-w-50 min-w-0 text-xs border-r border-sidebar-border`.
  - Inactive: `text-muted-foreground hover:text-foreground hover:bg-sidebar-accent/50`.
  - Active: `bg-background text-foreground -mb-px` (merges into the pane), plus a **2px top indicator**: `before:absolute before:inset-x-0 before:top-0 before:h-0.5 before:bg-ziegel-indicator`. In an unfocused pane the indicator uses `before:bg-ziegel-indicator-idle`. This is the *only* focus cue for panes.
  - Contents: type icon 14px, then label (`truncate`), then close button `size-4 rounded-sm`. The close button is visible on the active tab and on hover, otherwise `opacity-0`.
  - Dirty state: a 6px `bg-foreground/50` dot replaces the close button and turns into `x` on hover.
  - Preview tabs (single-click open) have an *italic* label.
  - Type icons: PDF `book-open` · Note `notebook-text` · Typst `file-code-2` · Preview `eye` · Library `library`. Icons are monochrome; the label carries identity.
- **Tab bar actions** (right side, `px-1 gap-0.5`, icon buttons `size-6`, `text-muted-foreground`): `columns-2` *Split right* (`Ctrl \`) and `ellipsis` (close others, move to other pane, close pane).
- **Panes:** at most 2, side by side (left/right) in v1.
  - **Splitter:** 1px `bg-border` with a 7px invisible hit area and `cursor-col-resize`. On hover (150ms delay) or drag it shows a 2px `bg-primary/60` line. Double-click resets to 50/50.
  - **Drag a tab to a pane half:** the drop zone shows `bg-[var(--ziegel-drop)] ring-1 ring-inset ring-primary/40 rounded-md m-1`, with a 120ms fade.
- **Linked pairs:** opening a source's note, a page-jump link, or a Typst preview always targets the **sibling pane**. If there is only one pane, the app splits first. The tab you came from is never replaced.
- **Empty pane:** the brick mark at 32px with `opacity-10`, and below it 3 shortcut lines in `text-xs text-muted-foreground` (`Ctrl P` open, `Ctrl N` new note, `Ctrl K` commands). No illustration and no heading.

### 4.4 Sidebar

- `bg-sidebar text-sidebar-foreground border-r border-sidebar-border chrome`. One scroll container. Section headers are `sticky top-0 z-10 bg-sidebar`.
- **Section header** (`h-7 px-2 gap-1 group`):
  - `chevron-right` 12px, rotated 90° when open (200ms).
  - Label `text-xs font-semibold text-sidebar-foreground/80`: "Sources", "Notes", "Typst".
  - Right-side actions are `size-5` icon buttons (icon 12–14px) shown on `group-hover` / `focus-within`:
    - **Sources:** `search` (inline filter) and `plus`, which opens a menu: *Add by identifier…* (DOI/ISBN/arXiv), *Import PDF…*, *Import BibTeX…*, separator, *New collection*, *Open library table*.
    - **Notes:** `plus` (new note / new note collection).
    - **Typst:** `plus` (new file).
- **Inline filter (Sources):** `search` or `/` (while the sidebar is focused) inserts a row under the header: `h-6 mx-2 mb-1` borderless input, `bg-sidebar-accent/60 rounded-sm px-2 text-xs`, placeholder "Filter sources". It matches title, author, year, and citekey. While the filter is non-empty, the tree flattens to matching sources and shows each one's collection path as muted trailing text. `Esc` clears and closes it.
- **Rows** (`h-6.5 flex items-center gap-1.5 rounded-sm mx-1 pr-2 text-sm`, `padding-left: calc(8px + level * 12px)`):
  - **Collection:** `folder` / `folder-open` 14px muted, then the name. No counts. Source collections (`Sources`) and note collections (`Notes`) are strictly disjoint.
  - **Source:** type icon 14px muted (`book-open` has attachment · `globe` web/snapshot · `book` book · `file` metadata only), then title `truncate flex-1`, then trailing `text-2xs text-muted-foreground tabular-nums shrink-0` "Smith 2021", then an inline `notebook-text` (`size-5`, 12px) button whenever a linked note exists. The trailing author-year text is hidden when the sidebar is narrower than 232px while the linked-note icon stays visible. The row is also selected when its linked note tab is active (with the note icon emphasized). Unfiled sources are listed at root level after collections.
  - **Note:** standalone notes only (`!sourceId`), organized by note collections; `notebook-text`, then title. Source-linked notes live on their source row rather than in `Notes`.
  - **Typst file:** `file-code-2` (`.typ`) or `image`. The main file is listed first, in `font-medium`, with the tooltip "Main file". No badge.
  - States:
    - hover: `bg-sidebar-accent/60`
    - selected: `bg-sidebar-accent text-sidebar-accent-foreground`
    - open in focused tab: selected + `font-medium`
    - drag-over collection: `bg-[var(--ziegel-drop)] ring-1 ring-inset ring-primary/40`
    - transient work (fetching metadata, importing): a 12px spinner replaces the trailing text
- **Empty section:** one line `px-3 py-1 text-xs text-muted-foreground`, e.g. "No notes yet ·" followed by an inline `text-ziegel-link` action "New note".
- No footer, no counts, no badges, no item-type labels.

### 4.5 PDF reader

- **Toolbar:** `h-8 px-1.5 flex items-center gap-2 bg-background border-b`. All buttons are ghost `size-6`. Groups are separated by spacing, not dividers.
  - Left: `panel-left` (side panel toggle).
  - Center: page input `w-10 h-6 text-center text-xs tabular-nums rounded-sm border-input`, followed by `/ 34` (`text-xs text-muted-foreground`). Then zoom: `minus` · `110%` button (`text-xs tabular-nums w-12`; its menu offers Fit width, Fit page, 50–400%) · `plus`.
  - Right:
    - 4 swatch buttons `size-5`, each with a `.hl-dot` 12px. The active one shows its outline.
    - `whole-word` toggle (*Select whole words*), on by default. When off, drags select by character.
    - `highlighter` toggle (*Highlight on select*). When pressed it shows `bg-accent text-foreground`.
    - `search` (find bar).
    - `notebook-text` (*Linked note*). It opens or focuses the note in the sibling pane and appears pressed while that note is visible.
    - `ellipsis`: Page mode (Paper / Sepia / Night), Rotate, Open externally, Edit metadata.
- **Find bar** (under the toolbar, `h-8 px-2 border-b gap-1`): input `h-6 w-56`, `3 / 12` (`text-2xs text-muted-foreground tabular-nums`), `chevron-up`, `chevron-down`, `x`.
- **Side panel** (inside the tab, left side): `w-56 bg-sidebar border-r`. At the top is an icon segmented control `h-7`: `layout-grid` thumbnails, `list-tree` outline, `highlighter` annotations.
  - Annotation rows: `px-2 py-1.5 rounded-sm hover:bg-sidebar-accent/60 flex gap-2`.
  - Each row has a 3px `rounded-full` bar in the dot color, quote text `text-xs line-clamp-2`, comment `text-xs text-muted-foreground line-clamp-2`, and `p. 12` (`text-2xs text-muted-foreground tabular-nums`) top-right.
  - Rows are grouped by page with no group headers (the page refs suffice).
- **Canvas:** `bg-ziegel-canvas`, pages centered, 12px gap, 16px scroll padding. Each page is `bg-ziegel-paper shadow-paper` with the page-mode filter from §2.2. Default page mode is Paper in both themes (dark dims via `--ziegel-page-filter`).
- **Selection popover** (level 2, appears 80ms after mouseup, anchored to the end of the selection; placed on top with an 8px offset, flips to bottom):
  - Layout: `h-8 p-1 flex items-center gap-0.5 rounded-lg`.
  - Contents: `[● ● ● ●] │ [message-square-plus] [copy] [quote]`. That is: 4 swatch buttons `size-6` (dot 14px), a separator `w-px h-4 bg-border mx-0.5`, then *Comment*, *Copy*, and *Copy citation*.
  - Keys: `1`–`4` highlight, `C` comment, `Esc` dismiss. If *Highlight on select* is on, the highlight is created immediately in the current color and the popover opens in the "existing highlight" state.
  - **Comment composer:** the popover grows to `w-72`. It contains a borderless `textarea` (`text-sm`, 2–8 rows auto-grow, placeholder "Add a comment…") and a single footer line `text-2xs text-muted-foreground`: "↵ save · ⇧↵ newline · esc". It saves on blur too.
  - **Existing highlight** (on click): `[● ● ● ●] │ [message-square] [arrow-up-right "Show in note"] [trash-2]`. The current color is outlined.
- **Jump-to pulse:** see §2.2.

### 4.6 Markdown note editor

The suggested engine is CodeMirror 6 with live-preview decorations, so notes and Typst share one editor.

- **Column:** `max-w-[72ch] mx-auto px-10 pt-8 pb-[40vh]`, `font-serif text-note`. Paragraph spacing `0.75em`.
- **Headings:** `font-sans font-semibold tracking-[-0.01em]`.
  - H1 `text-xl mt-8 mb-3` (the first H1 is the note title; there is no separate title field).
  - H2 `text-lg mt-6 mb-2`.
  - H3 `text-[15px] mt-5 mb-1.5`.
  - `#` markers show only on the active line, in `text-muted-foreground/60`.
- **Source line** (source-linked notes only): one non-editable widget under H1, `h-6 text-xs text-muted-foreground font-sans`. It shows `book-open` 12px and "Smith & Lee 2021 · Situated cognition…". Clicking it opens the PDF in the sibling pane.
- **Synced highlight block:**

  ```
  ┃ "Quoted passage from the PDF, which may wrap                 p. 12 ↗
  ┃  across several lines."
  ┃ Comment from the PDF annotation (editable, syncs back).
  ```

  ```css
  .hl-block {
    --hl: var(--hl-amber);                                  /* set per data-color */
    margin: 12px 0; padding: 8px 12px 8px 14px;
    border-left: 3px solid var(--hl);
    border-radius: 0 6px 6px 0;
    background: color-mix(in oklab, var(--hl) var(--hl-tint-mix), var(--background));
  }
  .hl-block[data-color="ziegel"] { --hl: var(--hl-ziegel); }
  .hl-block[data-color="sage"]  { --hl: var(--hl-sage); }
  .hl-block[data-color="slate"] { --hl: var(--hl-slate); }
  .hl-block .hl-quote   { font: inherit; color: var(--foreground); cursor: default; } /* read-only mirror */
  .hl-block .hl-comment { margin-top: 4px; font: 400 13px/1.55 var(--font-sans);
                          color: color-mix(in oklab, var(--foreground) 82%, transparent); }
  .hl-block .page-link  { float: right; margin-left: 12px; }
  .hl-block[data-orphan] { border-left-style: dashed; border-left-color: var(--muted-foreground);
                           background: var(--muted); }            /* highlight deleted in PDF */
  ```

  - The quote is read-only. If the user tries to type in it, the left border flashes once (`--primary`, 300ms). The comment is editable and syncs back.
  - On hover, an `ellipsis` button `size-5` appears top-right with: Change color, Unlink, Delete highlight.
  - An orphaned block replaces the page link with "Highlight removed" (`text-2xs text-muted-foreground`).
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
- **`@citekey` in notes:** `text-ziegel-link font-sans font-medium text-[0.9em]`, no underline. After 400ms of hover it shows a hover card `w-80 p-3`: title `text-sm font-medium`, authors · year `text-xs text-muted-foreground`, and one ghost button "Open PDF".
- **Other Markdown:**
  - Links: `text-ziegel-link underline underline-offset-3 decoration-ziegel-link/40`.
  - Math uses LaTeX syntax with `$...$` for inline equations and `$$` on its own lines for display equations. Read mode and live preview render with KaTeX. Moving the caret into an equation reveals its source.
  - Inline code: `font-mono text-[0.85em] bg-muted px-1 rounded-sm`.
  - Code blocks: `bg-muted rounded-md p-3 font-mono text-[13px]`, using `--syn-*`.
  - Plain blockquote: `border-l-2 border-border pl-3 text-muted-foreground`.
  - List markers: `text-muted-foreground`.
  - `hr`: `border-t border-border my-6`.
  - Task checkbox: 14px, `rounded-[3px] border-input`; checked `bg-primary`.
- **No formatting toolbar.** `/` opens a slash menu that uses the autocomplete component from §4.7 (`h-7` single-line rows with icon and label).

### 4.7 Typst editor & live preview

- **Layout:** the editor and the preview are separate tabs. *Open preview* (`Ctrl Shift V`) puts "main.typ — Preview" in the sibling pane.
- **Editor:** CodeMirror 6, `font-mono text-[13px] leading-[1.6]`.
  - Gutter: line numbers `text-2xs text-muted-foreground/70 tabular-nums`, min 32px wide, 12px right padding. The active line number is `text-foreground`.
  - Active line: `--ziegel-active-line`. Caret: 2px `--primary`. Selection: `--ziegel-selection`.
  - Indent guides: 1px `border-border/60`. Matching bracket: `bg-accent outline outline-1 outline-border`.
  - Lint: wavy underline (`--destructive` / `--ziegel-warning`).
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
  - Footer: `h-6 px-2 border-t -mx-1 -mb-1 mt-1 text-2xs text-muted-foreground flex gap-3`, reading "↵ cite · ⇥ cite from note · esc".
- **Cite from note** opens from the toolbar, `Ctrl Shift H` (`⌘ Shift H` on macOS), or `Tab` on a citation autocomplete row.
  - Use a popover up to 420 px wide. The single-line header shows the menu title or current source or note, alongside the Highlights / Notes control. Show a back button when viewing a single source or an open note. Dismiss with `Esc` or a click outside.
  - Focus the filter on open. Use the placeholder "Filter highlights…", "Filter notes…", or "Filter excerpts…" for the current view. Highlight search also matches section names.
  - Rows: `px-2.5 py-1.5 flex gap-2 hover:bg-accent/60`.
    - Highlights get a 3px dot-color bar; notes get `notebook-text` 12px.
    - Clamp highlight text to three lines. Put the page number at the top right and any annotation, source, or section below the excerpt.
  - Click a highlight or use the arrow keys to select it. Show the selected citation in the footer under three clickable actions once the page label is known. Use the PDF's embedded page label when available and the physical page number otherwise.
    - **Cite page** (`Enter`) inserts `@smith2021[p. 12]`. For a highlight without a page number, **Cite source** inserts `@smith2021`.
    - **Inline quote** (`Alt+Enter`, `⌥ Enter` on macOS) inserts `#quote[Quoted text] @smith2021[p. 12]`.
    - **Block quote** (`Shift+Enter`) inserts `#quote(block: true, attribution: [@smith2021[p. 12]])[Quoted text]`.
  - In Notes, `Enter` opens the selected note or inserts the selected excerpt as Typst markup. `Esc` goes back or closes the popover.

### 4.8 Browser extension popup ("Ziegel Connector")

The popup imports the same `ziegel.css`. It follows `prefers-color-scheme` by adding `.dark` on `<html>`.

```
+--------------------------------------+  340px
| * Ziegel                      o  [S]  |  h-10, border-b   (o = status dot, S = settings)
+--------------------------------------+
| Situated cognition and the           |  p-3
| culture of learning                  |  text-base semibold, clamp 3
| Smith, Lee - 2021 - Educ. Researcher |  text-xs muted, 1 line
|                                      |
| Project     [ Thesis 2026        v ] |  grid 72px | 1fr, gap-2, h-7 selects
| Collection  [ Theory             v ] |
| [x] Attach PDF  2.1 MB               |  checkbox row, size muted
+--------------------------------------+
| [          Save to Ziegel           ] |  p-3, h-8 primary, full width
+--------------------------------------+
```

- `body { width: 340px; max-height: 560px; }`, `bg-background text-sm`. No outer card, no rounded container. Sections are divided by `border-b`.
- **Header:** `h-10 px-3 flex items-center gap-2`. Brick mark 16px `text-ziegel-mark`, then "Ziegel" (`text-sm font-semibold`), then a spacer. Next is a connection dot `size-1.5 rounded-full`: `bg-ziegel-success` when connected, `bg-muted-foreground/50` when the app is offline. The dot has a tooltip and no label. Last is a `settings` icon button `size-6`.
- **Item:** `p-3 space-y-1`. Type icon 14px muted, inline-start. Title `text-base font-semibold line-clamp-3`. Meta `text-xs text-muted-foreground truncate`. No identifiers or badges.
- **Options:** `px-3 pb-3 grid grid-cols-[72px_1fr] items-center gap-x-2 gap-y-2`.
  - Labels `text-xs text-muted-foreground`. Selects `h-7`; the collection select includes "None".
  - Attachment row: checkbox and "Attach PDF", with the size in `text-muted-foreground`. Webpages without a PDF get "Save snapshot" instead.
- **Footer:** `p-3 border-t`. Primary button `h-8 w-full`, "Save to Ziegel". `Enter` submits.
- **States:**
  - Saving: button disabled, with a spinner and "Saving…".
  - Saved: button becomes `variant="secondary"` with `check text-ziegel-success` and "Saved · Open in Ziegel" (deep link `ziegel://`). Optional auto-close after 2.5s (setting).
  - Multiple items: the item section becomes a list (`max-h-60 overflow-auto`). The header line `text-xs text-muted-foreground` reads "5 items · Select all". Rows `h-8 gap-2` have a checkbox, the title (`text-sm truncate`), and the year (`text-2xs text-muted-foreground tabular-nums`). The button reads "Save 3 items".
  - No metadata: the title is the page title, the meta is the domain, and the button reads "Save webpage".
  - App offline: the item and options are replaced by `p-4 space-y-2`: `plug-zap` 16px muted, "Ziegel isn't running" (`text-sm font-medium`), "Open the desktop app to save sources." (`text-xs text-muted-foreground`), and an outline button `h-7` "Retry".
  - Error: one `text-xs text-destructive` line above the button.
- **Toolbar icon:** brick-mark PNGs at 16/32/48/128 in `#c55c46`. Use `chrome.action.setIcon` to switch between the solid mark (a savable item was detected) and a 45%-opacity mark (nothing detected). No badge text.

---

## 5. Brand mark

The Ziegel mark depicts a brick in perspective, with six holes in its top face and two visible sides.

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="currentColor">
  <path fill-rule="evenodd" d="M 11.31 28.43 Q 10.00 27.70 11.31 26.97 L 34.19 14.23 Q 35.50 13.50 36.81 14.23 L 52.69 23.07 Q 54.00 23.80 52.69 24.53 L 29.81 37.27 Q 28.50 38.00 27.19 37.27 Z M 17.22 28.03 Q 16.65 27.71 17.22 27.39 L 20.92 25.33 Q 21.49 25.01 22.06 25.33 L 25.55 27.26 Q 26.12 27.58 25.55 27.90 L 21.84 29.96 Q 21.27 30.28 20.70 29.96 Z M 24.23 24.12 Q 23.66 23.80 24.23 23.48 L 27.93 21.43 Q 28.50 21.11 29.07 21.43 L 32.56 23.36 Q 33.13 23.68 32.56 24.00 L 28.85 26.06 Q 28.28 26.38 27.71 26.06 Z M 31.24 20.22 Q 30.67 19.90 31.24 19.58 L 34.95 17.52 Q 35.52 17.20 36.09 17.52 L 39.57 19.46 Q 40.14 19.78 39.57 20.10 L 35.87 22.15 Q 35.30 22.47 34.73 22.15 Z M 24.43 32.04 Q 23.86 31.72 24.43 31.40 L 28.14 29.35 Q 28.71 29.03 29.28 29.35 L 32.76 31.28 Q 33.33 31.60 32.76 31.92 L 29.06 33.98 Q 28.49 34.30 27.92 33.98 Z M 31.44 28.14 Q 30.87 27.82 31.44 27.50 L 35.15 25.44 Q 35.72 25.12 36.29 25.44 L 39.77 27.38 Q 40.34 27.70 39.77 28.02 L 36.07 30.07 Q 35.50 30.39 34.93 30.07 Z M 38.46 24.23 Q 37.89 23.91 38.46 23.59 L 42.16 21.54 Q 42.73 21.22 43.30 21.54 L 46.79 23.47 Q 47.36 23.79 46.79 24.11 L 43.08 26.17 Q 42.51 26.49 41.94 26.17 Z"/>
  <path d="M 10.00 32.40 Q 10.00 30.90 11.31 31.63 L 25.53 39.54 Q 26.84 40.27 26.84 41.77 L 26.84 48.37 Q 26.84 49.87 25.53 49.14 L 11.31 41.23 Q 10.00 40.50 10.00 39.00 Z"/>
  <path d="M 30.16 41.78 Q 30.16 40.28 31.47 39.55 L 52.69 27.73 Q 54.00 27.00 54.00 28.50 L 54.00 35.10 Q 54.00 36.60 52.69 37.33 L 31.47 49.15 Q 30.16 49.88 30.16 48.38 Z"/>
</svg>
```

Svelte usage (`ZiegelMark.svelte`):

```svelte
<script lang="ts">
  let { size = 16, class: cls = "" }: { size?: number; class?: string } = $props();
</script>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width={size} height={size} fill="currentColor" aria-hidden="true" class="text-ziegel-mark {cls}">
  <path fill-rule="evenodd" d="M 11.31 28.43 Q 10.00 27.70 11.31 26.97 L 34.19 14.23 Q 35.50 13.50 36.81 14.23 L 52.69 23.07 Q 54.00 23.80 52.69 24.53 L 29.81 37.27 Q 28.50 38.00 27.19 37.27 Z M 17.22 28.03 Q 16.65 27.71 17.22 27.39 L 20.92 25.33 Q 21.49 25.01 22.06 25.33 L 25.55 27.26 Q 26.12 27.58 25.55 27.90 L 21.84 29.96 Q 21.27 30.28 20.70 29.96 Z M 24.23 24.12 Q 23.66 23.80 24.23 23.48 L 27.93 21.43 Q 28.50 21.11 29.07 21.43 L 32.56 23.36 Q 33.13 23.68 32.56 24.00 L 28.85 26.06 Q 28.28 26.38 27.71 26.06 Z M 31.24 20.22 Q 30.67 19.90 31.24 19.58 L 34.95 17.52 Q 35.52 17.20 36.09 17.52 L 39.57 19.46 Q 40.14 19.78 39.57 20.10 L 35.87 22.15 Q 35.30 22.47 34.73 22.15 Z M 24.43 32.04 Q 23.86 31.72 24.43 31.40 L 28.14 29.35 Q 28.71 29.03 29.28 29.35 L 32.76 31.28 Q 33.33 31.60 32.76 31.92 L 29.06 33.98 Q 28.49 34.30 27.92 33.98 Z M 31.44 28.14 Q 30.87 27.82 31.44 27.50 L 35.15 25.44 Q 35.72 25.12 36.29 25.44 L 39.77 27.38 Q 40.34 27.70 39.77 28.02 L 36.07 30.07 Q 35.50 30.39 34.93 30.07 Z M 38.46 24.23 Q 37.89 23.91 38.46 23.59 L 42.16 21.54 Q 42.73 21.22 43.30 21.54 L 46.79 23.47 Q 47.36 23.79 46.79 24.11 L 43.08 26.17 Q 42.51 26.49 41.94 26.17 Z"/>
  <path d="M 10.00 32.40 Q 10.00 30.90 11.31 31.63 L 25.53 39.54 Q 26.84 40.27 26.84 41.77 L 26.84 48.37 Q 26.84 49.87 25.53 49.14 L 11.31 41.23 Q 10.00 40.50 10.00 39.00 Z"/>
  <path d="M 30.16 41.78 Q 30.16 40.28 31.47 39.55 L 52.69 27.73 Q 54.00 27.00 54.00 28.50 L 54.00 35.10 Q 54.00 36.60 52.69 37.33 L 31.47 49.15 Q 30.16 49.88 30.16 48.38 Z"/>
</svg>
```

- **Sizes:** 16px (titlebar, popup header), 20px (about/onboarding inline), 32px (empty pane, `opacity-10`). Use the same 64-unit viewBox at every size.
- **Color:** always `currentColor`, using `text-ziegel-mark` for brand moments and `text-muted-foreground` for watermark use. Never use gradients, outlines, or multi-color fills.
- **App icon** (1024px): a rounded square with a 225.28px corner radius filled with `#a74430`. The 64-unit mark is scaled by 16 and filled with `#fbf9f5`.
- **Wordmark:** "Ziegel" in Inter 600, tracking −0.01em, set beside the mark with a gap of 0.4× the mark size. There is no custom logotype.

```svg
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <rect width="1024" height="1024" rx="225.28" fill="#a74430"/>
  <g transform="scale(16)" fill="#fbf9f5">
    <path fill-rule="evenodd" d="M 11.31 28.43 Q 10.00 27.70 11.31 26.97 L 34.19 14.23 Q 35.50 13.50 36.81 14.23 L 52.69 23.07 Q 54.00 23.80 52.69 24.53 L 29.81 37.27 Q 28.50 38.00 27.19 37.27 Z M 17.22 28.03 Q 16.65 27.71 17.22 27.39 L 20.92 25.33 Q 21.49 25.01 22.06 25.33 L 25.55 27.26 Q 26.12 27.58 25.55 27.90 L 21.84 29.96 Q 21.27 30.28 20.70 29.96 Z M 24.23 24.12 Q 23.66 23.80 24.23 23.48 L 27.93 21.43 Q 28.50 21.11 29.07 21.43 L 32.56 23.36 Q 33.13 23.68 32.56 24.00 L 28.85 26.06 Q 28.28 26.38 27.71 26.06 Z M 31.24 20.22 Q 30.67 19.90 31.24 19.58 L 34.95 17.52 Q 35.52 17.20 36.09 17.52 L 39.57 19.46 Q 40.14 19.78 39.57 20.10 L 35.87 22.15 Q 35.30 22.47 34.73 22.15 Z M 24.43 32.04 Q 23.86 31.72 24.43 31.40 L 28.14 29.35 Q 28.71 29.03 29.28 29.35 L 32.76 31.28 Q 33.33 31.60 32.76 31.92 L 29.06 33.98 Q 28.49 34.30 27.92 33.98 Z M 31.44 28.14 Q 30.87 27.82 31.44 27.50 L 35.15 25.44 Q 35.72 25.12 36.29 25.44 L 39.77 27.38 Q 40.34 27.70 39.77 28.02 L 36.07 30.07 Q 35.50 30.39 34.93 30.07 Z M 38.46 24.23 Q 37.89 23.91 38.46 23.59 L 42.16 21.54 Q 42.73 21.22 43.30 21.54 L 46.79 23.47 Q 47.36 23.79 46.79 24.11 L 43.08 26.17 Q 42.51 26.49 41.94 26.17 Z"/>
    <path d="M 10.00 32.40 Q 10.00 30.90 11.31 31.63 L 25.53 39.54 Q 26.84 40.27 26.84 41.77 L 26.84 48.37 Q 26.84 49.87 25.53 49.14 L 11.31 41.23 Q 10.00 40.50 10.00 39.00 Z"/>
    <path d="M 30.16 41.78 Q 30.16 40.28 31.47 39.55 L 52.69 27.73 Q 54.00 27.00 54.00 28.50 L 54.00 35.10 Q 54.00 36.60 52.69 37.33 L 31.47 49.15 Q 30.16 49.88 30.16 48.38 Z"/>
  </g>
</svg>
```
