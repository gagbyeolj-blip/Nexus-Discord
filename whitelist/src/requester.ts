import { ApiTransportError, type ApiReply, type WhitelistApi, type WhitelistRequestBody, type WhitelistView } from "./apiClient.ts";
import type { Logger } from "./logger.ts";

// Sends one whitelist request and waits for its final result — shared by the channel processor and the admin
// commands. The same requestId is sent again after a transport error / 429 / 5xx (idempotent on the API side);
// retry:true is never used; a result still PENDING after the polling budget is reported as such (never success).

export type RequestOutcome =
  | { kind: "view"; view: WhitelistView }
  | { kind: "unreachable" }
  | { kind: "pending_timeout" }
  | { kind: "setup_error"; status: number; code: string | null };

export interface RequesterOptions {
  api: WhitelistApi;
  logger: Logger;
  pollTimeoutMs?: number;
  pollIntervalMs?: number;
  /** delays between sends of the same request after a transport error / 429 / 5xx */
  sendBackoffMs?: number[];
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class WhitelistRequester {
  readonly #o: Required<RequesterOptions>;

  constructor(o: RequesterOptions) {
    this.#o = {
      pollTimeoutMs: 300_000,
      pollIntervalMs: 3_000,
      sendBackoffMs: [2_000, 5_000, 10_000],
      now: Date.now,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      ...o,
    };
  }

  async run(body: WhitelistRequestBody, log: Record<string, string>): Promise<RequestOutcome> {
    const ctx = { ...log, requestId: body.requestId, action: body.action ?? "add", nickname: body.nickname };
    this.#o.logger.info("whitelist: request", ctx);
    const first = await this.#send(() => this.#o.api.submit(body), ctx);
    if (first === null) return { kind: "unreachable" };
    if (first.kind === "rejected") return this.#rejected(first, ctx);
    let view: WhitelistView = first.view;
    const deadline = this.#o.now() + this.#o.pollTimeoutMs;
    while (!view.final) {
      if (this.#o.now() >= deadline) {
        this.#o.logger.warn("whitelist: still pending, giving up polling", ctx);
        return { kind: "pending_timeout" };
      }
      await this.#o.sleep(this.#o.pollIntervalMs);
      const next = await this.#send(() => this.#o.api.status(body.requestId), ctx);
      if (next === null) return { kind: "pending_timeout" };
      if (next.kind === "rejected") return this.#rejected(next, ctx);
      view = next.view;
    }
    this.#o.logger.info("whitelist: result", { ...ctx, result: view.result, reason: view.reason ?? "-", executed: String(view.executed), whitelistEnforced: String(view.whitelistEnforced) });
    if (view.whitelistEnforced === false && (view.result === "ADDED" || view.result === "ALREADY")) {
      this.#o.logger.warn("whitelist: server.properties white-list=false — the whitelist is not enforced", ctx);
    }
    return { kind: "view", view };
  }

  #rejected(r: Extract<ApiReply, { kind: "rejected" }>, log: Record<string, string>): RequestOutcome {
    this.#o.logger.error("whitelist: API refused the request (setup or bot problem)", { ...log, status: String(r.status), code: r.code ?? "-" });
    return { kind: "setup_error", status: r.status, code: r.code };
  }

  /** null = gave up */
  async #send(call: () => Promise<ApiReply>, log: Record<string, string>): Promise<Exclude<ApiReply, { kind: "unavailable" }> | null> {
    const delays = this.#o.sendBackoffMs;
    for (let attempt = 0; ; attempt++) {
      let problem: string;
      try {
        const r = await call();
        if (r.kind !== "unavailable") return r;
        problem = `http ${r.status}`;
      } catch (e) {
        if (!(e instanceof ApiTransportError)) throw e;
        problem = `${e.kind}: ${e.message}`;
      }
      const delay = delays[attempt];
      this.#o.logger.warn("whitelist: API not available", { ...log, problem, attempt: String(attempt + 1), willRetry: String(delay !== undefined) });
      if (delay === undefined) return null;
      await this.#o.sleep(delay);
    }
  }
}
