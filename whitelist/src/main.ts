import { resolve } from "node:path";
import { ConfigError, loadSettings } from "./config.ts";
import { WhitelistApiClient } from "./apiClient.ts";
import { WhitelistProcessor } from "./processor.ts";
import { LinkStore } from "./linkStore.ts";
import { AdminCommands } from "./adminCommands.ts";
import { createLogger } from "./logger.ts";
import { attach, createClient, sendAlert } from "./discord.ts";
import { acquireInstanceLock, EXIT_ALREADY_RUNNING, lockKeys } from "./instanceLock.ts";
import { watchStdinShutdown } from "./stdinControl.ts";

// Entry point: node src/main.ts   (config path: WHITELIST_BOT_CONFIG, default ./config.json)

const logger = createLogger();
const configPath = resolve(process.env.WHITELIST_BOT_CONFIG ?? "config.json");

let settings;
try {
  settings = loadSettings(configPath);
} catch (e) {
  logger.error("config invalid — not starting", { error: e instanceof ConfigError ? e.message : String(e) });
  process.exit(2);
}

// Only one bot per guild / link database on this PC (src/instanceLock.ts). Taken before anything else is opened.
const instance = await acquireInstanceLock(lockKeys(settings.guildId, settings.databaseFile));
if (!instance.ok) {
  logger.error("another whitelist bot is already running for this guild / link database — not starting", { lock: instance.heldKey.split(":")[0] ?? "" });
  process.exit(EXIT_ALREADY_RUNNING);
}

const api =new WhitelistApiClient({ port: settings.api.port, token: settings.api.token, timeoutMs: settings.api.requestTimeoutMs });

// API probe: an unknown requestId must give 404 (token accepted). 401 = wrong token; unreachable = Agent API off.
try {
  const probe = await api.status("startup-probe");
  if (probe.kind === "rejected" && probe.status === 404) logger.info("whitelist API reachable, token accepted", { port: String(settings.api.port) });
  else logger.error("whitelist API probe: unexpected answer — check the token / port", { kind: probe.kind, status: String(probe.status) });
} catch (e) {
  logger.warn("whitelist API not reachable at startup (requests will report it)", { port: String(settings.api.port), error: String((e as Error).message) });
}

let links: LinkStore;
try {
  links = new LinkStore(settings.databaseFile);
  logger.info("link store open", { file: settings.databaseFile });
} catch (e) {
  logger.error("link store could not be opened — not starting", { file: settings.databaseFile, error: String((e as Error)?.message ?? e) });
  process.exit(4);
}

const client = createClient();
const alertChannelId = settings.alertChannelId;
const processor = new WhitelistProcessor({
  guildId: settings.guildId,
  channelIds: settings.channelIds,
  allowedRoleIds: settings.allowedRoleIds,
  serverId: settings.serverId,
  api,
  links,
  logger,
  userCooldownMs: settings.userCooldownSeconds * 1000,
  pollTimeoutMs: settings.pollTimeoutSeconds * 1000,
  ...(alertChannelId ? { alert: (line: string) => sendAlert(client, alertChannelId, line) } : {}),
});
const admin = new AdminCommands({
  guildId: settings.guildId,
  adminRoleIds: settings.adminRoleIds,
  serverId: settings.serverId,
  api,
  links,
  logger,
  pollTimeoutMs: Math.min(settings.pollTimeoutSeconds * 1000, 600_000), // an interaction reply must come within 15 min
  ...(alertChannelId ? { audit: (line: string) => sendAlert(client, alertChannelId, line) } : {}),
});
const stopBackground = attach(client, settings, processor, admin, logger);

let stopping = false;
const stop = (signal: string) => {
  if (stopping) return;
  stopping = true;
  logger.info("stopping", { signal });
  stopBackground();
  void client.destroy().finally(() => {
    try {
      links.close();
    } catch {
      // already closed
    }
    void instance.lock.release().finally(() => process.exit(0));
  });
};
process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));
// Windows process managers cannot send signals: a "shutdown" line on stdin takes the same path (src/stdinControl.ts).
watchStdinShutdown(process.stdin, () => stop("STDIN"), logger);
process.on("unhandledRejection", (e) => logger.error("unhandled rejection", { error: String((e as Error)?.message ?? e) }));

try {
  await client.login(settings.discordToken);
} catch (e) {
  logger.error("discord login failed — check the bot token (value not shown)", { error: String((e as Error)?.message ?? e) });
  process.exit(3);
}
