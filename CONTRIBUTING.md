# Contributing

Thanks for helping. Bug reports, small fixes and documentation improvements are all welcome.

## Before you start

For anything larger than a small fix, open an issue first so we can agree on the approach. Security problems go through [SECURITY.md](SECURITY.md), not public issues.

## Development setup

Needs git and Node 22.22.2 or later in Node 22, 24.15 or later in Node 24, or Node 26 and later. Node runs the TypeScript source directly, and the dashboard's test tools (jsdom) need those versions. People who only install and run Yardmaster need Node 22.16 or later.

```sh
git clone https://github.com/g4m35/yardmaster.git
cd yardmaster
npm ci
npm run typecheck
npm test
```

`npm ci` also builds the dashboard. `node src/cli.ts <command>` runs the CLI from source and serves the dashboard last built into `src/dashboard/index.html`. `ym demo` (or `node src/cli.ts demo`) starts a sandbox with a fake agent, so you can try changes without spending tokens.

Tests use deterministic mock agents, temporary git repositories and a temporary `YARDMASTER_HOME`. They never need real agent accounts or tokens. To run one file: `node --test test/<name>.test.ts`.

### The dashboard

The dashboard's source is in `dashboard/` (React, TypeScript, Vite and [Arc UI](https://uiarc.dev) free components, installed with `npx shadcn@latest add @uiarc/<name>` from inside `dashboard/`). Arc's files under `dashboard/src/components/arc/` are copied source: compose them, do not restyle their internals. Only free, MIT-licensed Arc items may be added to this repository.

```sh
npm run build:dashboard   # type check and build src/dashboard/index.html
npm run test:dashboard    # component and behavior tests (Vitest, jsdom)
```

The build must stay one HTML file that loads nothing from any other origin; `test/dashboard.test.ts` checks this and the policy the hub serves it with. Check both themes (`?theme=light`, `?theme=dark`) and widths 390, 768, 1024 and 1440 when you change it.

## Pull requests

- Keep each pull request to one change, and add a test that fails without it.
- Match the existing style: small functions, Zod validation at boundaries, no `any`, and comments only where they explain why.
- For user-visible changes, add a line to the "Unreleased" section at the top of [CHANGELOG.md](CHANGELOG.md). Start that section when it is not there.
- CI must pass on Linux with Node 22, 24 and 26, and on macOS with Node 22 and 24.
- Write user-facing text plainly: short sentences, no hype. See [docs/WRITING.md](docs/WRITING.md).

By contributing, you agree that your contribution is licensed under the project's [MIT license](LICENSE).
