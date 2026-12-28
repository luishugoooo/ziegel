export const WORKSPACE_AGENTS_MD_HEADING = '# Ziegel Research Workspace';

export const WORKSPACE_AGENTS_MD = `${WORKSPACE_AGENTS_MD_HEADING}

Use the \`ziegel\` CLI for notes, sources, highlights, collections, and PDFs (faster and preserves more structure than \`pdftotext\`) so Ziegel Desktop stays in sync (\`--help\`, \`--json\`).
You may edit \`typst/\` files directly (Ziegel Desktop watches \`typst/\`). Never edit \`.ziegel/\` or \`references.bib\`.
`;

// Only refresh files that still match an unmodified generated template.
export const LEGACY_WORKSPACE_AGENTS_MD = `${WORKSPACE_AGENTS_MD_HEADING}

This folder is a Ziegel research workspace (\`sources/\`, \`notes/\`, \`typst/\`, \`references.bib\`, and internal metadata in \`.ziegel/\`).

Use the \`ziegel\` CLI to inspect and modify workspace data:

- Run \`ziegel --help\` and \`ziegel <command> --help\` for available commands and flags.
- Pass \`--json\` for structured, machine-readable output.
- Do **not** edit \`.ziegel/*.json\` or \`references.bib\` directly. The CLI routes changes through a running Ziegel desktop app automatically (or writes atomically when closed) so edits never drift or conflict.
`;

const PREVIOUS_WORKSPACE_AGENTS_MD = `${WORKSPACE_AGENTS_MD_HEADING}

Edit plain text (Markdown, Typst) directly. Never edit \`.ziegel/\` or \`references.bib\`.
Prefer \`ziegel\` for PDFs and workspace data. It's faster and preserves more structure than \`pdftotext\`. Use \`--help\` and \`--json\`.
`;

const MANAGED_WORKSPACE_AGENTS_MD_TEMPLATES = [
  WORKSPACE_AGENTS_MD,
  PREVIOUS_WORKSPACE_AGENTS_MD,
  LEGACY_WORKSPACE_AGENTS_MD,
].map((template) => template.trim());

export function isManagedWorkspaceAgentsMd(content: string): boolean {
  const normalized = content.replaceAll('\r\n', '\n').trim();
  return MANAGED_WORKSPACE_AGENTS_MD_TEMPLATES.includes(normalized);
}
