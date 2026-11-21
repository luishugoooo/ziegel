# Bundled Typography & Desktop Packaging

**Status:** Planned

**Goal:** Deliver consistent offline typography matching `docs/design-spec.md` §3.1 and standalone desktop installers with zero manual toolchain setup.

## Scope
- **Bundled variable fonts:** Install and import `@fontsource-variable/inter`, `@fontsource-variable/source-serif-4`, and `@fontsource-variable/jetbrains-mono` in `apps/desktop` (and UI font in `apps/extension`) so UI, notes, and Typst code render identically across macOS, Linux, and Windows.
- **Desktop packaging (`electron-builder`):** Produce distributable macOS (`.app`/`.dmg`, arm64 + x64), Linux (AppImage / `.deb`), and Windows (NSIS) builds with Maple app icons generated from the §5 brand mark.
- **Optional bundled `typst` binary:** Ship or auto-locate a bundled `typst` binary as a fallback when `typst` is not on the user's `PATH`, while still preferring a user-configured or system CLI when present.
