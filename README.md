# Ziegel

**Ziegel** ([ˈt͡siːɡl̩]) is a unified workspace for your research projects. It combines citation management, note-taking and typesetting, linking them all together for a seamless academic workflow. The **Ziegel Connector** sends sources from your browser directly into your workspace. **Ziegel Sync** is an optional service that offers seamless synchronization and collaboration.


## Why Ziegel?
- **A unified experience**: All stages of your research work hand in hand. Read papers, take notes and write your document in one carefully designed workspace.
- **Performance**: Every part of Ziegel is designed with efficiency in mind, so it never gets in your way. With [nosco](https://github.com/luishugoooo/nosco/), bibliographic metadata extraction happens offline on your device before you even notice.
- **Ease of use**: Getting started takes minutes, with no external dependencies to install.
- **Git-friendly and offline-first**: Ziegel projects are self-contained directories using plain-text data storage. Just push! (to GitHub or your preferred VCS-hosting).
- **Agent-ready**: Ziegel does not (and never will) have integrated generative-AI features. However, your existing Agent (Claude, Codex, Antigravity, ...) can easily do any work within Ziegel project directories!


## Getting started

TODO

## Package and install the desktop app

From the repository root, run `bun run package:desktop --install` to package and install Ziegel on the current machine. On macOS, this copies the app into `/Applications` and can be combined with `--ad-hoc` for local signing. On Debian-based Linux, it installs the native `.deb` with APT and may prompt for `sudo`. On Windows, it runs the NSIS installer silently.

## Rebuild the Firefox extension

The Firefox release was built on Debian 13 (x86-64) with Bun 1.4.4. Install that version with `npm install -g bun@1.4.4` or follow the [Bun installation guide](https://bun.com/docs/installation) for a specific version.

From the extracted source bundle or the repository root, run:

```sh
bun install --filter @ziegel/extension --frozen-lockfile --ignore-scripts
bun run build:extension:firefox
```

The build writes the extension files to `apps/extension/dist/firefox/`.

From a Git checkout, `bun run package:extension:firefox:source` packages the source at `HEAD`. It writes `ziegel-connector-<version>-firefox-source.zip` under `release/ziegel-connector-<version>/`.

## What is Ziegel Sync?

Ziegel will always be free, local-first and never requires you to sign up for an account. Ziegel Sync is an optional service that enables online synchronization and collaboration for your projects. In particular, Sync offers:

- **Seamless synchronization:** Have your workspace available across all your devices.
- **Live collaboration:** Invite others to work on your projects. Guest collaborators do not need an active subscription.
- **Editing histories:** Go back to a previous version of your document or check what your collaborators did while you were away.
- **Support for the project:** Proceeds from subscriptions help me dedicate more time to the development and support of Ziegel.

### Git vs. Ziegel Sync

You can always use Git and GitHub to backup, manage and share your projects. Ziegel Sync is designed to be the easiest way to synchronize your work automatically and the best way to work together collaboratively on Ziegel projects. You can also use both together: Ziegel is designed to facilitate that workflow in case you need it!
