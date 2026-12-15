#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import mysql from "mysql2/promise";
import { z } from "zod";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { connectionFiles, loadConnections, type DbeaverConnection } from "./dbeaver.js";

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 5000;
const QUERY_TIMEOUT_MS = Number(process.env.QUERY_TIMEOUT_MS ?? 30000);
// execute refuses connections whose name or host matches this pattern (case-insensitive).
const READ_ONLY_PATTERN = new RegExp(process.env.DBEAVER_MCP_READONLY_PATTERN || "prod", "i");

function isReadOnly(conn: DbeaverConnection): boolean {
  return READ_ONLY_PATTERN.test(conn.name) || READ_ONLY_PATTERN.test(conn.host);
}

const execFileAsync = promisify(execFile);
const pools = new Map<string, Promise<mysql.Pool>>();
const poolPrints = new Map<string, string>();

// The connection list reloads when DBeaver saves its config files, so a restart is not needed.
let connections: DbeaverConnection[] = loadConnections();
let filesSignature = readSignature();

function readSignature(): string {
  return connectionFiles()
    .map((f) => {
      try {
        const s = statSync(f);
        return `${s.mtimeMs}:${s.size}`;
      } catch {
        return "missing";
      }
    })
    .join("|");
}

function printOf(conn: DbeaverConnection): string {
  return createHash("sha256").update(JSON.stringify(conn)).digest("hex");
}

function getConnections(): DbeaverConnection[] {
  const signature = readSignature();
  if (signature === filesSignature) return connections;
  try {
    connections = loadConnections();
    filesSignature = signature;
    // Close the pools of connections that DBeaver removed.
    const ids = new Set(connections.map((c) => c.id));
    for (const [id, pool] of pools) {
      if (ids.has(id)) continue;
      pools.delete(id);
      poolPrints.delete(id);
      tokenTimes.delete(id);
      pool.then((p) => p.end()).catch(() => {});
    }
  } catch {
    // DBeaver may be mid-write. Keep the old list and try again on the next call.
  }
  return connections;
}

function findConnection(ref: string): DbeaverConnection {
  const connections = getConnections();
  const needle = ref.trim().toLowerCase();
  const exact = connections.find((c) => c.id.toLowerCase() === needle || c.name.toLowerCase() === needle);
  if (exact) return exact;
  const partial = connections.filter((c) => c.name.toLowerCase().includes(needle));
  if (partial.length === 1) return partial[0];
  const names = connections.map((c) => c.name).join(", ");
  if (partial.length > 1) {
    throw new Error(`"${ref}" matches more than one connection: ${partial.map((c) => c.name).join(", ")}`);
  }
  throw new Error(`No connection matches "${ref}". Connections: ${names}`);
}

const TOKEN_TTL_MS = 45 * 60 * 1000;
const tokenTimes = new Map<string, number>();

async function runPasswordCommand(conn: DbeaverConnection): Promise<string> {
  const win = process.platform === "win32";
  const extra = process.env.DBEAVER_MCP_EXTRA_PATH;
  const sep = win ? ";" : ":";
  const { stdout } = await execFileAsync(
    win ? "cmd.exe" : "/bin/sh",
    win ? ["/d", "/s", "/c", conn.passwordCommand!] : ["-c", conn.passwordCommand!],
    {
      timeout: conn.passwordCommandTimeoutMs ?? 60000,
      env: extra ? { ...process.env, PATH: `${extra}${sep}${process.env.PATH ?? ""}` } : process.env,
    },
  );
  const token = stdout.trim();
  if (!token) throw new Error(`The password command for "${conn.name}" printed nothing.`);
  return token;
}

async function createPool(conn: DbeaverConnection): Promise<mysql.Pool> {
  const password = conn.passwordCommand ? await runPasswordCommand(conn) : conn.password;
  return mysql.createPool({
    host: conn.host,
    port: conn.port,
    user: conn.user,
    password,
    database: conn.database,
    ssl: conn.ssl,
    enableCleartextPlugin: conn.enableCleartextPlugin,
    connectionLimit: 2,
    connectTimeout: 10000,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    multipleStatements: false,
  });
}

