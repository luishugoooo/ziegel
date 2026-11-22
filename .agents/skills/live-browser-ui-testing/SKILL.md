---
name: live-browser-ui-testing
description: Visually and interactively test a web app or desktop renderer in a live browser, fix bugs via HMR, and lock in unit tests.
---

# Live Browser UI Testing

## 1. Serve the live UI
- **Web app**: Start the dev server in the background on a fixed port with seeded/mocked data.
- **Desktop/Electron renderer**: Create a Vite harness **outside the git repo** (scratch/`/tmp`) with `server.fs.allow` pointing to the repo, import real styles + root app (or target subtree), and stub the preload bridge (`window.<api>`) with an in-memory store that simulates real async latency, debounced saves, push events, and binary fixtures. Run Vite with `--strictPort`.
- Seed edge cases: empty states, long wrapped text, adjacent blocks, BOF/EOF boundaries, missing/orphan records.

## 2. Inspect & stress-test (`preview_*`)
Open the URL (`preview_status` → `preview_open`) and verify both visuals and behavior:
- **Visual**: Screenshot (`preview_snapshot`) across light/dark themes, narrow/wide viewports (`preview_resize`), modes, and scrolled states. Inspect images directly for overflow, clipping, collisions, contrast, and view parity.
- **Interactive**: Drive real input (`preview_act`) and assert DOM/selection/status/errors (`preview_evaluate`):
  - **Async/autosave**: Type trailing spaces/newlines or clear fields, wait past debounce timers, verify caret and saved state aren't clobbered.
  - **Keyboard/selection/paste**: Test arrows across wrapped lines and boundaries, `Shift+Arrow`, `Mod+A`, `Ctrl/Alt+Backspace/Delete`, `Escape`, `Mod+Z`, and hostile paste.
  - **Mouse/actions**: Click gaps and BOF/EOF, drag-select, test popover outside-click dismissal, and trigger every menu/destructive/error action across panes.

## 3. Fix & lock in
1. Edit source, let HMR reload, and re-verify the exact failing checks + screenshots.
2. Add unit tests for every bug found, then run lint, typecheck, and tests.

## 4. Teardown
Close the preview tab (`t3_preview_close`), kill the dev server, and confirm `git status` has no harness files.
