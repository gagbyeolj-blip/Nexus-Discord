import type { WhitelistApi, WhitelistView } from "./apiClient.ts";
import { NICKNAME_RE } from "./nickname.ts";
import type { Logger } from "./logger.ts";
import { nicknameKey, type Claimant, type LinkRegistry } from "./linkStore.ts";
import { WhitelistRequester, type RequestOutcome } from "./requester.ts";

// Admin slash commands, independent of discord.js:
//   /닉네임 추가 사용자:@member 닉네임:<name>  — register a name for a member (no one-per-member limit; also assigns
//                                              an unowned name that was already on the whitelist)
//   /닉네임 삭제 사용자:@member 닉네임:<name>  — remove the name from the whitelist and forget its owner
//
// Admin = Discord "Administrator" permission, or one of adminRoleIds. Checked here on every use (the command is
// visible to everyone so a member command such as /닉네임 변경 can join it later).
// Same safety as the channel: fixed API actions only, one interaction = one requestId (dc-cmd-<interactionId>),
// success only from the server's final answer, the owner record changes only after that answer.

export interface AdminContext {
  interactionId: string;
  guildId: string | null;
  channelId: string;
  adminId: string;
  /** Discord Administrator permission */
  isAdministrator: boolean;
  /** the invoker's role IDs (null = unknown) */
  roleIds: string[] | null;
}

export interface AdminTarget {
  id: string;
  username: string | null;
  displayName: string | null;
  bot: boolean;
}

export interface AdminReply {
  text: string;
  /** visible only to the admin (refusals before anything was done) */
  ephemeral: boolean;
  success: boolean;
  /** user IDs the reply may ping */
  mentions: string[];
}

export interface AdminCommandOptions {
  guildId: string;
  adminRoleIds: string[];
  serverId: string;
  api: WhitelistApi;
  links: LinkRegistry;
  logger: Logger;
  /** audit line to the admin channel (every admin action) */
  audit?: (line: string) => Promise<void>;
  pollTimeoutMs?: number;
  pollIntervalMs?: number;
  sendBackoffMs?: number[];
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const esc = (name: string) => `**${name.replace(/_/g, "\\_")}**`;
const errText = (e: unknown) => String((e as Error)?.message ?? e);

export const adminRequestId = (interactionId: string) => `dc-cmd-${interactionId}`;

export class AdminCommands {
  readonly #o: AdminCommandOptions;
  readonly #requester: WhitelistRequester;
  readonly #adminRoles: Set<string>;
  readonly #now: () => number;
  /** nickname keys with an admin command in flight (two admins on the same name at once) */
  readonly #busy = new Set<string>();

