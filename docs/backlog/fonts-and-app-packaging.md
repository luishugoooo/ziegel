# Bundled Typography & Desktop Packaging

**Status:** Implemented (installer signing/notarization credentials configured at release time)

**Goal:** Deliver consistent offline typography matching `docs/design-spec.md` §3.1 and standalone desktop installers with zero manual toolchain setup.

## Implemented
- **One-click in-app Nosco toolchain installation (`ToolchainManager`):** Downloads pinned official GitHub release assets for Nosco (the pinned Nosco binary and compact model pack defined in `toolchain-manager.ts`) under `<userData>/tools/`, verifies SHA-256 checksums before safe extraction, and integrates as an automatic fallback behind user-configured and system `PATH` binaries in `NoscoService`.
- **Bundled variable fonts:** `@fontsource-variable/inter`, `@fontsource-variable/source-serif-4`, and `@fontsource-variable/jetbrains-mono` bundled in `apps/desktop`, and `@fontsource-variable/inter` bundled in `apps/extension`.
- **Desktop packaging (`electron-builder`) & §5 Ziegel app icons:** Generated `icon.{svg,png,ico,icns}` and configured macOS (`.dmg`/`.zip`, arm64 + x64 with `hardenedRuntime` + entitlements), Linux (AppImage / `.deb`), and Windows (NSIS) targets.
- Vite bundles JavaScript from `devDependencies` and emits license notices for the main process and renderer. Reserve `dependencies` for packages that need their own files at runtime, such as the PDF.js worker and Loro's WebAssembly module. AppImages use Zstandard for fast reads at startup.
- **Bundled `tinymist` binary (bundle-only):** Pinned `tinymist v0.15.12` (embedding Typst `0.15.1`) + Apache-2.0 `LICENSE` & `NOTICE` staged per target arch via `setup-tinymist.ts` / `before-pack.cjs` into `extraResources` (code-signed/notarized on macOS via `entitlements.mac.plist`). Removing Typst from `ToolchainManager` leaves the one-click installer dedicated to `nosco` + GROBID models (see `docs/backlog/typst-preview-sync.md`).

## Checking the packaged app

After packaging for the host architecture, run the following from `apps/desktop`, adjusting the archive path for the platform. This exercises Loro and the Zotero PDF.js worker with Electron reading the actual archive.

```sh
bun run check:package release/linux-unpacked/resources/app.asar
```
