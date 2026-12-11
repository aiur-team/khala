# Releasing khala-cli

`packages/agent/npm/package.json` names the published package (`khala-cli`) and its
version. The Claude plugin version equals it, and the plugin launcher pins
`<name>@<version>`. `.github/workflows/release-npm.yml` publishes on a `v*` tag with npm
OIDC trusted publishing; there is no npm token. The step-by-step procedure is the
`release` skill (`.claude/skills/release/SKILL.md`): bump, `node
packages/agent/scripts/sync-release.mjs`, merge, tag `v<version>`, `gh release create`.

The main-branch CI check `plugin npm version published` verifies that the plugin's
pin exists on the public npm registry. It fails until the new version is published;
rerun it after publication. To check locally, run
`node packages/agent/scripts/sync-release.mjs --check-published`.

## One-time npm setup

npm configures a trusted publisher on an existing package, so the first version is
published once by hand:

```sh
npm login                                  # an npm account that will own khala-cli
git checkout main && git pull              # or the release branch before it merges
pnpm install --frozen-lockfile
cd packages/agent/npm
npm publish --access public                # prepublishOnly builds and tests first
```

Then on npmjs.com, open **khala-cli → Settings → Trusted Publisher**, choose GitHub
Actions and enter organization/user `aiur-team`, repository `khala`, workflow filename
`release-npm.yml` (no environment). Optionally set **Publishing access** to require 2FA and
disallow tokens. Check the setup without publishing:

```sh
gh workflow run release-npm.yml --repo aiur-team/khala -f channel=dry-run
```

The dry run fails if npm's OIDC exchange fails. Release the next version through the
workflow; the hand-published version needs no tag run (the workflow refuses a version that
is already on the registry).

## Renaming the package

Edit `name` in `packages/agent/npm/package.json`, run `node
packages/agent/scripts/sync-release.mjs`, and replace `khala-cli` in the install docs
(`packages/agent/README.md`, `packages/agent/npm/README.md`, `packages/agent/docs/`,
`docs/user-guide.md`, `apps/web/src/landing/public/AGENTS.md`). Tests fail while the plugin
pins disagree with `npm/package.json`.

## OpenCode plugin

`khala-opencode` is bundled from `packages/opencode-plugin/` and versioned with
`khala-cli` by `sync-release.mjs`. The same `release-npm.yml` builds/tests/packs
both packages and publishes the plugin with npm OIDC. Before U22 merges, the
operator must hand-publish a placeholder plugin version, configure its trusted
publisher for `aiur-team/khala` and `release-npm.yml`, and confirm the dry-run
workflow above. Until the package exists, the workflow skips plugin publication
with a warning. The installer uses MCP-only mode when the matching plugin
version is unavailable, so this prerequisite must be checked before shipping
plugin support. A registry lookup failure also skips publication; inspect the
workflow warning rather than treating the CLI publication as plugin success.

## Companion editor extension

`packages/companion-vscode` builds `khala-companion.vsix` with the `khala-cli` version, and
the package build bundles it into `khala-cli`, so `khala install companion` sideloads it with
no marketplace. On a stable release the `publish-companion` job also publishes it to the VS
Code Marketplace (`vsce publish`) and Open VSX (`ovsx publish`). Operator setup, once:

- Create the GitHub environment `editor-marketplaces` on `aiur-team/khala` with a required
  reviewer, so every marketplace publish waits for approval.
- Give the environment a deployment-branch rule that allows only tags matching `v*`, so
  no branch run can reach its secrets.
- Add two environment secrets, each scoped to the `khala` publisher only: `VSCE_PAT`, an
  Azure DevOps token with the Marketplace **Manage** scope, and `OVSX_PAT`, an Open VSX
  access token for the `khala` namespace. Give each the shortest expiry the service allows,
  at most 90 days, and record the expiry date here when you rotate it:
  - `VSCE_PAT` expires: not yet created
  - `OVSX_PAT` expires: not yet created
- Keep both tokens on the environment only. Do not also create them as repository
  secrets, which every workflow run could read without approval.
- Rotate a token before it expires: create the new one, replace the secret, then revoke
  the old one.

A missing secret skips that marketplace with a warning, so an interim release still
publishes `khala-cli`. The U37 stable release requires both.
