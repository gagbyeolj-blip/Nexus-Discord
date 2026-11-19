import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadSettings, parseSettings } from "../src/config.ts";
import { parseNickname } from "../src/nickname.ts";
import { notice } from "../src/messages.ts";

const dir = mkdtempSync(join(tmpdir(), "wl-bot-cfg-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const DISCORD = "D".repeat(24) + ".abcdef." + "x".repeat(38);
const API = "a".repeat(40);
const discordFile = join(dir, "discord.token");
const apiFile = join(dir, "api.token");
writeFileSync(discordFile, `${DISCORD}\n`);
writeFileSync(apiFile, `${API}\n`);

const base = () => ({
  discordTokenFile: discordFile,
  guildId: "100000000000000001",
  channelIds: ["100000000000000002"],
  allowedRoleIds: ["100000000000000003"],
  serverId: "paper-main",
  api: { port: 47651, tokenFile: apiFile },
});

describe("settings", () => {
  it("valid config: tokens read from files, defaults applied", () => {
    const s = parseSettings(base());
    assert.equal(s.discordToken, DISCORD);
    assert.equal(s.api.token, API);
    assert.equal(s.api.port, 47651);
    assert.equal(s.catchUpMinutes, 10);
    assert.equal(s.userCooldownSeconds, 10);
    assert.equal(s.pollTimeoutSeconds, 300);
    assert.equal(s.alertChannelId, null);
    assert.equal(s.registerCommands, true);
    assert.equal(parseSettings({ ...base(), registerCommands: false }).registerCommands, false);
    assert.ok(s.databaseFile.replaceAll("\\", "/").endsWith("/whitelist/data/whitelist-bot.db"), s.databaseFile);
  });

  it("refuses missing or wrong values, and never echoes a token", () => {
    const bad: Record<string, unknown>[] = [
      { ...base(), guildId: 1 },
      { ...base(), channelIds: [] },
      { ...base(), allowedRoleIds: [] },
      { ...base(), serverId: "../x" },
      { ...base(), api: { tokenFile: apiFile } },
      { ...base(), api: { port: 80, tokenFile: apiFile } },
      { ...base(), api: { port: 47651, tokenFile: "api.token" } },
      { ...base(), discordTokenFile: undefined },
      { ...base(), catchUpMinutes: -1 },
      { ...base(), databaseFile: "links.db" },
      { ...base(), registerCommands: "no" },
    ];
    for (const c of bad) assert.throws(() => parseSettings(c), ConfigError, JSON.stringify(c));
    const short = join(dir, "short.token");
    writeFileSync(short, "tooshort");
    assert.throws(() => parseSettings({ ...base(), api: { port: 47651, tokenFile: short } }), (e: unknown) => e instanceof ConfigError && !e.message.includes("tooshort"));
  });

  it("DISCORD_BOT_TOKEN env instead of a token file", () => {
    const { discordTokenFile: _omit, ...rest } = base();
    assert.equal(parseSettings(rest, { DISCORD_BOT_TOKEN: DISCORD }).discordToken, DISCORD);
  });

  it("loadSettings reads the JSON file", () => {
    const file = join(dir, "config.json");
    writeFileSync(file, JSON.stringify(base()));
    assert.equal(loadSettings(file, {}).serverId, "paper-main");
    writeFileSync(file, "{oops");
    assert.throws(() => loadSettings(file, {}), ConfigError);
  });
});

describe("nickname", () => {
  it("one Minecraft name per message", () => {
    assert.deepEqual(parseNickname(" Steve_01 "), { ok: true, nickname: "Steve_01" });
    assert.deepEqual(parseNickname("abc"), { ok: true, nickname: "abc" });
    assert.deepEqual(parseNickname("a".repeat(16)), { ok: true, nickname: "a".repeat(16) });
    assert.equal(parseNickname("").ok, false);
    assert.deepEqual(parseNickname("Steve\nAlex"), { ok: false, reason: "MULTI_LINE" });
    assert.deepEqual(parseNickname("Steve Alex"), { ok: false, reason: "FORMAT" });
    assert.equal(parseNickname("ab").ok, false);
    assert.equal(parseNickname("Ste-ve").ok, false);
  });

  it("underscores are escaped in replies (no markdown italics)", () => {
    const n = notice({ kind: "result", nickname: "_a_b_", view: { requestId: "x", result: "ADDED", final: true, executed: true, reason: null, serverName: null, whitelistEnforced: true, attempts: 1 } });
    assert.ok(n.text.includes("**\\_a\\_b\\_**"));
  });
});
