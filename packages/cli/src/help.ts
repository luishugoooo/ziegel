import { CliError } from './types';
export const CLI_VERSION = '0.1.0';

export const ROOT_HELP = `ziegel — CLI for Ziegel academic research workspaces

Usage:
  ziegel <command> [subcommand] [options]

Global Options:
  --workspace <path>        Workspace folder (or ZIEGEL_WORKSPACE, nearest workspace, active desktop workspace)
  --json                  Output structured JSON
  --standalone            Operate directly on disk (refuses if workspace is open in Ziegel unless --force)
  --force                 Override conflict safety checks
  --bridge-url <url>      Override desktop bridge URL (or ZIEGEL_BRIDGE_URL)
  --bridge-token <token>  Override desktop bridge token (or ZIEGEL_BRIDGE_TOKEN)
  -h, --help              Show help for a command
  -V, --version           Show version

Commands:
  create <directory>      Create a research workspace
  status                  Show workspace info, active mode (bridge|standalone), and counts
  sources                 Add, import, inspect, update, tag and delete sources. Read PDFs with sources text
  highlights              List, add (with PDF bbox anchoring), update, and delete highlights
  smart-collections       List, create, update, delete, and evaluate smart filters
  collections             Manage source or note collections
  tags                    List, rename or delete tags across the library
  cite <source>           Get Markdown, Typst, BibTeX or Ziegel links
  notes                   List, read, create, and append Markdown notes
  search                  Search across sources, highlights, notes, and PDFs
  bib                     Print or regenerate references.bib
  init                    Write or update minimal AGENTS.md in the workspace (alias: agents-md)

Examples:
  ziegel search "working memory" --json
  ziegel sources text smith2024 --section Results --limit 5
  ziegel highlights add smith2024 --passage 3 --comment "Key result"
  ziegel cite smith2024 --page 2 --format typst

Use a citekey, @citekey, source ID or unique metadata query for <source>.
Edit Markdown and Typst directly. Cite with [@key] or @key and embed a
highlight on its own Markdown line with ![[hl:ID]].
Run "ziegel <command> [subcommand] --help" for details. With --json, read
success from stdout and errors from stderr (exit 2 for usage, 1 for failure).
`;

