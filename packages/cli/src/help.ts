export const CLI_VERSION = '0.1.0';

export const ROOT_HELP = `ziegel — CLI for Ziegel academic research projects

Usage:
  ziegel <command> [subcommand] [options]

Global Options:
  --project <path>        Project directory (default: nearest ancestor with .ziegel/project.json)
  --json                  Output structured JSON
  --standalone            Operate directly on disk (refuses if project is open in Ziegel unless --force)
  --force                 Override conflict safety checks
  --bridge-url <url>      Override desktop bridge URL (or ZIEGEL_BRIDGE_URL)
  --bridge-token <token>  Override desktop bridge token (or ZIEGEL_BRIDGE_TOKEN)
  -h, --help              Show help for a command
  -V, --version           Show version

Commands:
  status                  Show project info, active mode (bridge|standalone), and counts
  sources                 List, inspect, read PDF text, tag, and update sources
  highlights              List, add (with PDF bbox anchoring), update, and delete highlights
  smart-collections       List, create, update, delete, and evaluate smart filters
  collections             List and create source collections
  notes                   List, read, create, and append Markdown notes
  search                  Search across sources, highlights, notes, and cached PDF passages
  bib                     Print or regenerate references.bib
  init                    Write or update minimal AGENTS.md in the project (alias: agents-md)

Run "ziegel <command> --help" for command details.
`;

const COMMAND_HELP: Record<string, string> = {
  status: `ziegel status — Show project status, active mode, and counts

Usage:
  ziegel status [options]

Reports whether the CLI is connected to a running Ziegel desktop app (bridge)
or reading/writing the project folder directly (standalone).
`,
  init: `ziegel init (alias: agents-md) — Write minimal project AGENTS.md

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
  sources: `ziegel sources — Inspect and manage project sources

Subcommands:
  list                    List sources with optional filters
  show <source>           Show full metadata, tags, collections, attachment, and highlights
  text <source>           Read structured sections/paragraphs from cached Nosco PDF index
  tag [sources...]        Add or remove tags on one or more sources
  update <source>         Update metadata, read status, collections, or tags

Run "ziegel sources <subcommand> --help" for flags.
`,
  'sources list': `ziegel sources list — List sources in the project

Usage:
  ziegel sources list [options]

Options:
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
  'sources text': `ziegel sources text — Read structured PDF text from Nosco cache

Usage:
  ziegel sources text <id|citekey|query> [options]

Options:
  --section <text>        Filter passages whose section heading contains text
  --page <n>              Filter passages on 1-indexed PDF page n
  -q, --query <text>      Filter passages containing text (case-insensitive)
  --limit <n>             Maximum number of passages to return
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

Tag Mutations:
  --add <tag>             Add tag (repeatable)
  --remove <tag>          Remove tag (repeatable)
`,
  'sources update': `ziegel sources update — Update a source's fields or status

Usage:
  ziegel sources update <id|citekey|query> [options]

Options:
  --title <text>          Update title
  --year <year>           Update publication year
  --venue <text>          Update journal / conference venue
  --publisher <text>      Update publisher
  --type <type>           Update source type (article, inproceedings, book, preprint, ...)
  --citekey <key>         Update citation key
  --doi <doi>             Update DOI
  --url <url>             Update URL
  --abstract <text>       Update abstract
  --read                  Mark source as read
  --unread                Mark source as unread
  --add-collection <c>    Add to collection ID or name (repeatable)
  --remove-collection <c> Remove from collection ID or name (repeatable)
  --add-tag <tag>         Add tag (repeatable)
  --remove-tag <tag>      Remove tag (repeatable)
`,
  highlights: `ziegel highlights — Inspect and annotate highlights on sources

Subcommands:
  list <source>           List highlights on a source in reading order
  add <source>            Add a highlight (auto-anchors PDF bounding boxes from Nosco cache)
  update <source> <id>    Update highlight text, color, comment, or section
  delete <source> <id>    Delete a highlight

Run "ziegel highlights <subcommand> --help" for flags.
`,
  'highlights list': `ziegel highlights list — List highlights on a source

Usage:
  ziegel highlights list <id|citekey|query> [--page <n>] [--color <color>]
`,
  'highlights add': `ziegel highlights add — Add a highlight to a source

Usage:
  ziegel highlights add <id|citekey|query> --text "<passage>" [options]

Options:
  --text <passage>        Highlighted passage text (required)
  --page <n>              1-indexed PDF page hint/override
  --color <color>         amber (default), ziegel, sage, slate (aliases: yellow, red, green, blue)
  --comment <text>        Optional annotation/comment (alias: --annotation)
  --section <name>        Optional section heading override (auto-detected from Nosco cache)
  --rect <x,y,w,h>        Explicit normalized 0..1 rect (repeatable; skips bbox lookup)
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

Passing any rule/query/collection option updates those fields on the filter.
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
`,
  'collections list': `ziegel collections list — List source collections

Usage:
  ziegel collections list
`,
  'collections create': `ziegel collections create — Create a source collection

Usage:
  ziegel collections create "<name>" [--parent <id|name>]
`,
  notes: `ziegel notes — Read and edit project Markdown notes

Subcommands:
  list                    List Markdown notes in notes/
  read <note>             Read a note's Markdown contents
  create <path>           Create a new note (optionally from a source or embedding highlights)
  append <note>           Append Markdown text and/or live highlight embeds to a note
`,
  'notes list': `ziegel notes list — List notes in the project

Usage:
  ziegel notes list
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
  --from-source <source>  Initialize note from a source (heading + citation)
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
  --limit <n>             Maximum number of results (default: 20)
`,
  bib: `ziegel bib — Print or regenerate references.bib

Usage:
  ziegel bib [--write]

Options:
  --write                 Regenerate and write references.bib on disk (or via bridge)
`,
};

export function getHelpText(command?: string, subcommand?: string): string {
  if (!command) return ROOT_HELP;
  if (subcommand) {
    const key = `${command} ${subcommand}`;
    if (COMMAND_HELP[key]) return COMMAND_HELP[key];
  }
  return COMMAND_HELP[command] ?? ROOT_HELP;
}
