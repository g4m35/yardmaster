# Releasing Yardmaster

Every release is a GitHub release. Yardmaster is not on the npm registry: people with Node install the npm package tarball attached to the release, so nobody needs an npm account and npm's two-factor rules don't apply.

| Channel | Who it's for | Install |
|---|---|---|
| **Standalone binary** (`install.sh`) | Anyone on macOS (Apple Silicon) or Linux (x64, arm64), no Node required | `curl -fsSL https://raw.githubusercontent.com/g4m35/yardmaster/main/install.sh \| sh` |
| **npm package from the GitHub release** | People who already have Node 22.16+ (most Claude Code / Codex users), including Intel Macs | `npm install -g https://github.com/g4m35/yardmaster/releases/latest/download/yardmaster.tgz` |
| **Source from GitHub** (fallback) | Trying a commit that isn't released yet | `npm install -g github:g4m35/yardmaster` (compiles TypeScript on install) |

Each release carries `yardmaster-<version>.tgz` and an identical `yardmaster.tgz`, each with a `.sha256` file. The versioned name pins a release (`https://github.com/g4m35/yardmaster/releases/download/v0.9.7/yardmaster-0.9.7.tgz`); the versionless one keeps the `releases/latest/download/yardmaster.tgz` address stable. `npm install -g yardmaster` does not install Yardmaster, and an unrelated package could take that name on the registry, so don't point anyone at it.

The tarball's `package.json` has no `prepare` script. `dist` is already built, npm does not run it for a tarball anyway, and recent npm releases (seen with npm 11.19) otherwise report it as an unapproved install script (a warning, or a failed install with `--strict-allow-scripts`). The repository keeps `prepare` because `npm ci` and the source install use it to build `dist`.

## Cut a release

1. Bump `version` in `package.json` and `src/version.ts`, and add a section to `CHANGELOG.md`.
2. Merge to `main` through a pull request (main only accepts pull requests whose `done` check passed), then tag: `git tag v1.2.3 && git push origin v1.2.3`.
3. The **release** workflow builds the binaries (macOS arm64, Linux x64 and Linux arm64) and the npm package tarball from the tag, smoke-tests each, and attaches them with `install.sh` to a GitHub release. If any smoke test fails, nothing is published. It also publishes to the npm registry, but only if the optional token below is set.

The package tarball comes from `node scripts/package-smoke.mjs --out <dir>`: it packs the package, installs that tarball in a temporary directory, checks the installed `ym`, and only then writes the same bytes and their checksums to `<dir>`. Pull request CI runs the same script, so a broken package shows up before anything is tagged.

The workflow checks the tag first and stops before building anything if the tag doesn't look like `v1.2.3`, doesn't match `package.json` and `src/version.ts`, or points at a commit that isn't on `main`. Tags are protected, so a wrong tag can't be deleted and would burn its version number. A pre-release tag such as `v1.2.3-rc.1` makes a GitHub pre-release that never becomes "latest" (so `install.sh` and the `releases/latest/download/yardmaster.tgz` address keep serving the stable one) and, if npm publishing is on, publishes under the `next` tag. npm publishes only after the GitHub release succeeds. If a run fails after creating a draft release, re-running it finishes that draft; a published release is never changed.

## Turn on npm publishing (optional, one time)

Not needed: releases already ship the npm package on GitHub, and the release workflow skips this step while no `NPM_TOKEN` secret exists. These steps are for publishing to the npm registry as well.

1. Create a free account at npmjs.com (no organization needed; the package is the unscoped `yardmaster`) and turn on two-factor authentication.
2. npmjs.com → avatar → **Access Tokens** → **Generate New Token** → **Granular Access Token**: packages read and write, all packages (the first publish creates `yardmaster`), with **Bypass two-factor authentication** turned on. npm requires that for a token used from CI; without it the publish fails with E403.
3. GitHub → this repo → **Settings** → **Secrets and variables** → **Actions** → **New repository secret**: name `NPM_TOKEN`, value the token.
4. Push the next tag. (Re-running an old release won't work: releases are immutable once published.)

After the first publish you can switch to npm's tokenless "trusted publishing" for this repo in the package settings on npmjs.com.

## Project site (Vercel)

The site is the roadmap, built from `docs/ROADMAP.md` into `site/dist` with no dependencies.

- Preview locally: `npm run site:build`, then open `site/dist/index.html`.
- Publish: `npm run site:deploy`. It builds, then deploys `site/dist` to the Vercel project `yardmaster` (created on the first run) as a production deployment. It needs the Vercel CLI logged in (`vercel whoami`) and an account whose billing is active.
- To update the site, edit `docs/ROADMAP.md`, merge it, and run `npm run site:deploy` again.
