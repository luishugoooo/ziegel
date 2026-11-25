# Realtime Collaboration & Sync Server

**Status:** Planned

**Goal:** Provide an optional, zero-friction, self-hostable (and managed-service-ready) realtime sync server for full multiplayer collaboration while preserving Ziegel's local-first, Git-friendly, plain-file project layout with zero format split.

---

## Architecture Overview

### 1. On-Disk Project Layout (Pre-Prod Storage Split)

Synced and unsynced projects remain 100% identical in user-visible files on disk. Moving between local, Git, and sync-server workflows requires no migration.

```text
<project>/
├── .ziegel/
│   ├── project.json          # Project meta, collections, noteCollections, noteCollectionIds (canonical JSON)
│   ├── sources/<id>.json     # One canonical JSON file per SourceItem (incl. highlights)
│   ├── cache/<sha256>.json   # Nosco semantic index cache (.gitignore: *)
│   └── sync/                 # Sync config, Loro snapshots/log, projected-hashes.json (.gitignore: *)
├── references.bib            # Derived locally from sources (never synced directly)
├── notes/*.md                # Projected from per-file LoroText CRDTs
├── notes/assets/*.png        # Content-addressed blobs
├── typst/**                  # .typ files (LoroText) + arbitrary project assets (.svg, .png, .csl, data)
└── sources/*.pdf             # Content-addressed blobs (keyed by pdfSha256)
```

- **Why split `.ziegel/sources/<id>.json` pre-prod:** Eliminates Git merge conflicts when collaborators edit highlights or metadata on different papers, reduces write amplification on highlight edits from whole-project rewrites to single small files, and makes continuous disk watching diff only the changed source. Keying by `<id>.json` avoids file renames on citekey changes.
- **Derived files:** `references.bib` is never synced; each client regenerates it deterministically from `sources`.

### 2. Decoupled Package & Process Boundaries (Mobile-Ready)

Keep sync logic strictly decoupled from Node/Electron from day 1 so a future mobile or web client can reuse the core protocol directly:

- **`packages/sync-core` (platform-agnostic TS):** Zero `node:*` or Electron imports (uses Web APIs: `WebSocket`, `fetch`, `Uint8Array`). Owns Loro CRDT schema & typed mutations, wire protocol & reconnect state machine, frame envelope (`encryption: 'none' | 'e2ee-v1'`, `epoch`), conflict/merge rules, and abstract `SyncStorageAdapter` / `BlobTransferAdapter` interfaces.
- **`apps/desktop/src/main/sync/` (Electron main / `utilityProcess`):** Implements disk persistence under `.ziegel/sync/`, streaming blob transfer, atomic canonical disk projection (`commitFiles`), continuous `chokidar` file watching + external diff ingestion, and the `.git/HEAD` branch-switch guard.
- **Renderer CodeMirror 6 bridge:** Open `NoteEditor.svelte` and `TypstEditor.svelte` tabs hold lightweight mirror `LoroDoc` + `EphemeralStore` instances synced with main over binary IPC (`Uint8Array` deltas) for 0 ms local keystrokes. Browser extension captures (`connector-server.ts`) flow through `ProjectManager` directly into the main-process CRDT.
- **`apps/sync-server` (Bun/TypeScript):** Shares `@ziegel/shared` and `packages/sync-core` protocol types. Self-hosted default uses embedded SQLite (WAL) + local disk blobs in a single container/binary; managed service swaps to Postgres + S3/R2 presigned URLs behind the same storage interfaces.

### 3. CRDT & Binary Sync Model (Loro)

