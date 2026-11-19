import type { WhitelistApi } from "./apiClient.ts";
import { parseNickname } from "./nickname.ts";
import { EMOJI, alertLine, notice, type Marker, type Notice, type Outcome } from "./messages.ts";
import type { Logger } from "./logger.ts";
import { nicknameKey, type Claimant, type LinkEvent, type LinkRegistry, type PlayerLink } from "./linkStore.ts";
import { WhitelistRequester, type RequestOutcome } from "./requester.ts";

// The whitelist channel logic, independent of discord.js (tests drive it with plain objects).
//
// Safety rules:
// - one Discord message = one requestId (dc-<channelId>-<messageId>); the API is idempotent on it, so sending the
//   SAME requestId again (transport error, bot restart, catch-up) never registers twice and never re-runs a
//   command whose result is uncertain.
// - the bot never sets retry:true. A member re-posts the nickname (new message = new requestId) to try again.
// - only ADDED, and ALREADY for the member who owns the name, are shown as success; PENDING / UNKNOWN never are.
// - the member who registered a name is recorded (LinkStore); a name owned by another member is refused, and a name
//   that was already on the whitelist is never handed to whoever asks first (NEEDS_ADMIN).
// - one name per member in the channel; more only through an admin (/닉네임 추가).

export interface IncomingMessage {
  id: string;
  guildId: string | null;
  channelId: string;
  authorId: string;
  /** bot, webhook or system message */
  automated: boolean;
  content: string;
  /** Discord username / server display name at the time of the message (stored with the link, never logged) */
  authorName: string | null;
  authorDisplayName: string | null;
  /** role IDs of the author in the guild; null if they could not be determined */
  roleIds: string[] | null;
  /** Discord Administrator permission or one of adminRoleIds (the same rule as the admin commands) */
  authorIsAdmin?: boolean;
  url: string;
}

export interface MessagePort {
  reply(text: string): Promise<void>;
  react(marker: Marker): Promise<void>;
  unreact(marker: Marker): Promise<void>;
}

export interface ProcessorOptions {
  guildId: string;
  channelIds: string[];
  allowedRoleIds: string[];
  serverId: string;
  api: WhitelistApi;
  /** who registered which nickname (ownership for later commands) */
  links: LinkRegistry;
  logger: Logger;
  alert?: (line: string) => Promise<void>;
  userCooldownMs?: number;
  pollTimeoutMs?: number;
  pollIntervalMs?: number;
  /** delays between sends of the same request after a transport error / 429 / 5xx */
  sendBackoffMs?: number[];
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type HandleResult = "ignored" | "duplicate" | { outcome: Outcome; notice: Notice };

export function requestIdFor(channelId: string, messageId: string): string {
  return `dc-${channelId}-${messageId}`;
}

const errText = (e: unknown) => String((e as Error)?.message ?? e);

export class WhitelistProcessor {
  readonly #o: ProcessorOptions & { userCooldownMs: number; now: () => number };
  readonly #requester: WhitelistRequester;
  readonly #channels: Set<string>;
  readonly #roles: Set<string>;
  /** message IDs being handled or handled in this process (gateway re-delivery, catch-up overlap) */
  readonly #seen = new Map<string, number>();
  /** member → time of the last accepted request; a member with a request in flight is in #busyUsers */
  readonly #lastByUser = new Map<string, number>();
  readonly #busyUsers = new Set<string>();

