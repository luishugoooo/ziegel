# Bundled Typography & Desktop Packaging

**Status:** Partially implemented (unified one-click toolchain installer done; bundled fonts & desktop installers planned)

**Goal:** Deliver consistent offline typography matching `docs/design-spec.md` §3.1 and standalone desktop installers with zero manual toolchain setup.

## Implemented
- **Unified one-click in-app toolchain installation (`ToolchainManager`):** Downloads pinned official GitHub release assets for both the Typst CLI (`v0.15.1`) and Nosco (`v0.1.0` binary + full compacted GROBID `0.9.1` model pack) under `<userData>/tools/`, verifies SHA-256 checksums before safe extraction, and integrates as an automatic fallback behind user-configured and system `PATH` binaries in `TypstService` and `NoscoService`.

## Remaining Scope
- **Bundled variable fonts:** Install and import `@fontsource-variable/inter`, `@fontsource-variable/source-serif-4`, and `@fontsource-variable/jetbrains-mono` in `apps/desktop` (and UI font in `apps/extension`) so UI, notes, and Typst code render identically across macOS, Linux, and Windows.
- **Desktop packaging (`electron-builder`):** Produce distributable macOS (`.app`/`.dmg`, arm64 + x64), Linux (AppImage / `.deb`), and Windows (NSIS) builds with Maple app icons generated from the §5 brand mark.
- **Bundled `tinymist` binary (bundle-only):** Ship a pinned platform `tinymist` binary (Apache-2.0, including `LICENSE` & `NOTICE`) in `extraResources` (code-signed/notarized on macOS) as Maple's sole Typst engine for LSP, live preview, and PDF export—removing Typst from `ToolchainManager` so the one-click installer is dedicated to `nosco` + GROBID models (see `docs/backlog/typst-preview-sync.md`).
