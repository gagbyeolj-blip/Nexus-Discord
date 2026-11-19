import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ApiReply, WhitelistApi, WhitelistRequestBody, WhitelistView } from "../src/apiClient.ts";
import { WhitelistProcessor, type IncomingMessage, type MessagePort } from "../src/processor.ts";
import { AdminCommands, type AdminContext, type AdminTarget } from "../src/adminCommands.ts";
import { silentLogger } from "../src/logger.ts";
import { LinkStore } from "../src/linkStore.ts";
import type { Outcome } from "../src/messages.ts";

// One nickname per member in the channel; admins add more (/닉네임 추가) and remove (/닉네임 삭제).

const GUILD = "100000000000000001";
const CHANNEL = "100000000000000002";
const ROLE = "100000000000000003";
const ADMIN_ROLE = "100000000000000009";
const ALICE = "100000000000000011";
const BOB = "100000000000000012";
const MOD = "100000000000000020";

function view(result: WhitelistView["result"], serverName: string | null = null): WhitelistView {
  return { requestId: "x", result, final: true, executed: true, reason: null, serverName, whitelistEnforced: true, attempts: 1 };
}

/** fake API with a whitelist, like the server (add / remove, case-insensitive) */
class ServerLike implements WhitelistApi {
  readonly whitelist = new Set<string>();
  submits: WhitelistRequestBody[] = [];
  offline = false;
  async submit(body: WhitelistRequestBody): Promise<ApiReply> {
    this.submits.push(body);
    if (this.offline) return { kind: "view", status: 200, view: { ...view("SERVER_OFFLINE"), executed: false } };
    const key = body.nickname.toLowerCase();
    if (body.action === "remove") {
      if (!this.whitelist.delete(key)) return { kind: "view", status: 200, view: view("NOT_WHITELISTED") };
      return { kind: "view", status: 200, view: view("REMOVED", body.nickname) };
    }
    if (this.whitelist.has(key)) return { kind: "view", status: 200, view: view("ALREADY") };
    this.whitelist.add(key);
    return { kind: "view", status: 200, view: view("ADDED", body.nickname) };
  }
  async status(): Promise<ApiReply> {
    throw new Error("unexpected");
  }
}

const port: MessagePort = { reply: async () => {}, react: async () => {}, unreact: async () => {} };
let seq = 0;
const id = () => `4000000000000000${String(++seq).padStart(2, "0")}`;
const msg = (authorId: string, content: string): IncomingMessage => ({ id: id(), guildId: GUILD, channelId: CHANNEL, authorId, automated: false, content, authorName: "u", authorDisplayName: "d", roleIds: [ROLE], url: "u" });
const ctx = (over: Partial<AdminContext> = {}): AdminContext => ({ interactionId: id(), guildId: GUILD, channelId: CHANNEL, adminId: MOD, isAdministrator: false, roleIds: [ADMIN_ROLE], ...over });
const who = (userId: string, bot = false): AdminTarget => ({ id: userId, username: "name", displayName: "표시", bot });

function world() {
  const api = new ServerLike();
  const links = new LinkStore(":memory:");
  const audits: string[] = [];
  const channel = new WhitelistProcessor({ guildId: GUILD, channelIds: [CHANNEL], allowedRoleIds: [ROLE], serverId: "paper-main", api, links, logger: silentLogger, userCooldownMs: 0, sendBackoffMs: [] });
  const admin = new AdminCommands({ guildId: GUILD, adminRoleIds: [ADMIN_ROLE], serverId: "paper-main", api, links, logger: silentLogger, sendBackoffMs: [], audit: async (l) => void audits.push(l) });
  return { api, links, channel, admin, audits };
}
const outcome = (r: unknown) => (r as { outcome: Outcome }).outcome;
const success = (r: unknown) => (r as { notice: { success: boolean } }).notice.success;

describe("one nickname per member (channel)", () => {
  it("a member who owns a name cannot register another one; nothing is sent; the same name again is fine", async () => {
    const { api, channel, links } = world();
    assert.equal(success(await channel.handle(msg(ALICE, "Steve"), port)), true);
    const r = await channel.handle(msg(ALICE, "Alex"), port);
    assert.equal(outcome(r).kind, "limit_reached");
    assert.equal(success(r), false);
    assert.equal(api.submits.length, 1);
    assert.deepEqual(links.events("alex").map((e) => e.event), ["REFUSED_LIMIT"]);
    assert.equal(success(await channel.handle(msg(ALICE, "STEVE"), port)), true); // own name again: ALREADY, same owner
  });

  it("an unowned claim (NEEDS_ADMIN) does not count as owning a name", async () => {
    const { api, channel } = world();
    api.whitelist.add("notch");
    assert.equal(outcome(await channel.handle(msg(ALICE, "Notch"), port)).kind, "already_unverified");
    assert.equal(success(await channel.handle(msg(ALICE, "Steve"), port)), true);
  });
});

