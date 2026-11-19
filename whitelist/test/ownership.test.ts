import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApiReply, WhitelistApi, WhitelistRequestBody, WhitelistView } from "../src/apiClient.ts";
import { WhitelistProcessor, type IncomingMessage, type MessagePort } from "../src/processor.ts";
import { silentLogger } from "../src/logger.ts";
import { LinkStore, type LinkRegistry } from "../src/linkStore.ts";
import { notice, type Outcome } from "../src/messages.ts";

// Who registered which nickname: recorded on ADDED, enforced before sending, ALREADY never handed to the asker.

const GUILD = "100000000000000001";
const CHANNEL = "100000000000000002";
const ROLE = "100000000000000003";
const ALICE = "100000000000000011";
const BOB = "100000000000000012";

const dir = mkdtempSync(join(tmpdir(), "wl-bot-links-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function view(result: WhitelistView["result"], serverName: string | null = null): WhitelistView {
  return { requestId: "x", result, final: true, executed: true, reason: null, serverName, whitelistEnforced: true, attempts: 1 };
}

/** fake API: answers from a set of whitelisted names, like the server would */
class ServerLike implements WhitelistApi {
  readonly whitelist = new Set<string>();
  submits: WhitelistRequestBody[] = [];
  onSubmit: (() => void) | null = null;
  async submit(body: WhitelistRequestBody): Promise<ApiReply> {
    this.submits.push(body);
    this.onSubmit?.();
    const key = body.nickname.toLowerCase();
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
const msg = (authorId: string, content: string, names: [string | null, string | null] = ["user", "표시이름"]): IncomingMessage => ({
  id: `3000000000000000${String(++seq).padStart(2, "0")}`,
  guildId: GUILD,
  channelId: CHANNEL,
  authorId,
  automated: false,
  content,
  authorName: names[0],
  authorDisplayName: names[1],
  roleIds: [ROLE],
  url: "u",
});

function proc(api: WhitelistApi, links: LinkRegistry, alerts: string[] = []) {
  return new WhitelistProcessor({ guildId: GUILD, channelIds: [CHANNEL], allowedRoleIds: [ROLE], serverId: "paper-main", api, links, logger: silentLogger, userCooldownMs: 0, sendBackoffMs: [], alert: async (l) => void alerts.push(l) });
}
const outcome = (r: unknown) => (r as { outcome: Outcome }).outcome;
const success = (r: unknown) => (r as { notice: { success: boolean } }).notice.success;

describe("nickname ownership", () => {
  it("ADDED records the member (Discord ID + username/display name snapshot + request) as owner", async () => {
    const links = new LinkStore(":memory:");
    const m = msg(ALICE, "Steve", ["alice_dc", "앨리스"]);
    const r = await proc(new ServerLike(), links).handle(m, port);
    assert.equal(success(r), true);
    const l = links.get("steve");
    assert.ok(l);
    assert.deepEqual(
      { status: l.status, owner: l.discordUserId, name: l.nickname, u: l.discordUsername, d: l.discordDisplayName, msg: l.messageId, req: l.requestId },
      { status: "OWNED", owner: ALICE, name: "Steve", u: "alice_dc", d: "앨리스", msg: m.id, req: `dc-${CHANNEL}-${m.id}` },
    );
    assert.equal(links.ownerOf("STEVE"), ALICE);
    assert.deepEqual(links.ownedBy(ALICE).map((x) => x.nickname), ["Steve"]);
  });

  it("another member posting an owned name (any case) is refused BEFORE anything is sent; admin alerted; event kept", async () => {
    const links = new LinkStore(":memory:");
    const api = new ServerLike();
    const alerts: string[] = [];
    const p = proc(api, links, alerts);
    await p.handle(msg(ALICE, "Steve"), port);
    const r = await p.handle(msg(BOB, "sTeVe"), port);
    assert.equal(outcome(r).kind, "owned_by_other");
    assert.equal(success(r), false);
    assert.equal(api.submits.length, 1);
    assert.equal(alerts.length, 1);
    assert.equal(links.ownerOf("steve"), ALICE);
    assert.deepEqual(links.events("steve").map((e) => [e.event, e.discordUserId]), [["LINKED", ALICE], ["REFUSED_OWNED_BY_OTHER", BOB]]);
    assert.match(notice(outcome(r)).text, /다른 사용자가 등록한 닉네임/);
  });

  it("the owner posting the name again: ALREADY shown as success, still owned by them", async () => {
    const links = new LinkStore(":memory:");
    const p = proc(new ServerLike(), links);
    await p.handle(msg(ALICE, "Steve"), port);
    const r = await p.handle(msg(ALICE, "steve"), port);
    assert.equal(outcome(r).kind, "result");
    assert.equal(success(r), true);
    assert.equal(links.ownerOf("steve"), ALICE);
  });

  it("a name already on the whitelist (before the bot / by an admin): nobody gets it — NEEDS_ADMIN, member asked to check / ask an admin", async () => {
    const links = new LinkStore(":memory:");
    const api = new ServerLike();
    api.whitelist.add("notch");
    const alerts: string[] = [];
    const p = proc(api, links, alerts);
    const r1 = await p.handle(msg(BOB, "Notch"), port);
    assert.equal(outcome(r1).kind, "already_unverified");
    assert.equal(success(r1), false);
    assert.match(notice(outcome(r1)).text, /이미 화이트리스트에 등록된 닉네임.*다시 확인.*관리자/);
    assert.equal(links.ownerOf("notch"), null);
    assert.equal(links.get("notch")?.status, "NEEDS_ADMIN");
    assert.equal(links.get("notch")?.discordUserId, BOB);
    // a second claimant: still unowned, both claims in the history
    const r2 = await p.handle(msg(ALICE, "notch"), port);
    assert.equal(outcome(r2).kind, "already_unverified");
    assert.equal(links.ownerOf("notch"), null);
    assert.deepEqual(links.events("notch").map((e) => e.discordUserId), [BOB, ALICE]);
    assert.equal(alerts.length, 2);
  });

  it("race: owned by another member between the pre-check and the server's ALREADY → owned_by_other", async () => {
    const links = new LinkStore(":memory:");
    const api = new ServerLike();
    api.onSubmit = () => {
      if (!api.whitelist.has("steve")) {
        api.whitelist.add("steve");
        links.claim({ nickname: "Steve", discordUserId: ALICE, discordUsername: null, discordDisplayName: null, guildId: GUILD, channelId: CHANNEL, messageId: "1", requestId: "r" }, 1);
      }
    };
    const r = await proc(api, links).handle(msg(BOB, "Steve"), port);
    assert.equal(outcome(r).kind, "owned_by_other");
    assert.equal(links.ownerOf("steve"), ALICE);
  });

  it("link records unreadable → nothing sent; owner not saved after ADDED → success for the member, admin alerted", async () => {
    const fail = () => {
      throw new Error("disk");
    };
    const broken: LinkRegistry = { get: fail, ownedBy: fail, claim: fail, markNeedsAdmin: fail, assign: fail, unlink: fail, record: () => {} };
    const api = new ServerLike();
    const r = await proc(api, broken).handle(msg(ALICE, "Steve"), port);
    assert.equal(outcome(r).kind, "storage_error");
    assert.equal(api.submits.length, 0);

    const half: LinkRegistry = { ...broken, get: () => null, ownedBy: () => [] };
    const alerts: string[] = [];
    const r2 = await proc(api, half, alerts).handle(msg(ALICE, "Steve"), port);
    assert.equal(outcome(r2).kind, "added_unlinked");
    assert.equal(success(r2), true);
    assert.equal(alerts.length, 1);
  });

  it("admin notices are ignored silently; an admin's nickname and a member's bad format are handled as usual", async () => {
    const api = new ServerLike();
    const links = new LinkStore(":memory:");
    const p = proc(api, links);
    const said: string[] = [];
    const watch: MessagePort = { reply: async (t) => void said.push(t), react: async (e) => void said.push(e), unreact: async () => {} };
    for (const content of ["화이트리스트 등록 안내\n닉네임만 적어 주세요.", "서버 점검 중입니다", ""]) {
      assert.equal(await p.handle({ ...msg(ALICE, content), authorIsAdmin: true }, watch), "ignored");
    }
    // also without an allowed role: a notice gets no "no permission" answer
    assert.equal(await p.handle({ ...msg(ALICE, "공지입니다"), authorIsAdmin: true, roleIds: [] }, watch), "ignored");
    assert.deepEqual(said, []);
    assert.equal(api.submits.length, 0);
    assert.equal(outcome(await p.handle({ ...msg(ALICE, "Steve"), authorIsAdmin: true }, watch)).kind, "result");
    assert.equal(api.submits.length, 1);
    assert.equal(outcome(await p.handle(msg(BOB, "공지입니다"), watch)).kind, "invalid_name");
  });

  it("found on the list only after an unknown result: never makes the requester the owner", async () => {
    const links = new LinkStore(":memory:");
    const api: WhitelistApi = { submit: async () => ({ kind: "view", status: 200, view: { ...view("ADDED"), executed: null, reason: "PRESENT_ON_RECHECK" } }), status: async () => assert.fail("unexpected") };
    const alerts: string[] = [];
    const r = await proc(api, links, alerts).handle(msg(BOB, "Steve"), port);
    assert.equal(outcome(r).kind, "added_owner_unconfirmed");
    assert.equal(success(r), false);
    assert.equal(links.ownerOf("steve"), null);
    assert.equal(links.get("steve")?.status, "NEEDS_ADMIN");
    assert.equal(alerts.length, 1);
  });

  it("the records survive a restart (file database)", async () => {
    const file = join(dir, "links.db");
    const a = new LinkStore(file);
    await proc(new ServerLike(), a).handle(msg(ALICE, "Steve"), port);
    a.close();
    const b = new LinkStore(file);
    assert.equal(b.ownerOf("steve"), ALICE);
    const api = new ServerLike();
    const r = await proc(api, b).handle(msg(BOB, "Steve"), port);
    assert.equal(outcome(r).kind, "owned_by_other");
    assert.equal(api.submits.length, 0);
    b.close();
  });
});
