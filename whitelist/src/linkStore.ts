import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Who registered which Minecraft nickname (bot-side SQLite, node:sqlite — no dependency).
//
// - The Discord user ID is the key of ownership (names change; IDs do not). The Discord username / server display
//   name at registration time are stored as snapshots for admins.
// - OWNED: the name belongs to discord_user_id — registered by that member in the whitelist channel (server answered
//   ADDED), or assigned by an admin with /닉네임 추가 (registered_by = the admin). Later commands such as a nickname
//   change must check ownerOf() and allow only this user.
// - NEEDS_ADMIN: the name was ALREADY on the whitelist (added before the bot, or by an admin) — the bot cannot know
//   whose it is, so nobody owns it until an admin assigns it. discord_user_id is the last claimant.
// - One name per member through the channel (ownedBy()); an admin may give a member more names.
// - Every decision is also appended to player_link_events (history; never updated).

export type LinkStatus = "OWNED" | "NEEDS_ADMIN";

export interface PlayerLink {
  nicknameKey: string;
  nickname: string;
  status: LinkStatus;
  discordUserId: string;
  discordUsername: string | null;
  discordDisplayName: string | null;
  /** who made the link: the member themself, or the admin who assigned it */
  registeredBy: string;
  guildId: string;
  channelId: string;
  messageId: string;
  requestId: string;
  createdAt: number;
  updatedAt: number;
}

export interface Claimant {
  nickname: string;
  discordUserId: string;
  discordUsername: string | null;
  discordDisplayName: string | null;
  guildId: string;
  channelId: string;
  /** the Discord message ID, or the interaction ID of an admin command */
  messageId: string;
  requestId: string;
}

export type LinkEvent =
  | "LINKED"
  | "ALREADY_SAME_OWNER"
  | "ALREADY_NEEDS_ADMIN"
  | "REFUSED_OWNED_BY_OTHER"
  | "REFUSED_LIMIT"
  | "LINK_CONFLICT"
  | "ADMIN_ASSIGNED"
  | "ADMIN_REMOVED";

/** What the processor and the admin commands need (tests use the real store on :memory:). */
export interface LinkRegistry {
  get(nickname: string): PlayerLink | null;
  /** names OWNED by a member */
  ownedBy(discordUserId: string): PlayerLink[];
  /** server answered ADDED for the member's own message: the member owns the name. Refused if another user owns it. */
  claim(c: Claimant, now: number): { ok: true; link: PlayerLink } | { ok: false; existing: PlayerLink };
  /** server answered ALREADY and the name is not owned: keep it unowned, remember the claimant for the admin */
  markNeedsAdmin(c: Claimant, now: number): PlayerLink;
  /** admin /닉네임 추가: the target member owns the name (also an unowned NEEDS_ADMIN one). Refused if another user owns it. */
  assign(c: Claimant, adminId: string, now: number): { ok: true; link: PlayerLink } | { ok: false; existing: PlayerLink };
  /** admin /닉네임 삭제: forget the name (the server already removed it). Returns the removed link, if any. */
  unlink(c: Claimant, adminId: string, now: number): PlayerLink | null;
  record(event: LinkEvent, c: Claimant, now: number, actorId?: string): void;
}

export const nicknameKey = (nickname: string): string => nickname.toLowerCase();

const SCHEMA = `
CREATE TABLE IF NOT EXISTS player_links (
  nickname_key         TEXT PRIMARY KEY,
  nickname             TEXT NOT NULL,
  status               TEXT NOT NULL CHECK (status IN ('OWNED','NEEDS_ADMIN')),
  discord_user_id      TEXT NOT NULL,
  discord_username     TEXT,
  discord_display_name TEXT,
  registered_by        TEXT NOT NULL,
  guild_id             TEXT NOT NULL,
  channel_id           TEXT NOT NULL,
  message_id           TEXT NOT NULL,
  request_id           TEXT NOT NULL,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS player_links_user ON player_links (discord_user_id);
CREATE TABLE IF NOT EXISTS player_link_events (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  at                   INTEGER NOT NULL,
  event                TEXT NOT NULL,
  nickname_key         TEXT NOT NULL,
  nickname             TEXT NOT NULL,
  discord_user_id      TEXT NOT NULL,
  discord_username     TEXT,
  discord_display_name TEXT,
  actor_user_id        TEXT NOT NULL,
  request_id           TEXT NOT NULL,
  message_id           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS player_link_events_nick ON player_link_events (nickname_key);
CREATE INDEX IF NOT EXISTS player_link_events_user ON player_link_events (discord_user_id);
`;

type Row = Record<string, string | number | null>;

