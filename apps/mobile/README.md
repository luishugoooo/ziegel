# Ziegel Mobile

Expo / React Native companion app for reading, annotating, and writing in Ziegel workspaces on iPad and iPhone.

- **Architecture:** Native React Native shell + native `loro-swift` CRDT sync (`modules/ziegel-loro`) + native iPadOS 27+ PencilKit canvas (`modules/ziegel-canvas`) + native SF Symbols (`modules/ziegel-symbols`), with slim document-only WebViews for CodeMirror 6 (`dist/editor.html`) and PDF.js (`dist/pdf.html`).
- **iOS dependency manager:** Pure Swift Package Manager (no CocoaPods). Android builds require an equivalent Kotlin/JNI `ziegel-loro` implementation before enabling Android sync.
- **Dev server:** `bun run dev:mobile` (from repo root)
- **WebView bundles:** `bun run --cwd apps/mobile prepare:workspace`
- **Native iOS build:** `bun run --cwd apps/mobile ios`
- **Tests:** `bun test apps/mobile/test/workspace.test.ts` and `bun run --cwd apps/mobile test:workspace`
