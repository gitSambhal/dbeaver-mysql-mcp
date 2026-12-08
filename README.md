# dbeaver-mysql-mcp

MCP server that uses the MySQL connections saved in DBeaver. It works with any MCP client that supports stdio servers.

It reads the DBeaver workspace at startup:

- `data-sources.json` for host, port, SSL and driver properties.
- `credentials-config.json` (decrypted in memory) for the user, the password, or the `shell_command` password command.

For `shell_command` connections (for example Cloud SQL IAM through `gcloud`), the server runs the DBeaver command, keeps the token for 45 minutes, then gets a new one.

Default workspace folder:

| OS | Path |
|---|---|
| macOS | `~/Library/DBeaverData/workspace6` |
| Linux | `$XDG_DATA_HOME/DBeaverData/workspace6` (default `~/.local/share/DBeaverData/workspace6`) |
| Windows | `%APPDATA%\DBeaverData\workspace6` |

## Tools

| Tool | Access |
|---|---|
| `list_connections` | DBeaver config only |
| `list_databases`, `list_tables`, `describe_table` | read |
| `query` | read: SELECT, WITH, SHOW, DESCRIBE, EXPLAIN in a READ ONLY transaction, row limit (default 200, max 5000), 30 s time limit |
| `execute` | write: any single statement, commits at once. Blocked on connections that match `DBEAVER_MCP_READONLY_PATTERN` |

Every tool takes `connection`: the DBeaver ID, the full name, or a unique part of the name.

## Install

You need Node 22 or later. The repo includes the built file, so there is no build step.

Use this command in the MCP settings of your client:

```bash
npx -y github:gitsambhal/dbeaver-mysql-mcp#v0.1.0
```

### Claude Code

```bash
claude mcp add dbeaver-mysql -- npx -y github:gitsambhal/dbeaver-mysql-mcp#v0.1.0
```

### Cursor, Claude Desktop, Gemini CLI and other JSON clients

Add this to the `mcpServers` object of the client settings file:

```json
{
  "mcpServers": {
    "dbeaver-mysql": {
      "command": "npx",
      "args": ["-y", "github:gitsambhal/dbeaver-mysql-mcp#v0.1.0"]
    }
  }
}
```

### Codex CLI

Add this to `~/.codex/config.toml`:

```toml
[mcp_servers.dbeaver-mysql]
command = "npx"
args = ["-y", "github:gitsambhal/dbeaver-mysql-mcp#v0.1.0"]
```

## Environment variables

Set them in the `env` field of the client settings.

- `DBEAVER_WORKSPACE`: a different DBeaver workspace folder.
- `QUERY_TIMEOUT_MS`: the time limit for `query` (default 30000).
- `DBEAVER_MCP_READONLY_PATTERN`: a regular expression (case-insensitive). `execute` refuses every connection whose name or host matches it. Default `prod`.
- `DBEAVER_MCP_EXTRA_PATH`: folders to add at the start of `PATH` for password commands, for example `/opt/homebrew/bin` when `gcloud` is not found.

## Development

```bash
pnpm install
pnpm typecheck && pnpm build
```

After you change `src/`, commit `src/` and `dist/index.mjs` together. Git tracks the bundle, because `npx github:...` runs no build.

## License

MIT
