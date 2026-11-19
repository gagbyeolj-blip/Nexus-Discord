import { request } from "node:http";

// Client for the Server-Nexus whitelist local API (whitelist.v1, docs/MINECRAFT_WHITELIST_API.md in Server-Nexus).
// node:http on purpose: full control of the headers — Host is 127.0.0.1:<port>, no Origin header (the API refuses
// browser-style requests), the token only in the Authorization header and never in a log or an error message.

export type WhitelistResult = "ADDED" | "ALREADY" | "REMOVED" | "NOT_WHITELISTED" | "INVALID_NAME" | "NOT_FOUND" | "SERVER_OFFLINE" | "BUSY" | "NOT_OWNER" | "PENDING" | "UNKNOWN" | "FAILED";

export interface WhitelistView {
  requestId: string;
  result: WhitelistResult;
  final: boolean;
  executed: boolean | null;
  reason: string | null;
  serverName: string | null;
  whitelistEnforced: boolean | null;
  attempts: number | null;
}

export interface WhitelistRequestBody {
  requestId: string;
  /** default add */
  action?: "add" | "remove";
  serverId: string;
  nickname: string;
  source: { guildId: string; channelId: string; messageId: string; userId: string };
}

export type ApiReply =
  | { kind: "view"; status: number; view: WhitelistView }
  /** 400 / 401 / 403 / 404 / 405 / 409 / 413 / 415 / unexpected body — a bot or setup problem, never retried */
  | { kind: "rejected"; status: number; code: string | null }
  /** 429 / 5xx — the request was not handled; safe to send again with the same requestId */
  | { kind: "unavailable"; status: number };

/** The API could not be reached or did not answer (connection refused, timeout, broken response). */
export class ApiTransportError extends Error {
  readonly kind: "CONNECT" | "TIMEOUT" | "PROTOCOL";
  constructor(kind: "CONNECT" | "TIMEOUT" | "PROTOCOL", message: string) {
    super(message);
    this.kind = kind;
  }
}

const RESULTS: ReadonlySet<string> = new Set(["ADDED", "ALREADY", "REMOVED", "NOT_WHITELISTED", "INVALID_NAME", "NOT_FOUND", "SERVER_OFFLINE", "BUSY", "NOT_OWNER", "PENDING", "UNKNOWN", "FAILED"]);

function toView(body: unknown): WhitelistView | null {
  if (body === null || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  if (typeof b.result !== "string" || !RESULTS.has(b.result) || typeof b.final !== "boolean") return null;
  return {
    requestId: typeof b.requestId === "string" ? b.requestId : "",
    result: b.result as WhitelistResult,
    final: b.final,
    executed: typeof b.executed === "boolean" ? b.executed : null,
    reason: typeof b.reason === "string" ? b.reason : null,
    serverName: typeof b.serverName === "string" ? b.serverName : null,
    whitelistEnforced: typeof b.whitelistEnforced === "boolean" ? b.whitelistEnforced : null,
    attempts: typeof b.attempts === "number" ? b.attempts : null,
  };
}

export interface WhitelistApi {
  submit(body: WhitelistRequestBody): Promise<ApiReply>;
  status(requestId: string): Promise<ApiReply>;
}

export class WhitelistApiClient implements WhitelistApi {
  readonly #port: number;
  readonly #token: string;
  readonly #timeoutMs: number;

  constructor(o: { port: number; token: string; timeoutMs?: number }) {
    this.#port = o.port;
    this.#token = o.token;
    this.#timeoutMs = o.timeoutMs ?? 30_000;
  }

  submit(body: WhitelistRequestBody): Promise<ApiReply> {
    return this.#call("POST", "/v1/whitelist/requests", JSON.stringify(body));
  }

  status(requestId: string): Promise<ApiReply> {
    return this.#call("GET", `/v1/whitelist/requests/${encodeURIComponent(requestId)}`);
  }

  #call(method: "GET" | "POST", path: string, body?: string): Promise<ApiReply> {
    return new Promise<ApiReply>((resolve, reject) => {
      const headers: Record<string, string> = { host: `127.0.0.1:${this.#port}`, authorization: `Bearer ${this.#token}`, accept: "application/json" };
      if (body !== undefined) {
        headers["content-type"] = "application/json";
        headers["content-length"] = String(Buffer.byteLength(body));
      }
      let settled = false;
      const fail = (e: ApiTransportError) => {
        if (!settled) {
          settled = true;
          reject(e);
        }
      };
      const req = request({ host: "127.0.0.1", port: this.#port, method, path, headers, timeout: this.#timeoutMs }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => {
          text += c;
          if (text.length > 65_536) {
            req.destroy();
            fail(new ApiTransportError("PROTOCOL", "response too large"));
          }
        });
        res.on("error", () => fail(new ApiTransportError("PROTOCOL", "response stream error")));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          const status = res.statusCode ?? 0;
          let parsed: unknown = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            parsed = null;
          }
          if (status === 429 || status >= 500) return resolve({ kind: "unavailable", status });
          const view = status === 200 || status === 202 || status === 422 ? toView(parsed) : null;
          if (view) return resolve({ kind: "view", status, view });
          const code = parsed && typeof parsed === "object" && typeof (parsed as Record<string, unknown>).result === "string" ? ((parsed as Record<string, unknown>).result as string) : null;
          resolve({ kind: "rejected", status, code });
        });
      });
      req.on("timeout", () => {
        req.destroy();
        fail(new ApiTransportError("TIMEOUT", `no answer within ${this.#timeoutMs} ms`));
      });
      req.on("error", (e: NodeJS.ErrnoException) => fail(new ApiTransportError(e.code === "ECONNREFUSED" || e.code === "ECONNRESET" ? "CONNECT" : "PROTOCOL", e.code ?? "request error")));
      if (body !== undefined) req.write(body);
      req.end();
    });
  }
}
