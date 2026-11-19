import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ApiTransportError, type ApiReply, type WhitelistApi, type WhitelistRequestBody, type WhitelistView } from "../src/apiClient.ts";
import { WhitelistProcessor, type IncomingMessage, type MessagePort } from "../src/processor.ts";
import { silentLogger } from "../src/logger.ts";
import { LinkStore, type LinkRegistry } from "../src/linkStore.ts";
import { EMOJI, type Outcome } from "../src/messages.ts";

const GUILD = "100000000000000001";
const CHANNEL = "100000000000000002";
const ROLE = "100000000000000003";
const USER = "100000000000000004";

function view(result: WhitelistView["result"], over: Partial<WhitelistView> = {}): WhitelistView {
  const final = result !== "PENDING";
  return { requestId: "x", result, final, executed: result === "ADDED" || result === "ALREADY" || result === "NOT_FOUND" ? true : result === "UNKNOWN" || result === "PENDING" ? null : false, reason: null, serverName: null, whitelistEnforced: true, attempts: 1, ...over };
}

type Step = ApiReply | Error;
class FakeApi implements WhitelistApi {
  submits: WhitelistRequestBody[] = [];
  statuses: string[] = [];
  submitSteps: Step[];
  statusSteps: Step[];
  constructor(submitSteps: Step[], statusSteps: Step[] = []) {
    this.submitSteps = submitSteps;
    this.statusSteps = statusSteps;
  }
  async submit(body: WhitelistRequestBody): Promise<ApiReply> {
    this.submits.push(body);
    const s = this.submitSteps.shift();
    if (!s) throw new Error("unexpected submit");
    if (s instanceof Error) throw s;
    return s;
  }
  async status(requestId: string): Promise<ApiReply> {
    this.statuses.push(requestId);
    const s = this.statusSteps.shift();
    if (!s) throw new Error("unexpected status");
    if (s instanceof Error) throw s;
    return s;
  }
}

function fakePort() {
  const log: string[] = [];
  const port: MessagePort = {
    reply: async (t) => void log.push(`reply:${t}`),
    react: async (m) => void log.push(`react:${m}`),
    unreact: async (m) => void log.push(`unreact:${m}`),
  };
  return { port, log };
}

let seq = 0;
function msg(over: Partial<IncomingMessage> = {}): IncomingMessage {
  seq++;
  return { id: `2000000000000000${String(seq).padStart(2, "0")}`, guildId: GUILD, channelId: CHANNEL, authorId: USER, automated: false, content: "Steve", authorName: "steve_fan", authorDisplayName: "스티브", roleIds: [ROLE], url: "https://discord.com/channels/x/y/z", ...over };
}

function setup(api: FakeApi, o: { clock?: { t: number }; alerts?: string[]; cooldownMs?: number; links?: LinkRegistry } = {}) {
  const clock = o.clock ?? { t: 1_000_000 };
  const p = new WhitelistProcessor({
    guildId: GUILD,
    channelIds: [CHANNEL],
    allowedRoleIds: [ROLE],
    serverId: "paper-main",
    api,
    links: o.links ?? new LinkStore(":memory:"),
    logger: silentLogger,
    userCooldownMs: o.cooldownMs ?? 0,
    pollTimeoutMs: 30_000,
    pollIntervalMs: 3_000,
    sendBackoffMs: [1, 1],
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
    ...(o.alerts ? { alert: async (l: string) => void o.alerts!.push(l) } : {}),
  });
  return p;
}

const outcomeOf = (r: Awaited<ReturnType<WhitelistProcessor["handle"]>>): Outcome => {
  assert.equal(typeof r, "object");
  return (r as { outcome: Outcome }).outcome;
};

