export const PROJECT_AGENTS_MD_HEADING = '# Ziegel Research Project';

export const PROJECT_AGENTS_MD = `${PROJECT_AGENTS_MD_HEADING}

This folder is a Ziegel research project (\`sources/\`, \`notes/\`, \`typst/\`, \`references.bib\`, and internal metadata in \`.ziegel/\`).

Use the \`ziegel\` CLI to inspect and modify project data:

- Run \`ziegel --help\` and \`ziegel <command> --help\` for available commands and flags.
- Pass \`--json\` for structured, machine-readable output.
- Do **not** edit \`.ziegel/*.json\` or \`references.bib\` directly. The CLI routes changes through a running Ziegel desktop app automatically (or writes atomically when closed) so edits never drift or conflict.
`;
