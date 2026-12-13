# @ziegel/editor

The Markdown and Typst editors are CodeMirror 6 views. Import only the language the host needs. The host supplies a sized container, theme tokens, navigation, persistence and any application UI.

## Mounting a Markdown view

```ts
import { createMarkdownEditor, type NoteContext } from '@ziegel/editor/markdown'
import '@ziegel/ui/styles/tokens.css'
import '@ziegel/editor/styles/core.css'
import '@ziegel/editor/styles/markdown.css'

function mount(parent: HTMLElement, doc: string, context: NoteContext) {
  return createMarkdownEditor({
    parent,
    doc,
    context,
    nativeSelection: true,
    keyboardShortcuts: false,
    dragAndDrop: false,
    preview: {
      tables: 'rendered',
      hoverCards: false,
      highlightTransfer: false,
    },
  })
}
```

This example opts into native selection and a reduced set of interactions for touch. Markdown list continuation and markup-aware Backspace remain enabled with `keyboardShortcuts: false`. In live preview, disabling hover cards lets a tap open a prose link. Switch to source mode to edit its URL. Rendered tables are read-only and the table command is hidden until source mode. The defaults retain desktop shortcuts and interactive tables.

Pass a `bottomInset` callback for scroll clearance above an overlaid keyboard and call `view.requestMeasure()` when the inset changes. Use `extensions` for CodeMirror update listeners and `shortcuts` for host key bindings.

Call `refreshNotes(view, context)` when metadata or live preview changes. Use `markdownFormatting.bold(view)` and `markdownFormattingState(view.state)` from a host toolbar. Call `view.destroy()` when unmounting. Supply highlight edit and copy callbacks only when the host can perform those actions. To render math, supply `renderNoteMath` from `@ziegel/editor/katex` as `preview.renderMath` and load `katex/dist/katex.min.css`.

## Other entry points

- `/typst` provides `createTypstEditor`. Load `/styles/core.css` and `/styles/typst.css`. The host runs the compiler and language server.
- `/markdown/syntax` and `/typst/syntax` expose parsing helpers for callers outside the renderer.
- `/core`, `/citations` and `/writing` provide shared commands, citation logic and writing checks. Writing checks use both grammars.
- `/loro` maps CodeMirror changes onto existing text and draws remote cursors. Call `applyChangesToLoroText(changes, text)` inside the host's local transaction. Use `editorChange(previous, next)` and mark incoming changes with `collabRemoteAnnotation.of(true)` to let the host skip echoing them. The host owns the document, commits and transport.

## Verification

Run `bun test` and `bun run typecheck` here. Run `bun run test:browser` with a Playwright Chromium installation or set `CHROMIUM_PATH` to a Chromium executable. The standalone fixture mounts both editors without a desktop shell. Chromium touch emulation and a Safari 17 bundle target still leave native selection handles, keyboard insets and IME behavior to verify on physical devices.
