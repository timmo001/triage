---
name: triage-release
description: Version and release triage and its published libraries, @timmo001/effect-triage and @timmo001/effect-triage-client. Use when bumping versions, preparing or publishing a GitHub release, debugging the Release workflow, or setting up the npm and JSR packages with registries:setup.
license: Apache-2.0
compatibility: Requires mise, Bun and the GitHub CLI from the triage repository root.
---

# Releasing triage

One version covers the CLI and both libraries. A published, non-prerelease GitHub release runs `.github/workflows/release.yml`, which publishes `@timmo001/effect-triage` then `@timmo001/effect-triage-client` to npm and JSR through OIDC, with no tokens, and pushes the server image to `ghcr.io/timmo001/triage` tagged with the version, `major.minor` and `latest`, and the Home Assistant app's image, which runs as root, to `ghcr.io/timmo001/triage-app` the same way (each one manifest for amd64 and arm64, built on native runners and labelled for Home Assistant). It also attaches the Linux binary and the `triage-bin` package, and commits the release notes to `main` as `home-assistant/app/CHANGELOG.md`, which Home Assistant shows in the app's update dialog. That push uses the `RELEASE_COMMIT_TOKEN` secret, a fine-grained token from an admin with contents write access to this repository, since the Development ruleset blocks `GITHUB_TOKEN`. Prereleases publish nothing.

## Bump the version

The publish workflows fail unless the release tag exactly matches every manifest, with no `v` prefix. Set the same version in:

- `package.json` (the CLI reads `--version` from it)
- `packages/effect-triage/package.json` and `packages/effect-triage/jsr.json`
- `packages/client/package.json` and `packages/client/jsr.json`

Then run `mise run version:sync` to pin the client's `@timmo001/effect-triage` dependency and the Home Assistant app's `version` in `home-assistant/app/config.yaml` to it, and `bun install` to refresh `bun.lock`; CI installs with `--frozen-lockfile`. Run `mise run check`, `mise run test`, `mise run build` and `mise run build:packages` before committing.

Pick the next version from the latest release: a breaking change or a feature raises the minor, a fix the patch. A breaking release, one that makes people change their setup, is agreed with the maintainer first.

After the first release with the app image, check that the new `ghcr.io/timmo001/triage-app` package is public, as Home Assistant pulls it without credentials.

## Release notes

Write the notes with the `groundwork-release-notes` skill, from `git log <previous version>..<release commit>`. For triage:

- Anything that breaks a setup or a script, such as a renamed command, flag, environment variable, Home Assistant app option, HTTP API endpoint, MCP tool or library export, or when the server, hosts and workers have to be updated together, goes under `### Breaking` with how to update them.
- In `### Other changes`, group only what the sections above don't already explain by part: `**Server**:`, `**CLI**:`, `**Web UI**:`, `**Home Assistant app**:`, `**MCP server**:`, `**OpenCode plugin**:`, `**Libraries**:` and `**Docs**:`. Leave out a part with nothing left to say.
- Link new features to their page on [triage.timmo.dev](https://triage.timmo.dev).

## Registries

Every package in `packages/` needs an npm package that trusts `release.yml` and a JSR package linked to the repository before its first release. `mise run registries:setup` does both and skips what's already done. The user runs it by hand: it needs `npm login`, 2FA prompts and a short-lived JSR token with full access in `JSR_TOKEN`, deleted afterwards. Run it again whenever a package is added.

## Packaging

Linux binaries and Arch packages aren't set up yet. When they are, copy them from ha-bridge's `.scripts/linux/` and release jobs, and install only published packages from the signed `timmo` pacman repository, never a local build.
