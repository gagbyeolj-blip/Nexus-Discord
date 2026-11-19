import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ChatInputCommandInteraction } from "discord.js";
import { deliverResult, isDeletedMessageError, onNicknameCommand, replyOrMention } from "../src/discord.ts";
import { notice } from "../src/messages.ts";
import { AdminCommands } from "../src/adminCommands.ts";
import { LinkStore } from "../src/linkStore.ts";
import { silentLogger, type Logger } from "../src/logger.ts";
import { WhitelistProcessor, type IncomingMessage, type MessagePort } from "../src/processor.ts";
import type { ApiReply, WhitelistApi, WhitelistRequestBody, WhitelistView } from "../src/apiClient.ts";

// Slash command timing and failure handling, and the "bot stopped mid-request" recovery, with fakes (no network).

const GUILD = "100000000000000001";
const CHANNEL = "100000000000000002";
const ADMIN_ROLE = "100000000000000009";
const ADMIN = "100000000000000020";
const MEMBER = "100000000000000011";

const view = (result: WhitelistView["result"], serverName: string | null = null): WhitelistView => ({ requestId: "x", result, final: true, executed: true, reason: null, serverName, whitelistEnforced: true, attempts: 1 });

function fakeInteraction(o: { sub?: string; nickname?: string; roles?: string[]; administrator?: boolean; events: string[]; deferFails?: boolean; editFailures?: number }) {
  let editFailures = o.editFailures ?? 0;
  const i = {
    id: "500000000000000001",
    guildId: GUILD,
    channelId: CHANNEL,
    user: { id: ADMIN },
    member: { roles: o.roles ?? [ADMIN_ROLE] },
    memberPermissions: { has: () => o.administrator ?? false },
    deferred: false,
    replied: false,
    options: {
      getSubcommand: () => o.sub ?? "추가",
      getUser: () => ({ id: MEMBER, username: "member", globalName: "멤버", bot: false }),
      getMember: () => null,
      getString: () => o.nickname ?? "Steve",
    },
    deferReply: async () => {
      o.events.push("defer");
      if (o.deferFails) throw new Error("Connect Timeout Error");
      i.deferred = true;
    },
    reply: async (r: { content: string }) => {
      o.events.push(`reply:${r.content}`);
      i.replied = true;
    },
    editReply: async (r: { content: string }) => {
      o.events.push("edit");
      if (editFailures-- > 0) throw new Error("network");
      o.events.push(`edited:${r.content}`);
    },
    deleteReply: async () => void o.events.push("delete"),
    followUp: async (r: { content: string }) => void o.events.push(`followUp:${r.content}`),
  };
  return i as unknown as ChatInputCommandInteraction;
}

function world(events: string[], delayMs = 0) {
  const submits: WhitelistRequestBody[] = [];
  const api: WhitelistApi = {
    submit: async (b) => {
      events.push("api");
      submits.push(b);
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      return { kind: "view", status: 200, view: view(b.action === "remove" ? "REMOVED" : "ADDED", b.nickname) };
    },
    status: async () => {
      throw new Error("unexpected");
    },
  };
  const links = new LinkStore(":memory:");
  const admin = new AdminCommands({ guildId: GUILD, adminRoleIds: [ADMIN_ROLE], serverId: "paper-test", api, links, logger: silentLogger, sendBackoffMs: [] });
  return { admin, links, submits };
}

describe("slash command timing", () => {
  it("acknowledges (defer) BEFORE the whitelist API is called, however slow the API is", async () => {
    const events: string[] = [];
    const { admin, links } = world(events, 50);
    await onNicknameCommand(fakeInteraction({ events }), admin, silentLogger, 1);
    assert.deepEqual(events.slice(0, 2), ["defer", "api"]);
    assert.ok(events.some((e) => e.startsWith("edited:")));
    assert.equal(links.ownerOf("steve"), MEMBER);
  });

  it("if the acknowledgement fails, nothing is executed", async () => {
    const events: string[] = [];
    const { admin, submits, links } = world(events);
    await onNicknameCommand(fakeInteraction({ events, deferFails: true }), admin, silentLogger, 1);
    assert.equal(submits.length, 0);
    assert.equal(links.get("steve"), null);
  });

  it("a non-admin is answered privately without defer or API call", async () => {
    const events: string[] = [];
    const { admin, submits } = world(events);
    await onNicknameCommand(fakeInteraction({ events, roles: ["999999999999999999"] }), admin, silentLogger, 1);
    assert.equal(submits.length, 0);
    assert.equal(events.includes("defer"), false);
    assert.ok(events[0]?.includes("관리자만"));
  });

  it("a failed result delivery is tried again and never runs the command twice", async () => {
    const events: string[] = [];
    const { admin, submits } = world(events);
    await onNicknameCommand(fakeInteraction({ events, editFailures: 2 }), admin, silentLogger, 1);
    assert.equal(submits.length, 1);
    assert.equal(events.filter((e) => e === "edit").length, 3);
    assert.ok(events.some((e) => e.startsWith("edited:✅")));
  });

  it("result delivery failing for good is logged as a delivery problem, not as a failed command", async () => {
    const events: string[] = [];
    const errors: string[] = [];
    const logger: Logger = { ...silentLogger, error: (m) => void errors.push(m) };
    const { admin, submits, links } = world(events);
    await onNicknameCommand(fakeInteraction({ events, editFailures: 99 }), admin, logger, 1);
    assert.equal(submits.length, 1);
    assert.equal(links.ownerOf("steve"), MEMBER);
    assert.deepEqual(errors, ["admin command result could not be delivered"]);
  });

  it("deliverResult gives up after the allowed attempts", async () => {
    let calls = 0;
    await assert.rejects(deliverResult(async () => void (calls++, assert.fail("x")), 3, 1));
    assert.equal(calls, 3);
  });
});

