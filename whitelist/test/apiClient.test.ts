import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ApiTransportError, WhitelistApiClient } from "../src/apiClient.ts";

// The client against a throwaway loopback HTTP server (OS-assigned port).

const TOKEN = "k".repeat(40);
const servers: Server[] = [];
after(() => {
  for (const s of servers) s.close();
});

async function serve(handler: (method: string, url: string, headers: IncomingHttpHeaders, body: string) => { status: number; body?: unknown; raw?: string } | "hang") {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const out = handler(req.method ?? "", req.url ?? "", req.headers, body);
      if (out === "hang") return;
      res.writeHead(out.status, { "content-type": "application/json" });
      res.end(out.raw ?? (out.body === undefined ? "" : JSON.stringify(out.body)));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
}

const ADDED = { requestId: "dc-1-2", result: "ADDED", final: true, executed: true, reason: "ADDED", message: null, confirmedBy: "console", serverName: "Steve", whitelistEnforced: true, attempts: 1 };
const body = { requestId: "dc-1-2", serverId: "paper-main", nickname: "Steve", source: { guildId: "1", channelId: "1", messageId: "2", userId: "3" } };

describe("WhitelistApiClient", () => {
  it("POST: bearer token, JSON, Host 127.0.0.1:<port>, no Origin; parses the view", async () => {
    let seen: { method: string; url: string; headers: IncomingHttpHeaders; body: string } | null = null;
    const port = await serve((method, url, headers, b) => {
      seen = { method, url, headers, body: b };
      return { status: 200, body: ADDED };
    });
    const r = await new WhitelistApiClient({ port, token: TOKEN }).submit(body);
    assert.deepEqual(r, { kind: "view", status: 200, view: { requestId: "dc-1-2", result: "ADDED", final: true, executed: true, reason: "ADDED", serverName: "Steve", whitelistEnforced: true, attempts: 1 } });
    const s = seen as unknown as { method: string; url: string; headers: IncomingHttpHeaders; body: string };
    assert.equal(s.method, "POST");
    assert.equal(s.url, "/v1/whitelist/requests");
    assert.equal(s.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(s.headers["content-type"], "application/json");
    assert.equal(s.headers.host, `127.0.0.1:${port}`);
    assert.equal(s.headers.origin, undefined);
    assert.deepEqual(JSON.parse(s.body), body);
  });

  it("GET: encodes the requestId; 202 PENDING view; 422 INVALID_NAME view", async () => {
    const urls: string[] = [];
    const port = await serve((_m, url) => {
      urls.push(url);
      return url.endsWith("bad") ? { status: 422, body: { ...ADDED, result: "INVALID_NAME", executed: false } } : { status: 202, body: { ...ADDED, result: "PENDING", final: false, executed: null } };
    });
    const c = new WhitelistApiClient({ port, token: TOKEN });
    const r = await c.status("dc-1-2");
    assert.equal(r.kind === "view" && r.view.result, "PENDING");
    assert.equal((await c.status("bad")).kind, "view");
    assert.equal(urls[0], "/v1/whitelist/requests/dc-1-2");
  });

  it("401 / 409 / 404 → rejected (with code); 429 / 500 → unavailable; garbage 200 → rejected", async () => {
    const answers = [{ status: 401, body: { error: "unauthorized" } }, { status: 409, body: { result: "CONFLICT" } }, { status: 404, body: { error: "not found" } }, { status: 429 }, { status: 500 }, { status: 200, raw: "not json" }];
    const port = await serve(() => answers.shift()!);
    const c = new WhitelistApiClient({ port, token: TOKEN });
    assert.deepEqual(await c.submit(body), { kind: "rejected", status: 401, code: null });
    assert.deepEqual(await c.submit(body), { kind: "rejected", status: 409, code: "CONFLICT" });
    assert.deepEqual(await c.status("x"), { kind: "rejected", status: 404, code: null });
    assert.deepEqual(await c.submit(body), { kind: "unavailable", status: 429 });
    assert.deepEqual(await c.submit(body), { kind: "unavailable", status: 500 });
    assert.deepEqual(await c.submit(body), { kind: "rejected", status: 200, code: null });
  });

  it("connection refused → CONNECT; no answer → TIMEOUT; the token is not in the error", async () => {
    const closed = await serve(() => ({ status: 200 }));
    servers.pop()!.close();
    await assert.rejects(new WhitelistApiClient({ port: closed, token: TOKEN }).submit(body), (e: unknown) => e instanceof ApiTransportError && e.kind === "CONNECT" && !e.message.includes(TOKEN));
    const port = await serve(() => "hang");
    await assert.rejects(new WhitelistApiClient({ port, token: TOKEN, timeoutMs: 200 }).submit(body), (e: unknown) => e instanceof ApiTransportError && e.kind === "TIMEOUT");
  });
});
