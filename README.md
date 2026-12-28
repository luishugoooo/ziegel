# Ziegel

**Ziegel** ([ˈt͡siːɡl̩]) is a unified workspace for your research projects. It combines citation management, note-taking and typesetting, linking them all together for a seamless academic workflow. The **Ziegel Connector** sends sources from your browser directly into your workspace. **Ziegel Sync** is an optional service that offers seamless synchronization and collaboration.


## Why Ziegel?
- **A unified experience**: All stages of your research work hand in hand. Read papers, take notes and write your document in one carefully designed workspace.
- **Performance**: Every part of Ziegel is designed with efficiency in mind, so it never gets in your way. With [nosco](https://github.com/luishugoooo/nosco/), bibliographic metadata extraction happens offline on your device before you even notice.
- **Ease of use**: Getting started takes minutes, with no external dependencies to install.
- **Git-friendly and offline-first**: Ziegel workspaces are self-contained directories using plain-text data storage. Just push! (to GitHub or your preferred VCS-hosting).
- **Agent-ready**: Ziegel does not (and never will) have integrated generative-AI features. However, your existing Agent (Claude, Codex, Antigravity, ...) can easily do any work within Ziegel workspace directories!


## Getting started

For Apple silicon Macs, download the DMG from the [latest desktop release](https://github.com/luishugoooo/ziegel/releases/latest) and drag Ziegel into Applications. Ziegel downloads updates in the background and installs them when you quit. You can also choose **Ziegel → Check for Updates**.

Maintainers can find signing and publishing instructions in [Desktop releases](docs/desktop-releases.md).

## Command line

Run `ziegel --help` for the command list or `ziegel sources add --help` for one action. From a source checkout, use `bun packages/cli/src/bin.ts` in place of `ziegel`. The CLI finds the nearest workspace or uses the active desktop workspace. Pass `--workspace <directory>` to target a specific one. Check `ziegel status` to see which workspace and mode were selected.

```sh
ziegel create study
cd study
ziegel sources add --pdf ../paper.pdf --title "Field Methods" --author "Ada Jones" --year 2026 --citekey jones2026
ziegel sources text jones2026 --page 2 --json
ziegel cite jones2026 --page 2 --format typst
```

Use a zero-based passage index from the text output with `ziegel highlights add jones2026 --passage 3 --comment "Key result"`. Paste the returned `![[hl:ID]]` on its own line in Markdown. PDF page numbers start at 1. Text extraction works before desktop indexing, while section outlines and extracted bibliographies require a Nosco index.

Edit Markdown and Typst directly. Use the CLI for PDFs, references and workspace metadata. Ziegel manages `.ziegel/` and `references.bib`. Run `ziegel init` to install the short workspace instructions for agents. Identifier and URL lookups with `sources lookup` or `sources add --lookup` use online providers.

For automation, `--json` writes results to stdout and errors to stderr. Exit codes are 0 for success, 1 for an operation that failed and 2 for invalid usage.

## What is Ziegel Sync?

Ziegel will always be free, local-first and never requires you to sign up for an account. Ziegel Sync is an optional service that enables online synchronization and collaboration for your workspaces. In particular, Sync offers:

- **Seamless synchronization:** Have your workspace available across all your devices.
- **Live collaboration:** Invite others to work on your workspaces. Guest collaborators do not need an active subscription.
- **Editing histories:** Go back to a previous version of your document or check what your collaborators did while you were away.
- **Support for the project:** Proceeds from subscriptions help me dedicate more time to the development and support of Ziegel.

### Git vs. Ziegel Sync

You can always use Git and GitHub to backup, manage and share your workspaces. Ziegel Sync is designed to be the easiest way to synchronize your work automatically and the best way to work together collaboratively on Ziegel workspaces. You can also use both together: Ziegel is designed to facilitate that workflow in case you need it!

## Issues & Security

Ziegel is currently **maintainer-only**: bug reports and feature ideas are welcome via GitHub Issues, while unsolicited pull requests are not accepted at this time.

For security vulnerabilities, see [SECURITY.md](SECURITY.md) or email `support@ziegel.app`.

## License & Trademark

Source code is licensed under the [Mozilla Public License 2.0](LICENSE). The Ziegel name, logo, and application icons are excluded and remain All Rights Reserved—see [TRADEMARK.md](TRADEMARK.md) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