describe("answering the member", () => {
  const gone = Object.assign(new Error("Invalid Form Body\nmessage_reference[MESSAGE_REFERENCE_UNKNOWN_MESSAGE]: Unknown message"), { code: 50035 });
  const fake = (replyError: Error | null) => {
    const sent: { content: string; allowedMentions: unknown }[] = [];
    const m = {
      author: { id: MEMBER },
      reply: async () => {
        if (replyError) throw replyError;
      },
      channel: { isSendable: () => true, send: async (o: { content: string; allowedMentions: unknown }) => void sent.push(o) },
    };
    return { m: m as unknown as Parameters<typeof replyOrMention>[0], sent };
  };

  it("message deleted while processing: the result is still delivered, mentioning only the member", async () => {
    const { m, sent } = fake(gone);
    await replyOrMention(m, "✅ 등록");
    assert.deepEqual(sent, [{ content: `<@${MEMBER}> ✅ 등록`, allowedMentions: { parse: [], users: [MEMBER] } }]);
  });

  it("other reply errors are not hidden and send nothing", async () => {
    const { m, sent } = fake(new Error("Missing Permissions"));
    await assert.rejects(replyOrMention(m, "x"), /Missing Permissions/);
    assert.equal(sent.length, 0);
    assert.equal(isDeletedMessageError(Object.assign(new Error("Unknown Message"), { code: 10008 })), true);
    assert.equal(isDeletedMessageError(Object.assign(new Error("Invalid Form Body"), { code: 50035 })), false);
  });

  it("a refused message says that it was not processed, and when to try again", () => {
    assert.match(notice({ kind: "cooldown", inFlight: true, retryAfterSeconds: 1 }).text, /아직 처리하고 있어 이 메시지는 처리하지 않았습니다/);
    assert.match(notice({ kind: "cooldown", inFlight: false, retryAfterSeconds: 7 }).text, /이 메시지는 처리하지 않았습니다. 7초 뒤에/);
  });
});

describe("bot stopped while a request was in flight", () => {
  const msg: IncomingMessage = { id: "600000000000000001", guildId: GUILD, channelId: CHANNEL, authorId: MEMBER, automated: false, content: "Steve", authorName: "m", authorDisplayName: "멤버", roleIds: ["100000000000000003"], url: "u" };
  const port: MessagePort = { reply: async () => {}, react: async () => {}, unreact: async () => {} };
  const proc = (api: WhitelistApi, links: LinkStore) => new WhitelistProcessor({ guildId: GUILD, channelIds: [CHANNEL], allowedRoleIds: ["100000000000000003"], serverId: "paper-test", api, links, logger: silentLogger, userCooldownMs: 0, sendBackoffMs: [] });

  it("the restarted bot gets the stored result for the same requestId and records the message's author as owner", async () => {
    const ids: string[] = [];
    const api: WhitelistApi = { submit: async (b): Promise<ApiReply> => (ids.push(b.requestId), { kind: "view", status: 200, view: view("ADDED", "Steve") }), status: async () => assert.fail("unexpected") };
    const links = new LinkStore(":memory:");
    const r = (await proc(api, links).handle(msg, port)) as { notice: { success: boolean } };
    assert.equal(r.notice.success, true);
    assert.deepEqual(ids, [`dc-${CHANNEL}-${msg.id}`]);
    assert.equal(links.ownerOf("steve"), MEMBER);
  });

  it("a handled message is not picked up again by the periodic catch-up", async () => {
    const api: WhitelistApi = { submit: async (): Promise<ApiReply> => ({ kind: "view", status: 200, view: view("ADDED", "Steve") }), status: async () => assert.fail("unexpected") };
    const p = proc(api, new LinkStore(":memory:"));
    const m = { ...msg, id: "600000000000000003" };
    assert.equal(p.hasSeen(m.id), false);
    await p.handle(m, port);
    assert.equal(p.hasSeen(m.id), true);
  });

  it("registered but the owner was never saved: a later post of the name does not make anyone the owner", async () => {
    const api: WhitelistApi = { submit: async (): Promise<ApiReply> => ({ kind: "view", status: 200, view: view("ALREADY") }), status: async () => assert.fail("unexpected") };
    const links = new LinkStore(":memory:");
    const r = (await proc(api, links).handle({ ...msg, id: "600000000000000002" }, port)) as { outcome: { kind: string } };
    assert.equal(r.outcome.kind, "already_unverified");
    assert.equal(links.ownerOf("steve"), null);
    assert.equal(links.get("steve")?.status, "NEEDS_ADMIN");
  });
});
