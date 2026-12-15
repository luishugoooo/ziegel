# Ziegel Mobile

Run `bun run dev:mobile` at the repository root to start Metro. Use `bun run ios` or `bun run android` from this directory for a native development build. Apple Pencil double-tap requires the iOS build with the local ZiegelPencil module. Expo Go can exercise the workspace without that module.

## Reading workflow

- Sign in with an HTTPS Ziegel Sync server and an email code, then choose an existing project. Alternatively, create a local project without an account. Local projects stay on the device.
- Import a PDF from Files or open a synced source. Use the file picker in the reader to switch between PDFs attached to the same source. Pin individual papers, collections including their descendants, or the whole project for offline reading. A pinned paper includes all its PDFs. Let downloads finish before leaving the project. PDFs opened without a pin use the system cache.
- Long-press to select text. Highlight a passage or attach a comment. Select Pen or Highlighter to write directly on the page. Fingers scroll by default. The palette has an option to draw with a finger.
- Use **Create note from source** to start a Markdown note with an optional citation and the current highlights. Open an annotation to add its live reference to another note or jump to a note that already contains it.
- In landscape, open a note beside the PDF. Drag the divider to adjust the split. Narrow layouts overlay the note. Tap a highlight card's page link to return to its passage. The Notes tab also supports standalone Markdown notes.
- Use Command or Control with F to find text, N to create a note from the open source, and Z or Shift-Z to undo or redo reader actions.

## Implementation

Expo handles native document access, SHA-256 verification, SQLite, SecureStore and HTTP. Metro runs `bundle.cjs` to package a local Svelte workspace, fonts, PDF.js worker and Loro WebAssembly into one offline asset. Run `bun run prepare:workspace` and reload after editing the workspace while Metro is running.

The active project uses the shared sync client, project projection and Markdown highlight embeds. The native bridge provides a short-lived WebSocket ticket. The bearer token stays in native storage. Confirmed snapshots and pending updates live separately. Creating a note saves its manifest entry and Markdown in one SQLite transaction. Editing a highlight updates its live references without rewriting the notes. Deleting a highlight leaves the references unresolved. Sync runs while the project is open. Reopening it resumes pending work. Signing out clears the credential and retains account-scoped offline data.

Opening a project loads its manifest. Browsing notes, following links and looking up annotations build a text index on demand. The active note stays live while background indexing releases inactive documents. Local edits write a journal alongside the last snapshot. Every 64 updates or once the journal exceeds 64 KiB, a single transaction replaces the snapshot and clears the journal.

The native cache still downloads and verifies the whole PDF. PDF.js asks for ranges over the bridge in chunks of up to 256 KiB. Only visible and nearby pages render, and blank pages need no ink canvas.

PDF is the only mobile reader. Existing EPUB, snapshot and Typst data stays in the shared project. The note editor mounts `@ziegel/editor/markdown` with native selection, live preview (including editable tables, math, and PNG images), Markdown source mode, and a touch formatting toolbar. It does not provide a handwriting notebook.

## Verification

Run `bun test test/project.test.ts` for storage, sync and geometry. Run `bun run test:workspace` with Playwright Chromium installed or set `CHROMIUM_PATH` to a Chromium executable. The latter runs the actual bundled workspace with a simulated device bridge.

Before release, test long PDFs and rotation on iPad and Android, simultaneous stylus and palm input, Pencil shortcuts, OS termination during an offline edit, and real sign-in and attachment transfers against a staging Sync project.
