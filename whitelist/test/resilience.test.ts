import { describe, it } from "node:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { REST } from "discord.js";
import assert from "node:assert/strict";
import { cachedLookup, createRestAgent, retryingConnector, startRestKeepWarm, type LookupDeps } from "../src/restAgent.ts";
import { needsCatchUp } from "../src/catchUp.ts";
import { EMOJI } from "../src/messages.ts";

const timeoutErr = () => Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" });
type Result = { err: Error | null; socket: string | null };
const run = (answers: Result[], attempts?: number) =>
  new Promise<{ out: Result; calls: number }>((resolve) => {
    let calls = 0;
    const connect = (_o: unknown, cb: (e: Error | null, s: string | null) => void) => {
      const a = answers[calls++]!;
      cb(a.err, a.socket);
    };
    retryingConnector(connect, attempts)({}, (err, socket) => resolve({ out: { err, socket }, calls }));
  });

describe("REST connector retry", () => {
  it("a stalled connection is tried again and the working one is used", async () => {
    const { out, calls } = await run([{ err: timeoutErr(), socket: null }, { err: null, socket: "s" }]);
    assert.deepEqual(out, { err: null, socket: "s" });
    assert.equal(calls, 2);
  });

  it("gives up after the allowed attempts and reports the timeout", async () => {
    const { out, calls } = await run([{ err: timeoutErr(), socket: null }, { err: timeoutErr(), socket: null }, { err: timeoutErr(), socket: null }, { err: null, socket: "never" }], 3);
    assert.equal((out.err as NodeJS.ErrnoException).code, "UND_ERR_CONNECT_TIMEOUT");
    assert.equal(calls, 3);
  });

  it("other connection errors are not retried", async () => {
    const refused = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
    const { out, calls } = await run([{ err: refused, socket: null }, { err: null, socket: "never" }]);
    assert.equal(out.err, refused);
    assert.equal(calls, 1);
  });
});

describe("name lookup for Discord connections", () => {
  const ask = (lookup: ReturnType<typeof cachedLookup>, all = false) =>
    new Promise<{ err: Error | null; address: unknown }>((resolve) => lookup("discord.com", { all }, (err, address) => resolve({ err, address })));
  const deps = (o: Partial<LookupDeps> & { clock?: { t: number } } = {}) => {
    const calls = { resolve: 0, system: 0 };
    const clock = o.clock ?? { t: 0 };
    const d: LookupDeps = {
      resolve: async (h) => (calls.resolve++, o.resolve ? o.resolve(h) : ["1.1.1.1", "2.2.2.2"]),
      system: async (h) => (calls.system++, o.system ? o.system(h) : ["9.9.9.9"]),
      now: () => clock.t,
    };
    return { d, calls, clock };
  };

  it("uses the direct DNS answer and does not touch the OS lookup; the answer is cached", async () => {
    const { d, calls } = deps();
    const lookup = cachedLookup(d, 1000, 50);
    assert.deepEqual(await ask(lookup), { err: null, address: "1.1.1.1" });
    assert.deepEqual((await ask(lookup, true)).address, [{ address: "1.1.1.1", family: 4 }, { address: "2.2.2.2", family: 4 }]);
    assert.deepEqual(calls, { resolve: 1, system: 0 });
  });

  it("a DNS failure after the cache expired keeps using the last known address", async () => {
    let fail = false;
    const clock = { t: 0 };
    const { d, calls } = deps({ clock, resolve: async () => { if (fail) throw new Error("SERVFAIL"); return ["1.1.1.1"]; } });
    const lookup = cachedLookup(d, 1000, 50);
    await ask(lookup);
    fail = true;
    clock.t = 5000;
    assert.deepEqual(await ask(lookup), { err: null, address: "1.1.1.1" });
    assert.equal(calls.system, 0);
  });

  it("a hanging DNS query is cut off; without a known address the OS lookup is the last resort", async () => {
    const { d, calls } = deps({ resolve: () => new Promise(() => {}) });
    assert.deepEqual(await ask(cachedLookup(d, 1000, 20)), { err: null, address: "9.9.9.9" });
    assert.equal(calls.system, 1);
  });

  it("no source answers: the connection fails with an error, no address is invented", async () => {
    const { d } = deps({ resolve: async () => { throw new Error("SERVFAIL"); }, system: async () => { throw new Error("ENOTFOUND"); } });
    const r = await ask(cachedLookup(d, 1000, 20));
    assert.match(String(r.err?.message), /SERVFAIL/);
  });
});

