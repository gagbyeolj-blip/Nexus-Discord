import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

// Settings come from a JSON file (config.json, git-ignored). Secrets are NOT in it: it only names the files that
// hold them (Discord bot token, whitelist API token). Token values are never logged or echoed in errors.

const SNOWFLAKE_RE = /^\d{17,20}$/;
const SERVER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const DEFAULT_DATABASE_FILE = fileURLToPath(new URL("../data/whitelist-bot.db", import.meta.url));

export interface BotSettings {
  discordToken: string;
  guildId: string;
  channelIds: string[];
  allowedRoleIds: string[];
  /** roles that may use /닉네임 추가 · 삭제 (besides members with the Administrator permission) */
  adminRoleIds: string[];
  alertChannelId: string | null;
  serverId: string;
  api: { port: number; token: string; requestTimeoutMs: number };
  /** SQLite file of nickname ↔ Discord user links (default: <bot folder>/data/whitelist-bot.db) */
  databaseFile: string;
  /** create/update the /닉네임 slash command in the guild on start (default true) */
  registerCommands: boolean;
  /** on start, answer messages posted while the bot was down, if not older than this (0 = off) */
  catchUpMinutes: number;
  /** minimum time between two requests of the same member */
  userCooldownSeconds: number;
  /** how long to keep asking for a PENDING result before telling the member to contact an admin */
  pollTimeoutSeconds: number;
}

export class ConfigError extends Error {}

function readSecretFile(path: unknown, what: string, minLength: number): string {
  if (typeof path !== "string" || !isAbsolute(path)) throw new ConfigError(`${what}: an absolute file path is required`);
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    throw new ConfigError(`${what}: file not readable (${path})`);
  }
  if (size > 4096) throw new ConfigError(`${what}: file too large`);
  const value = readFileSync(path, "utf8").trim();
  if (value.length < minLength || !/^[\x21-\x7e]+$/.test(value)) throw new ConfigError(`${what}: file content is not a valid token (value not shown)`);
  return value;
}

function snowflake(v: unknown, what: string): string {
  if (typeof v !== "string" || !SNOWFLAKE_RE.test(v)) throw new ConfigError(`${what}: a Discord ID (17-20 digits, as a string) is required`);
  return v;
}

function snowflakes(v: unknown, what: string): string[] {
  if (!Array.isArray(v) || v.length === 0) throw new ConfigError(`${what}: a non-empty list of Discord IDs is required`);
  return [...new Set(v.map((x, i) => snowflake(x, `${what}[${i}]`)))];
}

function int(v: unknown, what: string, min: number, max: number, fallback: number): number {
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new ConfigError(`${what}: an integer ${min}..${max} is required`);
  return v;
}

export function parseSettings(raw: unknown, env: NodeJS.ProcessEnv = {}): BotSettings {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError("config: a JSON object is required");
  const c = raw as Record<string, unknown>;
  const api = c.api as Record<string, unknown> | undefined;
  if (api === undefined || api === null || typeof api !== "object") throw new ConfigError("api: an object { port, tokenFile } is required");
  if (typeof c.serverId !== "string" || !SERVER_ID_RE.test(c.serverId)) throw new ConfigError("serverId: the Server-Nexus serverId (e.g. paper-main) is required");
  // The Discord token may come from DISCORD_BOT_TOKEN instead of a file (the file wins when both are given).
  const discordToken =
    c.discordTokenFile !== undefined
      ? readSecretFile(c.discordTokenFile, "discordTokenFile", 50)
      : typeof env.DISCORD_BOT_TOKEN === "string" && env.DISCORD_BOT_TOKEN.trim().length >= 50
        ? env.DISCORD_BOT_TOKEN.trim()
        : (() => {
            throw new ConfigError("discordTokenFile (or the DISCORD_BOT_TOKEN environment variable) is required");
          })();
  return {
    discordToken,
    guildId: snowflake(c.guildId, "guildId"),
    channelIds: snowflakes(c.channelIds, "channelIds"),
    allowedRoleIds: snowflakes(c.allowedRoleIds, "allowedRoleIds"),
    adminRoleIds: c.adminRoleIds === undefined || (Array.isArray(c.adminRoleIds) && c.adminRoleIds.length === 0) ? [] : snowflakes(c.adminRoleIds, "adminRoleIds"),
    alertChannelId: c.alertChannelId === undefined || c.alertChannelId === null ? null : snowflake(c.alertChannelId, "alertChannelId"),
    serverId: c.serverId,
    api: {
      port: int(api.port ?? null, "api.port (the WHITELIST_API_PORT of the Main Agent)", 1024, 65535, 0),
      token: readSecretFile(api.tokenFile, "api.tokenFile", 32),
      requestTimeoutMs: int(api.requestTimeoutMs, "api.requestTimeoutMs", 21_000, 120_000, 30_000),
    },
    databaseFile: (() => {
      if (c.databaseFile === undefined) return DEFAULT_DATABASE_FILE;
      if (typeof c.databaseFile !== "string" || !isAbsolute(c.databaseFile)) throw new ConfigError("databaseFile: an absolute file path is required");
      return c.databaseFile;
    })(),
    registerCommands: (() => {
      if (c.registerCommands === undefined) return true;
      if (typeof c.registerCommands !== "boolean") throw new ConfigError("registerCommands: true or false");
      return c.registerCommands;
    })(),
    catchUpMinutes: int(c.catchUpMinutes, "catchUpMinutes", 0, 1440, 10),
    userCooldownSeconds: int(c.userCooldownSeconds, "userCooldownSeconds", 0, 3600, 10),
    pollTimeoutSeconds: int(c.pollTimeoutSeconds, "pollTimeoutSeconds", 10, 3600, 300),
  };
}

export function loadSettings(path: string, env: NodeJS.ProcessEnv = process.env): BotSettings {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new ConfigError(`config file ${path}: ${(e as Error).message}`);
  }
  return parseSettings(raw, env);
}
