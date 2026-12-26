# Desktop releases

Pushing a stable tag such as `v0.1.0` runs [Release desktop](../.github/workflows/release.yml).
The workflow builds for Apple silicon, signs and notarizes Ziegel and its disk
image, verifies the package and publishes a GitHub Release. Separate fresh
macOS runners verify the app from the DMG and the update ZIP without signing
credentials. Both checks must pass before publication. A separate publish
job has write access to the repository. It receives only the release files.

## Configure Apple credentials

Use the [release environment](https://github.com/luishugoooo/ziegel/settings/environments)
in GitHub. Restrict deployments to tags matching `v*.*.*`. Anyone who can push
a matching tag can run workflows with these credentials, so limit tag creation
to trusted maintainers.

| Environment secret | Value |
| --- | --- |
| `CSC_LINK` | Single-line Base64 of a Developer ID Application certificate and its private key exported together as a password-protected `.p12` |
| `CSC_KEY_PASSWORD` | Password chosen when exporting the `.p12` |
| `APPLE_API_KEY_BASE64` | Single-line Base64 of the App Store Connect team API private key (`.p8`) |
| `APPLE_API_KEY_ID` | Key ID from the Team Keys list |
| `APPLE_API_ISSUER` | Issuer ID (UUID) from the Team Keys page |

On the Mac that owns the signing key, open Keychain Access → login → My Certificates.
Expand **Developer ID Application** and confirm the private key is present before
exporting the identity. If necessary, [create a Developer ID Application certificate](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/)
with a [signing request](https://developer.apple.com/help/account/certificates/create-a-certificate-signing-request/)
from that Mac.

In [App Store Connect](https://appstoreconnect.apple.com/access/integrations/api),
select Users and Access → Integrations → App Store Connect API → Team Keys.
Use a dedicated key for the same team with the App Manager role described in
[Electron’s notarization guide](https://github.com/electron/notarize#usage-with-app-store-connect-api-key).
Keep the original files in secure storage. Apple offers the private key download once.

To copy either file as one line on macOS, substitute its path below. Paste
directly into the GitHub environment secret, then clear the clipboard with
`pbcopy < /dev/null`.

```sh
base64 -i ~/Downloads/Ziegel.p12 | tr -d '\n' | pbcopy
```

## Verify signing without publishing

Push the reviewed branch first, then tag its commit as `v<desktop version>-dry-run.<number>`.
For example, with desktop version `0.1.0` run the following once. Increment
the final number for another run with a different commit.

```sh
git tag -a v0.1.0-dry-run.1 -m "Verify macOS distribution"
git push origin refs/tags/v0.1.0-dry-run.1
```

This submits real builds to Apple and leaves a public Git tag. The workflow
keeps the signed Actions artifacts for one day and skips the GitHub Release
job. On the [run page](https://github.com/luishugoooo/ziegel/actions), confirm
the build and both verification jobs passed and publication was skipped.
The checks cover the Developer ID signature, stapled tickets, architecture,
version and Gatekeeper assessment. They do not launch the app or test an
upgrade from an earlier installation.

## Publish a version

1. Set a higher stable `version` in [the desktop package](../apps/desktop/package.json),
   run `bun install` to refresh the lockfile and commit both changes.
2. On the reviewed commit, create and push the matching tag. For example, for
   version `0.1.0` run `git tag v0.1.0` and `git push origin v0.1.0`.
3. Check the [workflow](https://github.com/luishugoooo/ziegel/actions/workflows/release.yml)
   and the [published release](https://github.com/luishugoooo/ziegel/releases/latest).
   Keep the DMG, ZIP, ZIP blockmap, `latest-mac.yml`, proofreader archives and
   checksums together. Keep the latest stable release pointed at a desktop build.
4. For a live update test, install the previous official DMG in Applications.
   Open Ziegel → Check for Updates, wait until the update is ready, quit normally,
   reopen Ziegel and verify the version in About. The first release requires a
   manual install.

Official builds check GitHub after 30 seconds and every six hours. They download
updates in the background. macOS verifies and stages the signed app before it
installs on quit. Local and ad-hoc builds have no update feed.

## Add a platform

Add a build job that uploads verified assets under a distinct `release-*` artifact
name and add that job to `publish.needs`. Enable the platform in the desktop
update startup code after verifying its installer and shutdown behavior. Generate
one manifest per update channel and platform. For Intel Mac support, package
both Mac architectures together so they share a single `latest-mac.yml`.