describe("WhitelistProcessor", () => {
  it("ADDED: one POST with requestId dc-<channel>-<message>, source IDs, success reply, ⏳ replaced by ✅", async () => {
    const api = new FakeApi([{ kind: "view", status: 200, view: view("ADDED", { serverName: "Steve" }) }]);
    const { port, log } = fakePort();
    const m = msg({ content: "  Steve  " });
    const r = await setup(api).handle(m, port);
    assert.equal(api.submits.length, 1);
    assert.deepEqual(api.submits[0], { requestId: `dc-${CHANNEL}-${m.id}`, serverId: "paper-main", nickname: "Steve", source: { guildId: GUILD, channelId: CHANNEL, messageId: m.id, userId: USER } });
    assert.equal((r as { notice: { success: boolean } }).notice.success, true);
    assert.deepEqual(log, [`react:${EMOJI.processing}`, "reply:✅ **Steve** 님을 화이트리스트에 등록했습니다.", `unreact:${EMOJI.processing}`, `react:${EMOJI.success}`]);
  });

  it("ignores other guilds/channels, bots/webhooks; a re-delivered message is handled once", async () => {
    const api = new FakeApi([{ kind: "view", status: 200, view: view("ADDED") }]);
    const p = setup(api);
    const { port, log } = fakePort();
    assert.equal(await p.handle(msg({ channelId: "999999999999999999" }), port), "ignored");
    assert.equal(await p.handle(msg({ guildId: "999999999999999999" }), port), "ignored");
    assert.equal(await p.handle(msg({ guildId: null }), port), "ignored");
    assert.equal(await p.handle(msg({ automated: true }), port), "ignored");
    assert.deepEqual(log, []);
    const m = msg();
    const [a, b] = await Promise.all([p.handle(m, port), p.handle(m, port)]);
    assert.equal([a, b].filter((x) => x === "duplicate").length, 1);
    assert.equal(api.submits.length, 1);
  });

  it("no allowed role (or roles unknown): refused, nothing sent", async () => {
    const api = new FakeApi([]);
    const p = setup(api);
    const { port, log } = fakePort();
    assert.equal(outcomeOf(await p.handle(msg({ roleIds: ["555555555555555555"] }), port)).kind, "no_permission");
    assert.equal(outcomeOf(await p.handle(msg({ roleIds: null }), port)).kind, "no_permission");
    assert.equal(api.submits.length, 0);
    assert.ok(log.includes(`react:${EMOJI.denied}`));
  });

  it("not a single valid nickname: refused locally, nothing sent (injection attempts included)", async () => {
    const api = new FakeApi([]);
    const p = setup(api);
    for (const content of ["", "St", "Steve Alex", "Steve\nop Steve", "Steve;op", "@everyone", "<@123>", "a".repeat(17), "스티브", "Steve\r\nstop"]) {
      const { port } = fakePort();
      assert.equal(outcomeOf(await p.handle(msg({ content }), port)).kind, "invalid_name", content);
    }
    assert.equal(api.submits.length, 0);
  });

  it("202 PENDING → polls GET with the same requestId until final", async () => {
    const api = new FakeApi([{ kind: "view", status: 202, view: view("PENDING") }], [{ kind: "view", status: 202, view: view("PENDING") }, { kind: "view", status: 200, view: view("ADDED") }]);
    const m = msg();
    const r = outcomeOf(await setup(api).handle(m, fakePort().port));
    assert.equal(r.kind === "result" && r.view.result, "ADDED");
    assert.deepEqual(api.statuses, [`dc-${CHANNEL}-${m.id}`, `dc-${CHANNEL}-${m.id}`]);
  });

  it("still PENDING after the polling budget: pending_timeout, never success, admin alerted", async () => {
    const pending: ApiReply = { kind: "view", status: 202, view: view("PENDING") };
    const api = new FakeApi([pending], Array.from({ length: 20 }, () => pending));
    const alerts: string[] = [];
    const r = await setup(api, { alerts }).handle(msg(), fakePort().port);
    assert.equal(outcomeOf(r).kind, "pending_timeout");
    assert.equal((r as { notice: { success: boolean } }).notice.success, false);
    assert.equal(alerts.length, 1);
    assert.ok(api.statuses.length <= 11);
  });

  it("transport error / 503: the SAME request is sent again (idempotent), never with retry:true", async () => {
    const api = new FakeApi([new ApiTransportError("CONNECT", "ECONNREFUSED"), { kind: "unavailable", status: 503 }, { kind: "view", status: 200, view: view("ADDED") }]);
    const r = outcomeOf(await setup(api).handle(msg(), fakePort().port));
    assert.equal(r.kind === "result" && r.view.result, "ADDED");
    assert.equal(api.submits.length, 3);
    assert.equal(new Set(api.submits.map((b) => JSON.stringify(b))).size, 1);
    assert.ok(api.submits.every((b) => !("retry" in b)));
  });

  it("API never reachable: unreachable (not success), admin alerted", async () => {
    const api = new FakeApi([new ApiTransportError("CONNECT", "x"), new ApiTransportError("TIMEOUT", "x"), new ApiTransportError("CONNECT", "x")]);
    const alerts: string[] = [];
    const r = await setup(api, { alerts }).handle(msg(), fakePort().port);
    assert.equal(outcomeOf(r).kind, "unreachable");
    assert.equal(alerts.length, 1);
  });

  it("401 / 409 / 400: setup_error, not retried, admin alerted without ping", async () => {
    for (const [status, code] of [[401, null], [409, "CONFLICT"], [400, "INVALID_REQUEST"]] as const) {
      const api = new FakeApi([{ kind: "rejected", status, code }]);
      const alerts: string[] = [];
      const r = outcomeOf(await setup(api, { alerts }).handle(msg(), fakePort().port));
      assert.equal(r.kind, "setup_error");
      assert.equal(api.submits.length, 1);
      assert.equal(alerts.length, 1);
    }
  });

  it("every API result: only ADDED counts as success (ALREADY without an owner record does not); UNKNOWN / FAILED alert the admin", async () => {
    const expected: Record<string, { success: boolean; alert: boolean }> = {
      ADDED: { success: true, alert: false },
      ALREADY: { success: false, alert: true },
      INVALID_NAME: { success: false, alert: false },
      NOT_FOUND: { success: false, alert: false },
      SERVER_OFFLINE: { success: false, alert: false },
      BUSY: { success: false, alert: false },
      NOT_OWNER: { success: false, alert: false },
      UNKNOWN: { success: false, alert: true },
      FAILED: { success: false, alert: true },
    };
    for (const [result, want] of Object.entries(expected)) {
      const api = new FakeApi([{ kind: "view", status: result === "INVALID_NAME" ? 422 : 200, view: view(result as WhitelistView["result"]) }]);
      const alerts: string[] = [];
      const r = (await setup(api, { alerts }).handle(msg(), fakePort().port)) as { notice: { success: boolean } };
      assert.equal(r.notice.success, want.success, result);
      assert.equal(alerts.length, want.alert ? 1 : 0, result);
    }
  });

  it("member cooldown: a second message right after is refused without sending; later it is accepted", async () => {
    const clock = { t: 1_000_000 };
    const api = new FakeApi([{ kind: "view", status: 200, view: view("ADDED") }, { kind: "view", status: 200, view: view("ADDED") }]);
    const p = setup(api, { clock, cooldownMs: 10_000 });
    await p.handle(msg(), fakePort().port);
    assert.equal(outcomeOf(await p.handle(msg({ content: "steve" }), fakePort().port)).kind, "cooldown");
    clock.t += 10_000;
    assert.equal(outcomeOf(await p.handle(msg({ content: "steve" }), fakePort().port)).kind, "result");
    assert.equal(api.submits.length, 2);
  });

  it("a failing Discord reply/reaction does not break processing", async () => {
    const api = new FakeApi([{ kind: "view", status: 200, view: view("ADDED") }]);
    const port: MessagePort = { reply: async () => Promise.reject(new Error("50013")), react: async () => Promise.reject(new Error("x")), unreact: async () => Promise.reject(new Error("x")) };
    const r = outcomeOf(await setup(api).handle(msg(), port));
    assert.equal(r.kind === "result" && r.view.result, "ADDED");
  });
});