describe("catch-up selection", () => {
  const since = 1_000;
  const msg = (over: Partial<Parameters<typeof needsCatchUp>[0]> = {}) => ({ createdTimestamp: 2_000, authorIsBot: false, myReactions: [] as string[], ...over });

  it("answers a recent member message the bot never reacted to", () => assert.equal(needsCatchUp(msg(), since), true));
  it("answers again when only ⏳ is left (the bot stopped mid-request)", () => assert.equal(needsCatchUp(msg({ myReactions: [EMOJI.processing] }), since), true));
  it("skips messages with a result reaction", () => {
    for (const r of [EMOJI.success, EMOJI.failure, EMOJI.hold, EMOJI.warning, EMOJI.denied]) assert.equal(needsCatchUp(msg({ myReactions: [r] }), since), false, r);
  });
  it("skips old messages and the bot's own messages", () => {
    assert.equal(needsCatchUp(msg({ createdTimestamp: 999 }), since), false);
    assert.equal(needsCatchUp(msg({ authorIsBot: true }), since), false);
  });
});

describe("REST keep-warm", () => {
  it("pings at once and on the interval, never overlaps, reports failures without throwing", async () => {
    let pings = 0;
    const problems: string[] = [];
    const stop = startRestKeepWarm(
      async () => {
        pings++;
        if (pings === 2) throw new Error("stalled");
      },
      (e) => problems.push(e),
      10,
    );
    await new Promise((r) => setTimeout(r, 60));
    stop();
    const seen = pings;
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(seen >= 3);
    assert.equal(pings, seen);
    assert.deepEqual(problems, ["stalled"]);
  });
});

describe("Discord REST behaviour with the bot's agent (loopback fake of the Discord API)", () => {
  const serve = async (handler: (n: number, req: IncomingMessage, res: ServerResponse) => void) => {
    let n = 0;
    const server = createServer((req, res) => handler(++n, req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const agent = createRestAgent();
    const rest = new REST({ version: "10", api: `http://127.0.0.1:${port}`, agent, retries: 2, timeout: 500 }).setToken("test");
    return { rest, calls: () => n, close: async () => { await agent.close(); server.closeAllConnections(); server.close(); } };
  };
  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };

  it("429: waits for retry_after and repeats the request once; the caller gets the answer", async () => {
    const s = await serve((n, _q, res) => (n === 1 ? json(res, 429, { message: "rate limited", retry_after: 0.05, global: false }, { "retry-after": "1", "x-ratelimit-scope": "user" }) : json(res, 200, { ok: true })));
    assert.deepEqual(await s.rest.get("/gateway"), { ok: true });
    assert.equal(s.calls(), 2);
    await s.close();
  });

  it("a dropped connection and a server that never answers end in an error for the caller instead of hanging", async () => {
    const s = await serve((_n, req) => void req.socket.destroy());
    await assert.rejects(s.rest.get("/gateway"));
    await s.close();
    const silent = await serve(() => {});
    await assert.rejects(silent.rest.get("/gateway"));
    assert.equal(silent.calls(), 3);
    await silent.close();
  });

  it("the agent closes cleanly when the bot stops", async () => {
    const s = await serve((_n, _q, res) => json(res, 200, { ok: true }));
    await s.rest.get("/gateway");
    await s.close();
  });
});