// Callers share one pending promise, so parallel calls run the password command once.
function getPool(conn: DbeaverConnection): Promise<mysql.Pool> {
  const existing = pools.get(conn.id);
  const print = printOf(conn);
  const changed = poolPrints.get(conn.id) !== print;
  const tokenAge = Date.now() - (tokenTimes.get(conn.id) ?? 0);
  if (existing && !changed && (!conn.passwordCommand || tokenAge < TOKEN_TTL_MS)) return existing;

  if (existing) existing.then((p) => p.end()).catch(() => {});
  const pending = createPool(conn);
  pools.set(conn.id, pending);
  poolPrints.set(conn.id, print);
  tokenTimes.set(conn.id, Date.now());
  pending.catch(() => {
    if (pools.get(conn.id) === pending) pools.delete(conn.id);
  });
  return pending;
}

function toText(value: unknown): string {
  return JSON.stringify(
    value,
    (_k, v) => {
      if (typeof v === "bigint") return v.toString();
      if (v && typeof v === "object" && v.type === "Buffer" && Array.isArray(v.data)) {
        return `0x${Buffer.from(v.data).toString("hex")}`;
      }
      return v;
    },
    2,
  );
}

function ok(value: unknown) {
  return { content: [{ type: "text" as const, text: toText(value) }] };
}

function fail(err: unknown) {
  const e = err as { message?: string; code?: string; errors?: { message?: string }[] };
  const inner = e?.errors?.map((x) => x.message).filter(Boolean).join("; ");
  const message = [e?.code, e?.message || inner || String(err)].filter(Boolean).join(": ");
  return { content: [{ type: "text" as const, text: `Error: ${message}` }], isError: true };
}

const READ_START = /^\s*(select|with|show|describe|desc|explain)\b/i;
const FORBIDDEN_IN_READ = /\binto\s+(outfile|dumpfile)\b/i;

function cleanSql(sql: string): string {
  return sql.trim().replace(/;\s*$/, "");
}

async function runRead(connRef: string, sql: string, database: string | undefined, limit: number) {
  const conn = findConnection(connRef);
  const text = cleanSql(sql);
  if (!READ_START.test(text) || FORBIDDEN_IN_READ.test(text)) {
    throw new Error("query accepts only SELECT, WITH, SHOW, DESCRIBE and EXPLAIN. Use execute for other SQL.");
  }
  const db = await (await getPool(conn)).getConnection();
  // A connection that ran USE or failed is destroyed, so no session state leaks to the next caller.
  let reusable = !database;
  try {
    if (database) await db.query("USE ??", [database]);
    await db.query("SET SESSION sql_select_limit = ?", [limit + 1]);
    await db.query("SET SESSION max_execution_time = ?", [QUERY_TIMEOUT_MS]);
    await db.query("START TRANSACTION READ ONLY");
    const [rows, fields] = await db.query({ sql: text, rowsAsArray: false });
    await db.query("ROLLBACK");
    const list = Array.isArray(rows) ? (rows as unknown[]) : [rows];
    const truncated = list.length > limit;
    return {
      connection: conn.name,
      columns: Array.isArray(fields) ? fields.map((f) => f.name) : [],
      rowCount: Math.min(list.length, limit),
      truncated,
      rows: truncated ? list.slice(0, limit) : list,
    };
  } catch (e) {
    reusable = false;
    throw e;
  } finally {
    if (reusable) {
      await db.query("SET SESSION sql_select_limit = DEFAULT").catch(() => {});
      db.release();
    } else {
      db.destroy();
    }
  }
}

const server = new McpServer({ name: "dbeaver-mysql", version: "0.2.0" });

const connectionArg = z
  .string()
  .describe("Connection ID or name from list_connections. A unique part of the name also works, for example \"UAT\".");