  constructor(o: AdminCommandOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
    this.#adminRoles = new Set(o.adminRoleIds);
    this.#requester = new WhitelistRequester({
      api: o.api,
      logger: o.logger,
      ...(o.pollTimeoutMs !== undefined ? { pollTimeoutMs: o.pollTimeoutMs } : {}),
      ...(o.pollIntervalMs !== undefined ? { pollIntervalMs: o.pollIntervalMs } : {}),
      ...(o.sendBackoffMs !== undefined ? { sendBackoffMs: o.sendBackoffMs } : {}),
      ...(o.now !== undefined ? { now: o.now } : {}),
      ...(o.sleep !== undefined ? { sleep: o.sleep } : {}),
    });
  }

  isAdmin(ctx: Pick<AdminContext, "guildId" | "isAdministrator" | "roleIds">): boolean {
    if (ctx.guildId !== this.#o.guildId) return false;
    return ctx.isAdministrator || (ctx.roleIds ?? []).some((r) => this.#adminRoles.has(r));
  }

  /** /닉네임 추가 */
  async add(ctx: AdminContext, target: AdminTarget, rawNickname: string): Promise<AdminReply> {
    const pre = this.#precheck(ctx, target, rawNickname);
    if (typeof pre !== "string") return pre;
    const nickname = pre;
    const key = nicknameKey(nickname);
    const log = { interactionId: ctx.interactionId, adminId: ctx.adminId, targetId: target.id, nickname };
    if (this.#busy.has(key)) return refuse(`${esc(nickname)}에 대한 다른 관리자 명령이 처리 중입니다. 잠시 후 다시 시도해 주세요.`);
    this.#busy.add(key);
    try {
      const c = this.#claimant(ctx, target, nickname);
      try {
        const existing = this.#o.links.get(nickname);
        if (existing && existing.status === "OWNED" && existing.discordUserId !== target.id) {
          return refuse(`${esc(existing.nickname)}은(는) 이미 <@${existing.discordUserId}> 님 명의로 등록되어 있습니다. 먼저 \`/닉네임 삭제\`로 지운 뒤 다시 추가해 주세요.`);
        }
      } catch (e) {
        this.#o.logger.error("admin add: link store unreadable", { ...log, error: errText(e) });
        return refuse("봇 내부 기록을 읽지 못해 처리하지 않았습니다.");
      }
      const r = await this.#requester.run({ requestId: adminRequestId(ctx.interactionId), serverId: this.#o.serverId, nickname, source: this.#source(ctx) }, log);
      if (r.kind !== "view" || (r.view.result !== "ADDED" && r.view.result !== "ALREADY")) {
        const reply = failReply(r, nickname, "등록");
        await this.#audit(`[whitelist admin] add FAILED ${describe(r)} nickname=${nickname} target=<@${target.id}> by=<@${ctx.adminId}>`);
        return reply;
      }
      const named: Claimant = { ...c, nickname: r.view.serverName ?? nickname };
      let note = "";
      try {
        const a = this.#o.links.assign(named, ctx.adminId, this.#now());
        if (!a.ok) note = `\n⚠️ 서버 등록은 되었지만 이 닉네임은 봇 기록상 <@${a.existing.discordUserId}> 님 명의라 명의를 바꾸지 않았습니다.`;
      } catch (e) {
        this.#o.logger.error("admin add: added, but the owner could not be saved", { ...log, error: errText(e) });
        note = "\n⚠️ 서버 등록은 되었지만 봇 내부 기록 저장에 실패했습니다.";
      }
      const what = r.view.result === "ADDED" ? "화이트리스트에 등록했습니다" : "이미 화이트리스트에 있어, 등록자 명의만 지정했습니다";
      await this.#audit(`[whitelist admin] add ${r.view.result} nickname=${named.nickname} target=<@${target.id}> by=<@${ctx.adminId}>${note ? " (owner record problem)" : ""}`);
      return { text: `✅ <@${target.id}> 님의 ${esc(named.nickname)} 닉네임을 ${what}. (처리: <@${ctx.adminId}>)${note}`, ephemeral: false, success: note === "", mentions: [target.id] };
    } finally {
      this.#busy.delete(key);
    }
  }

  /** /닉네임 삭제 */
  async remove(ctx: AdminContext, target: AdminTarget, rawNickname: string): Promise<AdminReply> {
    const pre = this.#precheck(ctx, target, rawNickname);
    if (typeof pre !== "string") return pre;
    const nickname = pre;
    const key = nicknameKey(nickname);
    const log = { interactionId: ctx.interactionId, adminId: ctx.adminId, targetId: target.id, nickname };
    if (this.#busy.has(key)) return refuse(`${esc(nickname)}에 대한 다른 관리자 명령이 처리 중입니다. 잠시 후 다시 시도해 주세요.`);
    this.#busy.add(key);
    try {
      try {
        const existing = this.#o.links.get(nickname);
        // the mention must match the recorded owner (protects against deleting the wrong member's name)
        if (existing && existing.status === "OWNED" && existing.discordUserId !== target.id) {
          return refuse(`${esc(existing.nickname)}은(는) <@${existing.discordUserId}> 님 명의입니다. 사용자를 다시 확인해 주세요.`);
        }
      } catch (e) {
        this.#o.logger.error("admin remove: link store unreadable", { ...log, error: errText(e) });
        return refuse("봇 내부 기록을 읽지 못해 처리하지 않았습니다.");
      }
      const r = await this.#requester.run({ requestId: adminRequestId(ctx.interactionId), action: "remove", serverId: this.#o.serverId, nickname, source: this.#source(ctx) }, log);
      if (r.kind !== "view" || (r.view.result !== "REMOVED" && r.view.result !== "NOT_WHITELISTED")) {
        const reply = failReply(r, nickname, "삭제");
        await this.#audit(`[whitelist admin] remove FAILED ${describe(r)} nickname=${nickname} target=<@${target.id}> by=<@${ctx.adminId}>`);
        return reply;
      }
      let note = "";
      try {
        this.#o.links.unlink(this.#claimant(ctx, target, nickname), ctx.adminId, this.#now());
      } catch (e) {
        this.#o.logger.error("admin remove: removed, but the owner record could not be deleted", { ...log, error: errText(e) });
        note = "\n⚠️ 서버에서는 삭제되었지만 봇 내부 기록 정리에 실패했습니다.";
      }
      const name = r.view.serverName ?? nickname;
      const what = r.view.result === "REMOVED" ? "화이트리스트에서 삭제했습니다" : "이미 화이트리스트에 없어, 등록 기록만 정리했습니다";
      await this.#audit(`[whitelist admin] remove ${r.view.result} nickname=${name} target=<@${target.id}> by=<@${ctx.adminId}>${note ? " (owner record problem)" : ""}`);
      return { text: `🗑️ <@${target.id}> 님의 ${esc(name)} 닉네임을 ${what}. (처리: <@${ctx.adminId}>)${note}`, ephemeral: false, success: note === "", mentions: [target.id] };
    } finally {
      this.#busy.delete(key);
    }
  }

  #precheck(ctx: AdminContext, target: AdminTarget, rawNickname: string): AdminReply | string {
    if (!this.isAdmin(ctx)) return refuse("관리자만 사용할 수 있는 명령입니다.");
    if (target.bot) return refuse("봇 계정에는 닉네임을 지정할 수 없습니다.");
    const nickname = rawNickname.trim();
    if (!NICKNAME_RE.test(nickname)) return refuse("닉네임 형식이 맞지 않습니다. 영문·숫자·밑줄(_) 3~16자로 입력해 주세요.");
    return nickname;
  }

  #claimant(ctx: AdminContext, target: AdminTarget, nickname: string): Claimant {
    return { nickname, discordUserId: target.id, discordUsername: target.username, discordDisplayName: target.displayName, guildId: this.#o.guildId, channelId: ctx.channelId, messageId: ctx.interactionId, requestId: adminRequestId(ctx.interactionId) };
  }

  #source(ctx: AdminContext) {
    return { guildId: this.#o.guildId, channelId: ctx.channelId, messageId: ctx.interactionId, userId: ctx.adminId };
  }

  async #audit(line: string): Promise<void> {
    if (!this.#o.audit) return;
    await this.#o.audit(line).catch((e: unknown) => this.#o.logger.warn("admin audit failed", { error: errText(e) }));
  }
}

function refuse(text: string): AdminReply {
  return { text: `🚫 ${text}`, ephemeral: true, success: false, mentions: [] };
}

function describe(r: RequestOutcome): string {
  return r.kind === "view" ? `result=${r.view.result} reason=${r.view.reason ?? "-"}` : r.kind === "setup_error" ? `setup_error http=${r.status}` : r.kind;
}

function failReply(r: RequestOutcome, nickname: string, verb: "등록" | "삭제"): AdminReply {
  const name = esc(nickname);
  const text = (() => {
    if (r.kind === "unreachable") return `⚠️ 화이트리스트 시스템에 연결하지 못해 ${verb}하지 못했습니다.`;
    if (r.kind === "pending_timeout") return `⚠️ ${name} ${verb} 결과가 늦어지고 있습니다. 서버 상태를 확인해 주세요.`;
    if (r.kind === "setup_error") return `⚠️ 봇 설정 문제(HTTP ${r.status})로 ${verb}하지 못했습니다.`;
    const v: WhitelistView = r.view;
    switch (v.result) {
      case "NOT_FOUND":
        return `❌ ${name} 닉네임을 찾지 못했습니다. 철자를 확인하고 잠시 후 다시 실행해 주세요.`;
      case "SERVER_OFFLINE":
        return `⏸ 서버가 꺼져 있어 ${verb}하지 못했습니다. 서버가 켜진 뒤 다시 실행해 주세요.`;
      case "BUSY":
        return `⏸ 서버가 다른 작업 중이라 ${verb}하지 못했습니다. 잠시 후 다시 실행해 주세요.`;
      case "NOT_OWNER":
        return `⏸ 지금은 이 PC가 서버 관리권을 갖고 있지 않아 ${verb}하지 못했습니다.`;
      case "UNKNOWN":
        return `⚠️ ${name} ${verb} 결과를 확인하지 못했습니다. 서버의 화이트리스트를 직접 확인해 주세요.`;
      case "INVALID_NAME":
        return `❌ 닉네임 형식이 맞지 않습니다.`;
      default:
        return `❌ ${verb}하지 못했습니다 (${v.result}${v.reason ? `/${v.reason}` : ""}).`;
    }
  })();
  return { text, ephemeral: false, success: false, mentions: [] };
}