  constructor(o: ProcessorOptions) {
    this.#o = { ...o, userCooldownMs: o.userCooldownMs ?? 10_000, now: o.now ?? Date.now };
    this.#requester = new WhitelistRequester({
      api: o.api,
      logger: o.logger,
      ...(o.pollTimeoutMs !== undefined ? { pollTimeoutMs: o.pollTimeoutMs } : {}),
      ...(o.pollIntervalMs !== undefined ? { pollIntervalMs: o.pollIntervalMs } : {}),
      ...(o.sendBackoffMs !== undefined ? { sendBackoffMs: o.sendBackoffMs } : {}),
      ...(o.now !== undefined ? { now: o.now } : {}),
      ...(o.sleep !== undefined ? { sleep: o.sleep } : {}),
    });
    this.#channels = new Set(o.channelIds);
    this.#roles = new Set(o.allowedRoleIds);
  }

  /** whether this message belongs to the whitelist channel at all (used by catch-up before fetching members) */
  isWatched(m: Pick<IncomingMessage, "guildId" | "channelId" | "automated">): boolean {
    return !m.automated && m.guildId === this.#o.guildId && this.#channels.has(m.channelId);
  }

  /** already handled (or being handled) by this process: the periodic catch-up skips it */
  hasSeen(messageId: string): boolean {
    return this.#seen.has(messageId);
  }

  async handle(m: IncomingMessage, port: MessagePort): Promise<HandleResult> {
    if (!this.isWatched(m)) return "ignored";
    if (this.#seen.has(m.id)) return "duplicate";
    this.#remember(m.id);
    const log = { messageId: m.id, channelId: m.channelId, userId: m.authorId };

    const parsed = parseNickname(m.content);
    // Admins may write notices in the channel: their messages that are not a nickname get no answer at all.
    if (!parsed.ok && m.authorIsAdmin === true) {
      this.#o.logger.info("whitelist: admin message that is not a nickname — ignored", log);
      return "ignored";
    }
    if (m.roleIds === null || !m.roleIds.some((r) => this.#roles.has(r))) {
      this.#o.logger.info("whitelist: author lacks an allowed role", log);
      return this.#finish({ kind: "no_permission" }, m, port, false);
    }
    if (!parsed.ok) {
      this.#o.logger.info("whitelist: not a nickname", { ...log, reason: parsed.reason });
      return this.#finish({ kind: "invalid_name", reason: parsed.reason }, m, port, false);
    }
    const now = this.#o.now();
    const last = this.#lastByUser.get(m.authorId);
    const inFlight = this.#busyUsers.has(m.authorId);
    if (inFlight || (last !== undefined && now - last < this.#o.userCooldownMs)) {
      this.#o.logger.info("whitelist: member cooldown", { ...log, inFlight: String(inFlight) });
      const retryAfterSeconds = last === undefined ? 1 : Math.max(1, Math.ceil((this.#o.userCooldownMs - (now - last)) / 1000));
      return this.#finish({ kind: "cooldown", inFlight, retryAfterSeconds }, m, port, false);
    }
    this.#busyUsers.add(m.authorId);
    this.#lastByUser.set(m.authorId, now);
    try {
      const nickname = parsed.nickname;
      const claimant = this.#claimant(m, nickname);
      // Pre-checks on the bot's records, before anything is sent.
      let existing: PlayerLink | null;
      let mine: PlayerLink[];
      try {
        existing = this.#o.links.get(nickname);
        mine = this.#o.links.ownedBy(m.authorId);
      } catch (e) {
        this.#o.logger.error("whitelist: link store unreadable — not registering", { ...log, error: errText(e) });
        return await this.#finish({ kind: "storage_error", nickname }, m, port, false);
      }
      if (existing && existing.status === "OWNED" && existing.discordUserId !== m.authorId) {
        this.#o.logger.info("whitelist: nickname owned by another member — refused", { ...log, nickname });
        this.#safeRecord("REFUSED_OWNED_BY_OTHER", claimant);
        return await this.#finish({ kind: "owned_by_other", nickname }, m, port, false);
      }
      // One name per member: a member who already owns ANOTHER name gets more only through an admin.
      const other = mine.find((l) => l.nicknameKey !== nicknameKey(nickname));
      if (other) {
        this.#o.logger.info("whitelist: member already owns a nickname — refused (one per member)", { ...log, nickname });
        this.#safeRecord("REFUSED_LIMIT", claimant);
        return await this.#finish({ kind: "limit_reached", nickname, owned: other.nickname }, m, port, false);
      }
      await port.react(EMOJI.processing).catch(() => {});
      const requestId = requestIdFor(m.channelId, m.id);
      const r = await this.#requester.run({ requestId, serverId: this.#o.serverId, nickname, source: { guildId: this.#o.guildId, channelId: m.channelId, messageId: m.id, userId: m.authorId } }, log);
      const outcome = this.#link(toOutcome(r, nickname), claimant, log);
      return await this.#finish(outcome, m, port, true);
    } finally {
      this.#busyUsers.delete(m.authorId);
      this.#lastByUser.set(m.authorId, this.#o.now());
    }
  }

  /**
   * Record who registered the name, from the server's final answer:
   * - ADDED   → the member owns the name (OWNED).
   * - ALREADY → success only if the member already owns it; otherwise the name was on the whitelist before
   *             (another member, an admin, or before the bot) — never handed to this member: NEEDS_ADMIN, and the
   *             member is asked to check the name or ask an admin.
   */
  #link(outcome: Outcome, claimant: Claimant, log: Record<string, string>): Outcome {
    if (outcome.kind !== "result") return outcome;
    const { view } = outcome;
    const c: Claimant = { ...claimant, nickname: view.serverName ?? claimant.nickname };
    const now = this.#o.now();
    if (view.result === "ADDED" && view.reason === "PRESENT_ON_RECHECK") {
      // The result was unknown and the name was only found on the list afterwards: it may have got there another way,
      // so nobody becomes its owner automatically (an admin assigns it).
      try {
        const current = this.#o.links.get(c.nickname);
        if (current?.status === "OWNED" && current.discordUserId === c.discordUserId) return outcome;
        if (!current || current.status === "NEEDS_ADMIN") this.#o.links.markNeedsAdmin(c, now);
      } catch (e) {
        this.#o.logger.error("whitelist: link store failed on a rechecked result", { ...log, nickname: c.nickname, error: errText(e) });
      }
      return { kind: "added_owner_unconfirmed", nickname: c.nickname };
    }
    if (view.result === "ADDED") {
      try {
        const r = this.#o.links.claim(c, now);
        if (r.ok) return outcome;
        this.#o.logger.error("whitelist: added, but the name is linked to another member", { ...log, nickname: c.nickname });
      } catch (e) {
        this.#o.logger.error("whitelist: added, but the link could not be saved", { ...log, nickname: c.nickname, error: errText(e) });
      }
      return { kind: "added_unlinked", view, nickname: c.nickname };
    }
    if (view.result === "ALREADY") {
      try {
        const current = this.#o.links.get(c.nickname);
        if (current && current.status === "OWNED") {
          if (current.discordUserId === c.discordUserId) {
            this.#o.links.record("ALREADY_SAME_OWNER", c, now);
            return outcome;
          }
          this.#o.links.record("REFUSED_OWNED_BY_OTHER", c, now);
          return { kind: "owned_by_other", nickname: c.nickname };
        }
        this.#o.links.markNeedsAdmin(c, now);
      } catch (e) {
        this.#o.logger.error("whitelist: link store failed on ALREADY", { ...log, nickname: c.nickname, error: errText(e) });
      }
      return { kind: "already_unverified", nickname: c.nickname };
    }
    return outcome;
  }

  #claimant(m: IncomingMessage, nickname: string): Claimant {
    return { nickname, discordUserId: m.authorId, discordUsername: m.authorName, discordDisplayName: m.authorDisplayName, guildId: this.#o.guildId, channelId: m.channelId, messageId: m.id, requestId: requestIdFor(m.channelId, m.id) };
  }

  #safeRecord(event: LinkEvent, c: Claimant): void {
    try {
      this.#o.links.record(event, c, this.#o.now());
    } catch (e) {
      this.#o.logger.warn("whitelist: link event not recorded", { messageId: c.messageId, error: errText(e) });
    }
  }

  async #finish(outcome: Outcome, m: IncomingMessage, port: MessagePort, wasProcessing: boolean): Promise<HandleResult> {
    const n = notice(outcome);
    await port.reply(n.text).catch((e: unknown) => this.#o.logger.warn("whitelist: reply failed", { messageId: m.id, error: errText(e) }));
    if (wasProcessing) await port.unreact(EMOJI.processing).catch((e: unknown) => this.#o.logger.warn("whitelist: could not remove the processing reaction", { messageId: m.id, error: errText(e) }));
    await port.react(n.marker).catch((e: unknown) => this.#o.logger.warn("whitelist: could not add the result reaction", { messageId: m.id, error: errText(e) }));
    if (n.alert && this.#o.alert) {
      await this.#o.alert(alertLine(outcome, { messageUrl: m.url, userId: m.authorId })).catch((e: unknown) => this.#o.logger.warn("whitelist: alert failed", { error: errText(e) }));
    }
    return { outcome, notice: n };
  }

  #remember(id: string): void {
    this.#seen.set(id, this.#o.now());
    if (this.#seen.size > 5_000) {
      const oldest = this.#seen.keys().next().value;
      if (oldest !== undefined) this.#seen.delete(oldest);
    }
  }
}

export function toOutcome(r: RequestOutcome, nickname: string): Outcome {
  switch (r.kind) {
    case "view":
      return { kind: "result", view: r.view, nickname };
    case "unreachable":
      return { kind: "unreachable" };
    case "pending_timeout":
      return { kind: "pending_timeout", nickname };
    case "setup_error":
      return { kind: "setup_error", status: r.status, code: r.code };
  }
}