const COMMAND_HELP: Record<string, string> = {
  create: `ziegel create <directory> [--name <workspace name>]
Create a local Ziegel workspace with notes/, sources/, typst/ and AGENTS.md.
Existing workspace metadata, references.bib and custom AGENTS.md are protected.
`,
  cite: `ziegel cite <source> [--page <physical page> | --highlight <id>] [--format markdown|typst|link|bibtex]
Return a ready-to-paste citation. Uses PDF page labels when available.
  ziegel cite smith2024 --page 2               [@smith2024, p. 2]
  ziegel cite smith2024 --page 2 -f typst      @smith2024[p. 2]
`,
  tags: `ziegel tags — Manage library tags
  ziegel tags list
  ziegel tags rename <old> <new>
  ziegel tags delete <tag>
To edit selected sources, use ziegel sources tag --help.
`,
  'tags list': `ziegel tags list — List tags and source counts.
`,
  'tags rename': `ziegel tags rename <old> <new> — Rename a tag on every source and in saved rules.
`,
  'tags delete': `ziegel tags delete <tag> — Remove a tag from all sources. Saved rules are kept.
`,
  status: `ziegel status — Show workspace status, active mode, and counts

Usage:
  ziegel status [options]

Reports whether the CLI is connected to a running Ziegel desktop app (bridge)
or reading/writing the workspace folder directly (standalone).
`,
  init: `ziegel init (alias: agents-md) — Write minimal workspace AGENTS.md

Usage:
  ziegel init [--stdout] [--force]

Options:
  --stdout                Print the template without writing AGENTS.md
  --force                 Overwrite an existing custom AGENTS.md
`,
  'agents-md': `ziegel agents-md — Alias for "ziegel init"

Usage:
  ziegel agents-md [--stdout] [--force]
`,
  sources: `ziegel sources — Inspect and manage workspace sources

Subcommands:
  list                    List sources with optional filters
  lookup <identifier>     Preview bibliographic metadata without saving
  add                     Create a source from metadata, --lookup or --pdf
  import <file>           Import a PDF, BibTeX, RIS or CSL-JSON file
  attach <source> <pdf>   Copy a local PDF to an existing source
  delete <source> --yes   Delete a source, its highlights and unshared files
  show <source>           Show full metadata, tags, collections, attachment, and highlights
  text <source>           Read PDF passages by page, section or query
  outline <source>        Browse indexed section headings and pages
  references <source>     Read the indexed bibliography of a paper
  read / unread           Mark selected sources read or unread in bulk
  tag [sources...]        Add or remove tags on one or more sources
  update <source>         Update metadata, read status, collections, or tags

Run "ziegel sources <subcommand> --help" for flags.
`,
  'sources lookup': `ziegel sources lookup <DOI|arXiv ID|ISBN|PMID|URL|BibTeX>
Preview metadata without changing a workspace. Uses online providers for identifiers and URLs.
Save with ziegel sources add --lookup <identifier>.
`,
  'sources add': `ziegel sources add [--title <title>] [--lookup <identifier or URL>] [--author "First Last"] [--year <year>] [--type <type>]
  [--citekey <key>] [--tag <tag>] [--collection <name|id>] [--pdf <path>]
Use --lookup for online metadata. Explicit fields override the result.
Repeat --author, --tag and --collection. A PDF filename can supply a missing
title. Omit --citekey to generate one. For more metadata see sources update --help.
  ziegel sources add --title "Field Methods" --author "Ada Jones" --type book --year 2026
`,
  'sources import': `ziegel sources import <file.pdf|file.bib|file.ris|file.json> [--tag <tag>] [--collection <name|id>]
Import reference metadata from BibTeX, RIS or CSL-JSON, or copy a local PDF.
File paths inside reference records are ignored. Duplicate keys stop the batch.
For a PDF with explicit metadata use ziegel sources add --pdf <path> --title <title>.
`,
  'sources attach': `ziegel sources attach <source> <file.pdf> — Copy a PDF into the workspace.
`,
  'sources delete': `ziegel sources delete <exact-id|citekey> --yes
Removes the source, highlights and unshared attachments. Notes remain.
`,
  'sources outline': `ziegel sources outline <source> [--attachment <file>] [--offset N] [--limit N]
List top-level sections with nested headings from the desktop Nosco index.
`,
  'sources references': `ziegel sources references <source> [--attachment <file>] [--offset N] [--limit N]
Show references extracted by Nosco from the PDF, including identifiers in --json.
`,
  'sources list': `ziegel sources list — List sources in the workspace

Usage:
  ziegel sources list [options]

Options:
  --limit N --offset N    Return a window of matches (zero-based offset)
  --year <year>           Exact year
  --type <type>           Exact source type
  --attachment <kind>     pdf, epub, snapshot or none
  --tag <tag>             Filter by tag (repeatable, AND)
  --collection <c>        Filter by collection ID or name
  --smart-collection <f>  Filter by saved smart collection ID or name
  --read                  Only sources marked as read
  --unread                Only sources marked as unread
  -q, --query <text>      Filter by title, author, citekey, abstract, venue, or tag
`,
  'sources show': `ziegel sources show — Show details of a single source

Usage:
  ziegel sources show <id|citekey|query>
`,
  'sources text': `ziegel sources text — Read PDF text using Nosco, falling back to PDF.js

Usage:
  ziegel sources text <id|citekey|query> [options]

Options:
  --attachment <file>     Select by workspace path, filename or hash prefix (6+ chars)
  --raw                   Read the PDF directly, bypassing Nosco
  --passage <index>       Read one zero-based passage (also accepted by highlights add)
  --offset <n>            Skip n matching passages
  --section <text>        Filter passages whose section heading contains text
  --page <n>              Physical PDF page, starting at 1 (passage indices start at 0)
  -q, --query <text>      Filter passages containing text (case-insensitive)
  --limit <n>             Maximum number of passages to return
`,
  'sources read': `ziegel sources read [sources...] [--ids keys] [--query text] [--tag tag] [--collection name] [--smart-collection name]
Mark the intersection of the selected sources and filters read.
`,
  'sources unread': `ziegel sources unread [sources...] [--ids keys] [--query text] [--tag tag] [--collection name] [--smart-collection name]
Mark the intersection of the selected sources and filters unread.
`,
  'sources tag': `ziegel sources tag — Add or remove tags on one or more sources

Usage:
  ziegel sources tag [source...] --add <tag> [--remove <tag>] [options]

Target Selection (at least one):
  [source...]             One or more source IDs, citekeys, or unique queries
  --ids <id1,id2,...>     Comma-separated source IDs or citekeys (repeatable)
  -q, --query <text>      Apply to all sources matching query
  --collection <c>        Filter matched sources by collection ID or name
  --tag <tag>             Filter matched sources by existing tag
  --smart-collection <c>  Restrict to a saved filter

Tag Mutations:
  --add <tag>             Add tag (repeatable)
  --remove <tag>          Remove tag (repeatable)
`,
  'sources update': `ziegel sources update — Update a source's fields or status

Usage:
  ziegel sources update <id|citekey|query> [options]

Options:
  --author <name>         Replace author list (repeatable, First Last or Last, First)
  --editor / --translator Replace editor or translator list (repeatable)
  --title <text>          Update title
  --year <year>           Update publication year
  --venue <text>          Update journal / conference venue
  --publisher <text>      Update publisher
  --type <type>           Update source type (article, inproceedings, book, preprint, ...)
  --citekey <key>         Rename key in sources, Markdown and Typst
  --doi <doi>             Update DOI
  --url <url>             Update URL
  --abstract <text>       Update abstract
  Other metadata flags: --volume --issue --pages --isbn --issn --arxiv --pmid
  --pmcid --openalex --date --accessed --edition --place --series --language
  --number --source-version. Pass an empty string to clear an optional field.
  --read                  Mark source as read
  --unread                Mark source as unread
  --add-collection <c>    Add to collection (alias --collection, repeatable)
  --remove-collection <c> Remove from collection ID or name (repeatable)
  --add-tag <tag>         Add tag (alias --tag, repeatable)
  --remove-tag <tag>      Remove tag (repeatable)
`,
  highlights: `ziegel highlights — Inspect and annotate highlights on sources

Subcommands:
  list [source]           List highlights across the library or on a source
  show <id>               Show a highlight, live embed and notes using it
  add <source>            Add a highlight (anchor by PDF passage index or exact quote)
  update <source> <id>    Update highlight text, color, comment, or section
  delete <source> <id>    Delete a highlight

Run "ziegel highlights <subcommand> --help" for flags.
`,
  'highlights show': `ziegel highlights show <highlightId> — Show a highlight, embed and note paths.
`,
  'highlights list': `ziegel highlights list — List highlights on a source

Usage:
  ziegel highlights list [source] [--page N] [--color <color>] [--query <text>] [--limit N] [--offset N]
`,
  'highlights add': `ziegel highlights add — Add a highlight to a source

Usage:
  ziegel highlights add <source> (--text "<passage>" | --passage <index>) [options]

Options:
  --text <passage>        Exact quote in one passage
  --passage <index>       Index from sources text. Omit --text for the whole passage
  --attachment <file>     Path, name or hash prefix from sources show
  --raw                   Use the same direct PDF reading as sources text --raw
  --page <n>              Require a match on this physical page (1-based)
  --color <color>         amber (default), ziegel, sage, slate (aliases: yellow, red, green, blue)
  --comment <text>        Optional annotation/comment (alias: --annotation)
  --section <name>        Optional section heading override (auto-detected from Nosco cache)
  --rect <x,y,w,h>        Explicit normalized 0..1 rect (repeatable, needs --page and --text)

Use the returned embed on its own Markdown line, e.g. ![[hl:ID]].
Partial passage rectangles are approximate. Ambiguous or unlocated quotes fail.
`,
  'highlights update': `ziegel highlights update — Update an existing highlight

Usage:
  ziegel highlights update <source> <highlightId> [options]

Options:
  --text <passage>        Replace highlighted text
  --comment <text>        Set annotation/comment (alias: --annotation)
  --clear-comment         Remove annotation/comment
  --color <color>         amber, ziegel, sage, slate (aliases: yellow, red, green, blue)
  --section <name>        Update section heading
`,
  'highlights delete': `ziegel highlights delete — Delete a highlight

Usage:
  ziegel highlights delete <source> <highlightId>
`,
  'smart-collections': `ziegel smart-collections — Manage saved smart filters

Subcommands:
  list                    List all saved smart collections
  create <name>           Create a new smart collection
  update <id|name>        Update an existing smart collection
  delete <id|name>        Delete a smart collection
  eval <id|name>          Evaluate a smart collection and list matching sources

Run "ziegel smart-collections <subcommand> --help" for flags.
`,
  'smart-collections list': `ziegel smart-collections list — List saved smart collections

Usage:
  ziegel smart-collections list
`,
  'smart-collections create': `ziegel smart-collections create — Create a smart collection

Usage:
  ziegel smart-collections create "<name>" [options]

Options:
  --match <all|any>       Rule matching mode (default: all)
  -q, --query <text>      Free-text query filter
  --collection <c>        Scope to a collection ID or name
  --tag <tag>             Require tag (repeatable)
  --not-tag <tag>         Exclude tag (repeatable)
  --type <type>           Require source type (repeatable)
  --year <year>           Exact publication year
  --year-after <year>     Year after (exclusive)
  --year-before <year>    Year before (exclusive)
  --read                  Require read status
  --unread                Require unread status
  --has-attachment        Require any attachment
  --no-attachment         Require no attachment
  --attachment <kind>     Require attachment kind (pdf, epub, snapshot)
  --rule <field:op:val>   Explicit LibraryFilter rule (repeatable, e.g. venue:contains:CHI)
`,
  'smart-collections update': `ziegel smart-collections update — Update an existing smart collection

Usage:
  ziegel smart-collections update <id|name> [--name "<new>"] [filter options...]

See smart-collections create --help for filter flags. Rule flags replace all rules.
Use --clear-rules to remove rules, --query "" or --collection "" to clear a scope.
`,
  'smart-collections delete': `ziegel smart-collections delete — Delete a smart collection

Usage:
  ziegel smart-collections delete <id|name>
`,
  'smart-collections eval': `ziegel smart-collections eval — List sources matching a smart collection

Usage:
  ziegel smart-collections eval <id|name>
`,
  collections: `ziegel collections — Manage source collections

Subcommands:
  list                    List all source collections
  create <name>           Create a source collection [--parent <id|name>]
  add / remove            File sources or an existing note in a collection
  update <collection>     Rename with --name or move with --parent / --root
  delete <collection>     Keep items and reparent child collections
Add --notes to any subcommand to manage the separate note collection tree.
`,
  'collections list': `ziegel collections list — List source collections

Usage:
  ziegel collections list [--notes]
`,
  'collections create': `ziegel collections create — Create a source collection

Usage:
  ziegel collections create "<name>" [--parent <id|name>] [--notes]
`,
  'collections add': `ziegel collections add <collection> <source...> | <note> --notes
  ziegel collections add Methods smith2024 lee2023
  ziegel collections add Drafts notes/ideas.md --notes
`,
  'collections remove': `ziegel collections remove <collection> <source...> | <note> --notes
Remove membership without deleting any files.
`,
  'collections update': `ziegel collections update <id|name> [--name <new name>] [--parent <id|name> | --root] [--notes]
`,
  'collections delete': `ziegel collections delete <id|name> [--notes] — Keeps sources and notes.
`,
  notes: `ziegel notes — Read and edit workspace Markdown notes

Subcommands:
  list                    List Markdown notes in notes/
  read <note>             Read a note's Markdown contents
  create <path>           Create a new note (optionally from a source or embedding highlights)
  append <note>           Append Markdown text and/or live highlight embeds to a note
`,
  'notes list': `ziegel notes list — List notes in the workspace

Usage:
  ziegel notes list [--collection <name>] [--query <path or title>] [--limit N] [--offset N]
`,
  'notes read': `ziegel notes read — Read a note's Markdown contents

Usage:
  ziegel notes read <path|name|title>
`,
  'notes create': `ziegel notes create — Create a new Markdown note

Usage:
  ziegel notes create <path> [options]

Options:
  --title <text>          Heading for the new note
  --content <markdown>    Body content
  --from-source <source>  Initialize with a heading and [@citekey] citation
  --include-highlights    When used with --from-source, embed all source highlights
  --embed-highlight <id>  Embed live highlight card ![[hl:<id>]] (repeatable)
  --collection <c>        Assign to note collection ID or name
`,
  'notes append': `ziegel notes append — Append content or highlight embeds to a note

Usage:
  ziegel notes append <path|name|title> [options]

Options:
  --content <markdown>    Markdown text to append
  --embed-highlight <id>  Append live highlight embed ![[hl:<id>]] (repeatable)
`,
  search: `ziegel search — Search across sources, highlights, notes, and PDF text

Usage:
  ziegel search <query> [options]

Options:
  --zone <zone>           Filter zone: abstract, body, caption, highlight, note, reference (repeatable)
  --limit <n>             Maximum per result group (default: 20)
  --offset <n>            Skip n results per group
  --source <source>       Search one source and its PDFs and highlights
  --collection <name>     Scope to a source collection
  --smart-collection <c>  Scope to a saved filter
  --tag <tag>             Scope to tagged sources (repeatable)
  --cached-only           Skip direct PDF extraction for unindexed files
Source filters exclude notes. Search ranks partial matches too. Use sources
text <citekey> --query <phrase> to verify the exact passage.
`,
  bib: `ziegel bib — Print or regenerate references.bib

Usage:
  ziegel bib [--write] [--format bibtex|ris|csl-json] [--source <source> ...]

Options:
  --source <source>       Limit export to selected sources (repeatable)
  --write                 Regenerate and write references.bib on disk (or via bridge)
`,
};

export function getHelpText(command?: string, subcommand?: string): string {
  if (!command) return ROOT_HELP;
  const key = subcommand ? `${command} ${subcommand}` : command;
  if (!Object.hasOwn(COMMAND_HELP, key))
    throw new CliError(
      'Unknown command: ' +
        key +
        '. Run "ziegel ' +
        (subcommand ? `${command} ` : '') +
        '--help".',
      2,
      'UNKNOWN_COMMAND',
    );
  return COMMAND_HELP[key];
}
