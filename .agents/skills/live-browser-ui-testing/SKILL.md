---
name: live-browser-ui-testing
description: Visually and interactively test the desktop app's renderer UI in the live browser without launching Electron.
---

# Live Browser UI Testing

Use this for non-native desktop UI (layout, light/dark themes, responsive viewports, interactions, focus, overlays, and renderer state). Skip launching Electron unless the task specifically requires verifying native Electron, preload, or main-process behavior.

1. **Serve the renderer**: Reuse a running harness or start a temporary Vite project outside the repo on a fixed port (`--strictPort`, run in the background with `IsDaemon: true`).
   - Symlink the workspace `node_modules` (and framework config such as `svelte.config.js` if needed), allow repo imports via `server.fs.allow`, and add `@source "<repo-renderer-src>"` when the app uses Tailwind v4.
   - Attach stubbed preload APIs (`window.<api>`) and a small `window.__harness` hook (for push events and state assertions) *before* dynamically importing the real renderer entry and styles.
2. **Inspect & exercise**: Call `preview_status` first, then `preview_open` with `target: { kind: 'environment-port', port }` if there is no usable tab. Use `preview_snapshot` (`includeImage: true` for visual checks) to inspect and find locators, `preview_act` for real input, `preview_resize` / `preview_set_appearance` to verify narrow/wide viewports and light/dark themes (including popovers, tooltips, and dialogs), and `preview_evaluate` for DOM/state assertions.
3. **Iterate via HMR**: After UI edits, wait for HMR and repeat the affected visual and interactive checks.
4. **Clean up**: Close the tab you opened (`t3_preview_close`) unless the user wants it kept open or is using it, stop any server you started, and remove the temporary harness.