- **Metadata CRDT (Channel `0`):**
  - Separate `LoroTree`s for nested `collections` (sources), `noteCollections` (notes), and the project file manifest (`kind: 'folder' | 'text' | 'blob'`, each with an immutable `docId` so concurrent moves/renames are cycle-free and never disconnect active editors, and citation collections can never be nested under note-only collections).
  - **Manifest projection edge cases:** Disambiguate concurrent same-parent (or case-insensitive) sibling name collisions deterministically via `docId` suffixing; define explicit delete-vs-child-edit resolution for concurrent folder deletions; project empty `folder` nodes on disk while avoiding treating Git's lack of empty directories as deletions during `chokidar` ingestion.
  - `LoroMap` for `meta`, `sources` (keyed by `source.id`), and `highlights` (keyed by `highlight.id`, adding optional `author` / `createdBy` attribution).
  - Model both `source.collectionIds` and per-note explicit collection memberships (stored on the note's immutable `docId` manifest node rather than keyed by `path`) as `LoroMap<collectionId, true>` add-wins sets so concurrent additions union cleanly and concurrent note renames never orphan memberships; project to sorted `noteCollectionIds[path]` in `.ziegel/project.json`.
- **Collaborative Text Documents (Channels `1..N`, lazily subscribed):**
  - Per-`docId` `LoroText` for `notes/*.md` and `typst/**/*.typ`, integrated into CodeMirror 6 via `loro-codemirror` (with custom cursor/selection styling matching `docs/design-spec.md`).
- **Presence (`EphemeralStore`, never persisted to disk):**
  - Live CodeMirror 6 cursors/selections, active file/tab indicators, and PDF reader presence (who is viewing which paper/page).
- **Content-Addressed Binary Blobs (HTTP CAS):**
  - `HEAD / PUT / GET /v1/projects/:projectId/blobs/:blobId` (project-scoped, `blobId = sha256` in `encryption: 'none'` mode).
  - Used for `sources/*.pdf`, `notes/assets/*.png`, all non-`.typ` assets under `typst/**` (LWW via manifest `blobId`), and optional `.ziegel/cache/<sha256>.json` Nosco semantic indices (so clients without local Nosco models—including future mobile clients—still get semantic search and citation graphs).
  - **Per-project PDF download policy:** Configurable between *Lazy on open* (instant join) and *Keep all PDFs offline* (background sync).

### 4. Ziegel-Specific Sync & Git Semantics

- **Bidirectional highlight ↔ linked note sync:** Only the **originating client** splices `<!-- ziegel:hl:<id> -->` spans into the linked note's `LoroText` (targeted range edit, never whole-file replace). Remote clients apply incoming `PdfHighlight` and `LoroText` updates independently without re-running `upsertHighlightInMarkdown`. If a highlight block is removed/unlinked in the note while edited on the PDF, the PDF highlight remains unlinked.
- **Offline duplicate & citekey collisions:**
  - True duplicates added offline (matching DOI, arXiv ID, `pdfSha256`, or normalized title) auto-merge into one `SourceItem` (unioning highlights, tags, collections, and preserving note blocks plus any explicit `noteCollectionIds` on merged linked notes; dangling `collectionIds` from concurrently deleted collections are ignored on projection).
  - Distinct papers colliding on the same `citekey` auto-rename deterministically (`smith2024b` for the higher `source.id`) and show a quiet one-time toast so the author can verify any offline `@citekey` references.
- **Continuous external / Git change ingestion:**
  - `chokidar` watches the project tree continuously, ignoring self-writes that match `.ziegel/sync/projected-hashes.json`.
  - External `.md` / `.typ` edits (e.g., Neovim, `git pull`) are Myers-diffed against the last projected text and applied as minimal `LoroText` inserts/deletes to preserve live collaborator cursors. External `.ziegel/sources/<id>.json` and `.ziegel/project.json` changes are diffed structurally by `id`.
- **Git branch-switch guardrail:** Watch `.git/HEAD`. If the branch changes while live-synced, **auto-pause sync and prompt** the user rather than pushing another branch's diff into everyone's live session.

### 5. Auth, Roles, Wire Envelope & Ops

- **Accounts & RBAC:** User accounts (magic link / passkey / OIDC), project roles (`owner`, `editor`, `viewer`), invite links (`ziegel://join/<server>/<token>`) and email invites, and instant server-side member revocation (disconnects WS + revokes access immediately).
- **Security & E2EE-ready envelope:**
  - v1 ships with **TLS in transit + encryption at rest + strict per-project ACLs** (`encryption: 'none'`) for true zero-friction onboarding, password reset, and instant invites/revocation, while privacy-strict labs can self-host.
  - Keep the server **CRDT-blind for business logic** and tag wire frames with `{ encryption: 'none' | 'e2ee-v1', epoch, seq, payload }` (and project-scoped `blobId`s). In `'none'` mode, an optional background Loro compaction worker periodically merges tail updates into shallow snapshots for fast joins; in a future opt-in `'e2ee-v1'` mode, clients encrypt payloads and upload compacted snapshots without changing the wire protocol.
- **Server-configurable limits & GC:** Configurable per-server max blob size, per-project/user storage quotas, and unreferenced blob garbage-collection grace period (protecting offline clients that reconnect later).

### 6. Server Tech Stack

- **Runtime & HTTP/WS:** **Bun** + **Elysia** (leveraging `Bun.serve` native WebSocket pub/sub `ws.subscribe`/`publish`, `bun:sqlite`, `Bun.s3`, and optional `bun build --compile` single-binary distribution). Keep the sync WebSocket route raw binary (`Uint8Array`) and stream `PUT /blobs/:blobId` directly to storage without JSON buffering.
- **Auth:** **Better Auth** with Drizzle adapter (`provider: 'sqlite'` for self-hosted, `'pg'` for managed) and the **`bearer()` plugin** (plus short-lived WS upgrade tickets) so Electron (`safeStorage` OS keychain) and future mobile clients authenticate cleanly without relying on browser cookies. Store project-level roles (`owner` / `editor` / `viewer`) in a dedicated `project_members` table rather than the SaaS `organization` plugin.
- **Database & Storage:** **Drizzle ORM** + **`bun:sqlite`** (initialized with `WAL`, `synchronous = NORMAL`, `foreign_keys = ON`, `busy_timeout = 5000`) behind a narrow `MetadataStore` repository interface (~15–20 methods), since Drizzle schemas differ between `sqlite-core` and `pg-core`. Local filesystem `BlobStore` for self-hosted; swap to Drizzle Postgres + S3/R2 (`Bun.s3` / presigned URLs) for the managed service.
- **Concurrency & error handling:** Plain idiomatic TypeScript (`async/await`, `AbortController`, discriminated result unions, explicit reconnect/upload state machines) matching the rest of the monorepo—avoiding `Effect.ts` to prevent Promise-wrapping friction with Elysia, Better Auth, and Drizzle.

---

## Phased Implementation Plan

### Phase 0 — Pre-Prod Storage & Model Prep
- Split `.ziegel/project.json` into `.ziegel/project.json` (`meta`, `collections`, `noteCollections`, `noteCollectionIds`) + `.ziegel/sources/<id>.json` with deterministic canonical JSON serialization. *(Done alongside note collections.)*
- Generalize `project-files.ts` and `ProjectManager` to recognize folders and arbitrary assets under `typst/**` alongside `.typ` files (see `docs/backlog/typst-workspace-directories.md`).
- Add optional `author?: { id: string; name: string }` to `PdfHighlight` in `@ziegel/shared`.
- Route all `ProjectManager` mutations through a clean internal command/event boundary so disk and CRDT stay cleanly separated.

### Phase 1 — `packages/sync-core` & Offline Local Projection
- Implement `packages/sync-core` with Loro schemas (`LoroTree` + `LoroMap` + `LoroText`), canonical serialization/diffing, highlight-note range splicing, and offline citekey/duplicate merge rules.
- Implement the Electron desktop adapter (`apps/desktop/src/main/sync/`): `.ziegel/sync/` persistence, debounced atomic disk projection, continuous `chokidar` watcher + Myers diff ingestion, and `.git/HEAD` auto-pause prompt.
- Validate with deterministic in-memory multi-client sync + conflict tests in `bun test`.

### Phase 2 — `apps/sync-server` (Self-Hosted First)
- Build `apps/sync-server` with **Bun + Elysia + Better Auth + Drizzle** behind pluggable `MetadataStore` (`bun:sqlite` WAL default) and `BlobStore` (local filesystem default).
- Implement user accounts, bearer/ticket auth, `project_members` RBAC (`owner` / `editor` / `viewer`), invites, instant revocation, configurable quotas, and blob GC grace period.
- Implement multiplexed binary WebSocket room relay (`/v1/projects/:projectId/ws`) using `Bun.serve` pub/sub with monotonic `seq` catch-up, ephemeral presence broadcast, background Loro shallow-snapshot compaction, and streaming CAS blob endpoints (`/v1/projects/:projectId/blobs/:blobId`).
- Package as a single-command Docker image (and optional compiled Bun binary) for zero-friction self-hosting.

### Phase 3 — Desktop Realtime Collaboration & Quiet UX
- Wire `loro-codemirror` + `EphemeralStore` into `NoteEditor.svelte` and `TypstEditor.svelte` over Electron binary IPC, styled quietly per `docs/design-spec.md`.
- Add PDF reader presence indicators and live highlight/annotation updates with author attribution.
- Implement per-project PDF download policy (lazy on open vs. offline-all) and optional Nosco `.ziegel/cache/<sha256>.json` blob sync.
- Add *Share / Sync project…* in the project menu & Command Palette, `ziegel://join/...` deep-link onboarding into managed or custom folders, and quiet connection/sync indicators (no global status bar).

### Phase 4 — Managed Service & Optional Future Extensions
- Implement Drizzle Postgres `MetadataStore` (flipping Better Auth to `provider: 'pg'`) and S3/R2 presigned-URL `BlobStore` adapters in `apps/sync-server`.
- Add optional v2 opt-in per-project E2EE (`encryption: 'e2ee-v1'`) using the existing frame envelope and client-side compaction if user demand warrants it.

---

## Guardrails

- **No format split:** Every synced project remains a plain, inspectable, Git-ready Ziegel directory on disk; `.ziegel/sync/` is always gitignored.
- **Local-first speed:** Typing, PDF rendering, Typst compilation, and search stay 100% local and instant even offline.
- **Platform decoupling:** `packages/sync-core` must never import Node or Electron APIs so future mobile/web clients share the exact same sync engine.
- **Quiet UI discipline:** Collaborator presence, sync status, and conflict toasts follow `docs/design-spec.md`—no persistent status bar, no badge clutter.