describe("/닉네임 추가 (admin)", () => {
  it("only admins (admin role or Administrator permission, this guild)", async () => {
    const { admin, api } = world();
    assert.equal(admin.isAdmin(ctx()), true);
    assert.equal(admin.isAdmin(ctx({ roleIds: [ROLE], isAdministrator: true })), true);
    assert.equal(admin.isAdmin(ctx({ roleIds: [ROLE] })), false);
    assert.equal(admin.isAdmin(ctx({ roleIds: null })), false);
    assert.equal(admin.isAdmin(ctx({ guildId: "999999999999999999", isAdministrator: true })), false);
    const r = await admin.add(ctx({ roleIds: [ROLE] }), who(ALICE), "Alex");
    assert.equal(r.ephemeral, true);
    assert.equal(r.success, false);
    assert.equal(api.submits.length, 0);
  });

  it("gives a member a second name (no limit for admins); owner = member, registered by the admin; audited", async () => {
    const { admin, channel, links, api, audits } = world();
    await channel.handle(msg(ALICE, "Steve"), port);
    const c = ctx();
    const r = await admin.add(c, who(ALICE), "Alex");
    assert.equal(r.success, true);
    assert.equal(r.ephemeral, false);
    assert.deepEqual(r.mentions, [ALICE]);
    assert.match(r.text, /<@100000000000000011> 님의 \*\*Alex\*\* 닉네임을 화이트리스트에 등록했습니다/);
    assert.deepEqual(links.ownedBy(ALICE).map((l) => l.nickname).sort(), ["Alex", "Steve"]);
    assert.equal(links.get("alex")?.registeredBy, MOD);
    assert.equal(api.submits.at(-1)?.requestId, `dc-cmd-${c.interactionId}`);
    assert.deepEqual(api.submits.at(-1)?.source, { guildId: GUILD, channelId: CHANNEL, messageId: c.interactionId, userId: MOD });
    assert.equal(audits.length, 1);
  });

  it("assigns a name that was already on the whitelist with no owner (NEEDS_ADMIN → OWNED)", async () => {
    const { admin, channel, links, api } = world();
    api.whitelist.add("notch");
    await channel.handle(msg(BOB, "Notch"), port);
    assert.equal(links.ownerOf("notch"), null);
    const r = await admin.add(ctx(), who(BOB), "notch");
    assert.equal(r.success, true);
    assert.match(r.text, /등록자 명의만 지정/);
    assert.equal(links.ownerOf("notch"), BOB);
  });

  it("refuses a name owned by another member (nothing sent), a bot target, a bad name", async () => {
    const { admin, channel, api } = world();
    await channel.handle(msg(ALICE, "Steve"), port);
    const sent = api.submits.length;
    const r = await admin.add(ctx(), who(BOB), "steve");
    assert.equal(r.success, false);
    assert.match(r.text, /<@100000000000000011> 님 명의/);
    assert.equal((await admin.add(ctx(), who(BOB, true), "Alex")).success, false);
    assert.equal((await admin.add(ctx(), who(BOB), "Al ex")).success, false);
    assert.equal(api.submits.length, sent);
  });

  it("server off: not registered, no owner recorded", async () => {
    const { admin, api, links } = world();
    api.offline = true;
    const r = await admin.add(ctx(), who(ALICE), "Alex");
    assert.equal(r.success, false);
    assert.match(r.text, /서버가 꺼져/);
    assert.equal(links.get("alex"), null);
  });
});

describe("/닉네임 삭제 (admin)", () => {
  it("removes from the whitelist (action remove) and forgets the owner; the member can then register again", async () => {
    const { admin, channel, links, api, audits } = world();
    await channel.handle(msg(ALICE, "Steve"), port);
    const r = await admin.remove(ctx(), who(ALICE), "steve");
    assert.equal(r.success, true);
    assert.match(r.text, /화이트리스트에서 삭제했습니다/);
    assert.equal(api.submits.at(-1)?.action, "remove");
    assert.equal(api.whitelist.has("steve"), false);
    assert.equal(links.get("steve"), null);
    assert.deepEqual(links.events("steve").map((e) => [e.event, e.actorUserId]), [["LINKED", ALICE], ["ADMIN_REMOVED", MOD]]);
    assert.equal(audits.length, 1);
    assert.equal(success(await channel.handle(msg(ALICE, "Alex"), port)), true); // limit freed
  });

  it("the mentioned member must be the recorded owner (nothing sent otherwise)", async () => {
    const { admin, channel, api, links } = world();
    await channel.handle(msg(ALICE, "Steve"), port);
    const sent = api.submits.length;
    const r = await admin.remove(ctx(), who(BOB), "Steve");
    assert.equal(r.success, false);
    assert.equal(r.ephemeral, true);
    assert.equal(api.submits.length, sent);
    assert.equal(links.ownerOf("steve"), ALICE);
  });

  it("not on the whitelist: record cleaned; server off: nothing changed; non-admin refused", async () => {
    const { admin, channel, api, links } = world();
    await channel.handle(msg(ALICE, "Steve"), port);
    api.whitelist.delete("steve"); // removed by hand on the server
    const r = await admin.remove(ctx(), who(ALICE), "Steve");
    assert.equal(r.success, true);
    assert.match(r.text, /등록 기록만 정리/);
    assert.equal(links.get("steve"), null);

    await channel.handle(msg(BOB, "Alex"), port);
    api.offline = true;
    assert.equal((await admin.remove(ctx(), who(BOB), "Alex")).success, false);
    assert.equal(links.ownerOf("alex"), BOB);
    const sent = api.submits.length;
    assert.equal((await admin.remove(ctx({ roleIds: [] }), who(BOB), "Alex")).success, false);
    assert.equal(api.submits.length, sent);
  });
});
