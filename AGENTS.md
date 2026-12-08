# Rules for coding agents

This repo holds one MCP server. It uses the MySQL connections saved in DBeaver.

## Commands

- `pnpm install` installs the dependencies. Do not use `npm install`.
- `pnpm typecheck` checks the types.
- `pnpm build` writes `dist/index.mjs`. Git tracks this file, because `npx github:...` runs no build.

After a change to `src/`, run `pnpm build` and commit `src/` and `dist/` together. Do not edit `dist/` by hand.

## Safety

- The `execute` tool writes to a database. It refuses every connection whose name or host matches `DBEAVER_MCP_READONLY_PATTERN` (default `prod`). Do not remove this block.
- Do not write hostnames, connection names, customer data or secrets in code, docs or commits.

## Style

- Write short, plain sentences. Do not use em-dashes.
- Raise `version` in `package.json` after a change, and tag the release `vX.Y.Z`.
- Commit messages use Conventional Commits: `<type>(<scope>): <description>`.