server.registerTool(
  "list_connections",
  {
    description: "List the MySQL connections that are saved in DBeaver.",
    inputSchema: {},
  },
  async () =>
    ok(
      getConnections().map((c) => ({
        id: c.id,
        name: c.name,
        host: `${c.host}:${c.port}`,
        database: c.database ?? null,
        ssl: Boolean(c.ssl),
        hasCredentials: Boolean(c.user),
        readOnly: isReadOnly(c),
      })),
    ),
);

server.registerTool(
  "list_databases",
  {
    description: "List the databases (schemas) on a DBeaver MySQL connection. Read-only.",
    inputSchema: { connection: connectionArg },
  },
  async ({ connection }) => {
    try {
      return ok(await runRead(connection, "SHOW DATABASES", undefined, MAX_LIMIT));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "list_tables",
  {
    description: "List the tables in a database, with the estimated row count. Read-only.",
    inputSchema: { connection: connectionArg, database: z.string() },
  },
  async ({ connection, database }) => {
    try {
      const conn = findConnection(connection);
      const [rows] = await (await getPool(conn)).query(
        `SELECT TABLE_NAME AS name, TABLE_TYPE AS type, TABLE_ROWS AS estimatedRows, TABLE_COMMENT AS comment
           FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME`,
        [database],
      );
      return ok({ connection: conn.name, database, tables: rows });
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "describe_table",
  {
    description: "Show the CREATE TABLE statement (columns, indexes, keys) for a table. Read-only.",
    inputSchema: { connection: connectionArg, database: z.string(), table: z.string() },
  },
  async ({ connection, database, table }) => {
    try {
      const conn = findConnection(connection);
      const [rows] = await (await getPool(conn)).query("SHOW CREATE TABLE ??.??", [database, table]);
      const row = (rows as Record<string, string>[])[0] ?? {};
      return { content: [{ type: "text" as const, text: row["Create Table"] ?? row["Create View"] ?? toText(row) }] };
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "query",
  {
    description:
      "Run one read-only SQL statement (SELECT, WITH, SHOW, DESCRIBE, EXPLAIN) on a DBeaver MySQL connection. " +
      "The server runs it in a READ ONLY transaction with a row limit and a time limit.",
    inputSchema: {
      connection: connectionArg,
      sql: z.string().describe("One SQL statement."),
      database: z.string().optional().describe("Database to USE before the query."),
      limit: z.number().int().min(1).max(MAX_LIMIT).optional().describe(`Maximum rows. Default ${DEFAULT_LIMIT}.`),
    },
  },
  async ({ connection, sql, database, limit }) => {
    try {
      return ok(await runRead(connection, sql, database, limit ?? DEFAULT_LIMIT));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "execute",
  {
    description:
      "Run one SQL statement that can change data or schema (INSERT, UPDATE, DELETE, DDL) on a DBeaver MySQL connection. " +
      "The change commits at once. Use query for reads. " +
      "Refused on read-only connections (readOnly: true in list_connections), for example Prod.",
    inputSchema: {
      connection: connectionArg,
      sql: z.string().describe("One SQL statement."),
      database: z.string().optional().describe("Database to USE before the statement."),
    },
  },
  async ({ connection, sql, database }) => {
    try {
      const conn = findConnection(connection);
      if (isReadOnly(conn)) {
        throw new Error(`"${conn.name}" is read-only. execute is blocked on this connection. Use query for reads.`);
      }
      const db = await (await getPool(conn)).getConnection();
      let reusable = !database;
      try {
        if (database) await db.query("USE ??", [database]);
        const [result] = await db.query(cleanSql(sql));
        return ok({ connection: conn.name, result });
      } catch (e) {
        reusable = false;
        throw e;
      } finally {
        if (reusable) db.release();
        else db.destroy();
      }
    } catch (e) {
      return fail(e);
    }
  },
);

async function shutdown() {
  await Promise.allSettled([...pools.values()].map(async (p) => (await p).end()));
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await server.connect(new StdioServerTransport());
