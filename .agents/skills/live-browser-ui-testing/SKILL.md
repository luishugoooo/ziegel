---
name: live-browser-ui-testing
description: Run live browser checks against a web app or Electron renderer.
---

# Live Browser UI Testing

1. Reuse an accessible dev server or start one on a fixed port. For an Electron renderer that needs a browser harness, create a temporary Vite project outside the repo, allow repo imports via `server.fs.allow`, load the real renderer and styles, and stub the preload APIs needed for the task. Start Vite with `--strictPort`.
2. Call `preview_status` first and use `preview_open` if there is no usable tab. Use `preview_snapshot` to inspect the page and find locators, `preview_act` for input, and `preview_evaluate` for assertions. Capture screenshots as needed.
3. If you edit the UI, wait for HMR and repeat the affected checks.
4. Close the tab you opened unless the user wants it kept open or is using it. Stop any server you started and remove the temporary harness.
