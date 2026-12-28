# Ziegel

- A unified academic workspace that connects citation management, note-taking and typesetting in typst.
- Workspace based: Within a workspace, all three functions work seamlessly together

- A robust source/citation manager. Organize sources in collections within workspaces, have a reader that allows highlighting and annotations. Support for metadata retrieval and a browser extension similar to Zotero connector.
- A Markdown note editor with one Notes tree per workspace. Highlights and comments live on their sources. Writers can embed the same passage in any number of notes, edit it in place, and follow references in either direction.
- A typst editor that is fully integrated into the citation-management and note-taking.

## Tech choices
- Electron + Svelte
- Tailwind + Bits UI with custom Svelte wrappers
- This the root directory of this project acts as a monorepo for all packages.

## Design
- Keep it compact and quiet, avoid clutter (non-exhaustive examples: excessive subtitles, unnecessary badges)
- Make it tastefully Ziegel-themed, with a warm terracotta palette
- Good UI does not need explanations. If it does, it either needs a very good reason or should be reevaluated.

## Principles
- Ziegel is always striving to be the best academic workspace that ever existed
- Local computers are extremely fast. Ziegel almost exclusively runs on a local computer. Therefore Ziegel is extremely fast (i.e. instant for all actions that don't have an explicit reason to not be instant)