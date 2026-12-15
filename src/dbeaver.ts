import { createDecipheriv } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { env, platform } from "node:process";

// DBeaver encrypts credentials-config.json with this fixed, public AES key.
const DBEAVER_KEY = Buffer.from("babb4a9f774ab853c96c2d653dfe544a", "hex");

export interface DbeaverConnection {
  id: string;
  name: string;
  driver: string;
  host: string;
  port: number;
  database?: string;
  user?: string;
  password?: string;
  /** Shell command that prints a short-lived password (DBeaver "shell_command" auth). */
  passwordCommand?: string;
  passwordCommandTimeoutMs?: number;
  enableCleartextPlugin: boolean;
  ssl?: {
    rejectUnauthorized: boolean;
    ca?: Buffer;
    cert?: Buffer;
    key?: Buffer;
  };
}

function defaultWorkspace(): string {
  if (platform === "darwin") return join(homedir(), "Library", "DBeaverData", "workspace6");
  if (platform === "win32") {
    return join(env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "DBeaverData", "workspace6");
  }
  return join(env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "DBeaverData", "workspace6");
}

function configDir(): string {
  return join(env.DBEAVER_WORKSPACE ?? defaultWorkspace(), "General", ".dbeaver");
}

interface SavedCredentials {
  user?: string;
  password?: string;
  passwordCommand?: string;
  passwordCommandTimeoutMs?: number;
}

function readCredentials(dir: string): Record<string, SavedCredentials> {
  const file = join(dir, "credentials-config.json");
  if (!existsSync(file)) return {};
  const raw = readFileSync(file);
  const decipher = createDecipheriv("aes-128-cbc", DBEAVER_KEY, raw.subarray(0, 16));
  const plain = Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]).toString("utf8");
  const parsed = JSON.parse(plain) as Record<string, { "#connection"?: SavedCredentials }>;
  const out: Record<string, SavedCredentials> = {};
  for (const [id, value] of Object.entries(parsed)) {
    if (value["#connection"]) out[id] = value["#connection"];
  }
  return out;
}

function readFileIfSet(path: unknown): Buffer | undefined {
  if (typeof path !== "string" || path === "" || !existsSync(path)) return undefined;
  return readFileSync(path);
}

/** Files that hold the saved connections. The server reloads when one of them changes. */
export function connectionFiles(): string[] {
  const dir = configDir();
  return [join(dir, "data-sources.json"), join(dir, "credentials-config.json")];
}

export function loadConnections(): DbeaverConnection[] {
  const dir = configDir();
  const sources = JSON.parse(readFileSync(join(dir, "data-sources.json"), "utf8"));
  const creds = readCredentials(dir);
  const result: DbeaverConnection[] = [];

  for (const [id, ds] of Object.entries<any>(sources.connections ?? {})) {
    const driver: string = ds.driver ?? "";
    if (!driver.startsWith("mysql") && !driver.startsWith("mariadb")) continue;
    const cfg = ds.configuration ?? {};

    let ssl: DbeaverConnection["ssl"];
    const sslHandler = cfg.handlers?.mysql_ssl;
    if (sslHandler?.enabled) {
      const p = sslHandler.properties ?? {};
      ssl = {
        rejectUnauthorized: String(p["ssl.verify.server"]) === "true",
        ca: readFileIfSet(p["ssl.ca.cert"]),
        cert: readFileIfSet(p["ssl.client.cert"]),
        key: readFileIfSet(p["ssl.client.key"]),
      };
    }

    result.push({
      id,
      name: ds.name ?? id,
      driver,
      host: cfg.host ?? "localhost",
      port: Number(cfg.port ?? 3306),
      database: cfg.database || undefined,
      user: creds[id]?.user ?? cfg.user,
      password: creds[id]?.password,
      passwordCommand: cfg["auth-model"] === "shell_command" ? creds[id]?.passwordCommand : undefined,
      passwordCommandTimeoutMs: Number(creds[id]?.passwordCommandTimeoutMs ?? 60000),
      enableCleartextPlugin: String(cfg.properties?.enableCleartextPlugin) === "true",
      ssl,
    });
  }
  return result;
}
