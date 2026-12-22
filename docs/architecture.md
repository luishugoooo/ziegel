# Ziegel Architecture

## Package ownership and boundaries

| Package | Owns |
|---|---|
| `@ziegel/shared` | Canonical domain types (`ProjectData`, `SourceItem`, `SourceAttachment`, `SourceHighlight`), runtime schema validators (`project-schema.ts`), centralized attachment and highlight mutation helpers (`attachments.ts`, `domain-mutations.ts`), external metadata parsers (`bibtex.ts`, `ris.ts`, `csl-json.ts`, `providers/*`, `zotero.ts`), citation graph, and Nosco v2 JSON decoders. Zero Node or Electron dependencies. |
| `@ziegel/sync-core` | Platform-independent Loro CRDT document wrappers (`MetaCrdtDoc`, `TextCrdtDoc`), deterministic projection (`projectMetadata`), sync client state machine, and history/revision helpers. Zero Node or Electron dependencies. |
| `@ziegel-app/sync-protocol` | Wire protocol v2 frame schemas, REST contracts, and conformance fixtures shared between Ziegel clients and `ziegel-sync`. |
| `@ziegel/editor` | Shared CodeMirror Markdown and Typst editors, highlight embed widgets, citation formatting, and Loro text bindings. |
| `@ziegel/ui` | Shared platform-agnostic UI helpers and form drafts. |
| `apps/desktop` | Electron main process (filesystem transactions, file watching, SQLite sync storage, projector, managed/external Nosco worker, connector server, local importers) and Svelte renderer. |
| `apps/mobile` | Expo/React Native host, native SQLite journaling, offline PDF pinning/caching, and Svelte WebView workspace. |

## Schema and contract versions

Each persisted or wire contract evolves independently:

| Contract | Current version | Location |
|---|---|---|
| Project format (`.ziegel/project.json`, `.ziegel/sources/*.json`) | `2` (`PROJECT_FORMAT_VERSION`) | `packages/shared/src/project-schema.ts` |
| CRDT application schema (`meta.appSchemaVersion`) | `2` (`APP_SCHEMA_VERSION`) | `packages/sync-core/src/schema.ts` |
| Sync wire protocol | `2` | `packages/sync-protocol` |
| Loro binary format | `1` | `packages/sync-protocol` |
| Desktop SQLite sync store (`PRAGMA user_version`) | `1` | `apps/desktop/src/main/sync/storage.ts` |
| Nosco JSON contract | `2` | `packages/shared/src/nosco-contract.ts` |

## Canonical attachment semantics

- Every `SourceItem` has a required `attachments: SourceAttachment[]` array (empty when a source has no files).
- Index `0` is the primary attachment; secondary attachment ordering is unspecified across sync replicas (sorted deterministically by CRDT `docId`). Attachment SHA-256 values and folded paths are unique per source, and SHA-256 serves as the immutable identity for highlights, search hits, and reader lookups.
- Adding a non-snapshot attachment (PDF or EPUB) to a snapshot-only source automatically promotes that attachment to index `0` (`appendAttachment`). Adding further attachments preserves the existing primary.
- The reader's currently open attachment is passed explicitly as a separate prop/parameter rather than mutating or faking `SourceItem.attachments`.
- In `MetaCrdtDoc`, attachments are stored in a mergeable `attachmentDocs` map plus an explicit `primaryAttachmentDocId` LWW register so concurrent additions and primary changes converge deterministically.

## Validation and serialization

- External metadata ingestion (BibTeX, RIS, CSL-JSON, Zotero, publisher metadata, HTML scraping) uses permissive parsers (`parseSourceAuthor`, `normalizeImportedReference`) and produces canonical domain values before persistence.
- Persistence boundaries share the canonical validators in `@ziegel/shared`: desktop `ProjectStore.load`, `SourceService.validateSource`, and `LocalSyncSession` ingestion enforce `assertValidProjectFileData` and `isValidSourceItem`; `ProjectProjector` validates sources it projects; and `projectMetadata` validates `isValidProjectMeta`, `isValidSourceItem`, and `isValidSourceHighlight` while quarantining malformed remote entries with warnings.
- `stripUndefined` recursively strips `undefined` properties from plain objects before writing to Loro containers, preventing Loro from encoding absent optional fields as `null`.
- Project and source metadata files (`.ziegel/project.json` and `.ziegel/sources/*.json`) are serialized with `canonicalJson`, which recursively sorts object keys and omits `undefined` values. Settings, sync journals, and cache files use standard JSON serialization.

## External tool integration (Nosco)

- `NoscoService` discovers capabilities via `nosco capabilities --format json` and runs all processing operations (`inspect`, `header`, `fulltext`, `parse-citation`) through the persistent `nosco serve` JSONL worker.
- Worker termination is classified after stderr drains (`close`): installations whose `serve` startup fails with an unrecognized `serve` subcommand fail with `schema-incompatible` and are cached as unavailable until invalidated or reconfigured; unexpected worker crashes fail with `parse-failed` and recover on the next request by spawning a fresh worker.
- Graceful degradation when Nosco or its models are missing remains supported.

## Pre-production compatibility policy

Until production launch, incompatible changes to internal persisted formats increment the relevant schema version, update all writers and readers together, and reject unsupported versions explicitly with an actionable error. No internal format migration or fallback readers are maintained pre-production; migration machinery will be introduced only once production user data exists.