function toLink(r: Row): PlayerLink {
  return {
    nicknameKey: String(r.nickname_key),
    nickname: String(r.nickname),
    status: r.status as LinkStatus,
    discordUserId: String(r.discord_user_id),
    discordUsername: r.discord_username === null ? null : String(r.discord_username),
    discordDisplayName: r.discord_display_name === null ? null : String(r.discord_display_name),
    registeredBy: String(r.registered_by),
    guildId: String(r.guild_id),
    channelId: String(r.channel_id),
    messageId: String(r.message_id),
    requestId: String(r.request_id),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

export class LinkStore implements LinkRegistry {
  readonly #db: DatabaseSync;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true });
    this.#db = new DatabaseSync(file);
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.#db.exec(SCHEMA);
  }

  close(): void {
    this.#db.close();
  }

  get(nickname: string): PlayerLink | null {
    const r = this.#db.prepare("SELECT * FROM player_links WHERE nickname_key = ?").get(nicknameKey(nickname)) as Row | undefined;
    return r ? toLink(r) : null;
  }

  ownedBy(discordUserId: string): PlayerLink[] {
    return (this.#db.prepare("SELECT * FROM player_links WHERE discord_user_id = ? AND status = 'OWNED' ORDER BY created_at").all(discordUserId) as Row[]).map(toLink);
  }

  /** for future commands (e.g. a nickname change): the owner's Discord user ID, or null if nobody owns the name */
  ownerOf(nickname: string): string | null {
    const l = this.get(nickname);
    return l && l.status === "OWNED" ? l.discordUserId : null;
  }

  claim(c: Claimant, now: number): { ok: true; link: PlayerLink } | { ok: false; existing: PlayerLink } {
    return this.#own(c, c.discordUserId, "LINKED", now);
  }

  assign(c: Claimant, adminId: string, now: number): { ok: true; link: PlayerLink } | { ok: false; existing: PlayerLink } {
    return this.#own(c, adminId, "ADMIN_ASSIGNED", now);
  }

  markNeedsAdmin(c: Claimant, now: number): PlayerLink {
    return this.#tx(() => {
      const existing = this.get(c.nickname);
      if (!existing || existing.status === "NEEDS_ADMIN") this.#upsert("NEEDS_ADMIN", c, c.discordUserId, now, existing);
      this.#event("ALREADY_NEEDS_ADMIN", c, c.discordUserId, now);
      return this.get(c.nickname)!;
    });
  }

  unlink(c: Claimant, adminId: string, now: number): PlayerLink | null {
    return this.#tx(() => {
      const existing = this.get(c.nickname);
      this.#db.prepare("DELETE FROM player_links WHERE nickname_key = ?").run(nicknameKey(c.nickname));
      this.#event("ADMIN_REMOVED", c, adminId, now);
      return existing;
    });
  }

  record(event: LinkEvent, c: Claimant, now: number, actorId?: string): void {
    this.#event(event, c, actorId ?? c.discordUserId, now);
  }

  /** history of a name (admin checks / future commands) */
  events(nickname: string): { at: number; event: string; discordUserId: string; actorUserId: string; requestId: string }[] {
    return (this.#db.prepare("SELECT at, event, discord_user_id, actor_user_id, request_id FROM player_link_events WHERE nickname_key = ? ORDER BY id").all(nicknameKey(nickname)) as Row[]).map((r) => ({
      at: Number(r.at),
      event: String(r.event),
      discordUserId: String(r.discord_user_id),
      actorUserId: String(r.actor_user_id),
      requestId: String(r.request_id),
    }));
  }

  #own(c: Claimant, actorId: string, event: LinkEvent, now: number): { ok: true; link: PlayerLink } | { ok: false; existing: PlayerLink } {
    return this.#tx(() => {
      const existing = this.get(c.nickname);
      if (existing && existing.status === "OWNED" && existing.discordUserId !== c.discordUserId) {
        this.#event("LINK_CONFLICT", c, actorId, now);
        return { ok: false as const, existing };
      }
      this.#upsert("OWNED", c, actorId, now, existing);
      this.#event(event, c, actorId, now);
      return { ok: true as const, link: this.get(c.nickname)! };
    });
  }

  #upsert(status: LinkStatus, c: Claimant, registeredBy: string, now: number, existing: PlayerLink | null): void {
    this.#db
      .prepare(
        `INSERT INTO player_links (nickname_key, nickname, status, discord_user_id, discord_username, discord_display_name, registered_by, guild_id, channel_id, message_id, request_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (nickname_key) DO UPDATE SET nickname = excluded.nickname, status = excluded.status, discord_user_id = excluded.discord_user_id,
           discord_username = excluded.discord_username, discord_display_name = excluded.discord_display_name, registered_by = excluded.registered_by,
           guild_id = excluded.guild_id, channel_id = excluded.channel_id, message_id = excluded.message_id, request_id = excluded.request_id,
           updated_at = excluded.updated_at`,
      )
      .run(nicknameKey(c.nickname), c.nickname, status, c.discordUserId, c.discordUsername, c.discordDisplayName, registeredBy, c.guildId, c.channelId, c.messageId, c.requestId, existing?.createdAt ?? now, now);
  }

  #event(event: LinkEvent, c: Claimant, actorId: string, now: number): void {
    this.#db
      .prepare("INSERT INTO player_link_events (at, event, nickname_key, nickname, discord_user_id, discord_username, discord_display_name, actor_user_id, request_id, message_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(now, event, nicknameKey(c.nickname), c.nickname, c.discordUserId, c.discordUsername, c.discordDisplayName, actorId, c.requestId, c.messageId);
  }

  #tx<T>(fn: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.#db.exec("COMMIT");
      return out;
    } catch (e) {
      this.#db.exec("ROLLBACK");
      throw e;
    }
  }
}
