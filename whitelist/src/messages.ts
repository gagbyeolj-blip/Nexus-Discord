import type { WhitelistView } from "./apiClient.ts";

// What the bot tells the member, per outcome. Only ADDED, and ALREADY for the member who owns the name, are shown
// as success (✅).
// The API's English `message` / `reason` fields are for logs only and are never shown in Discord.

export const EMOJI = { processing: "⏳", success: "✅", failure: "❌", hold: "⏸", warning: "⚠️", denied: "🚫" } as const;
export type Marker = (typeof EMOJI)[keyof typeof EMOJI];

export type Outcome =
  | { kind: "result"; view: WhitelistView; nickname: string }
  | { kind: "invalid_name"; reason: "EMPTY" | "MULTI_LINE" | "FORMAT" }
  | { kind: "no_permission" }
  /** refused without being processed: the member's previous request is still running, or was just answered */
  | { kind: "cooldown"; inFlight: boolean; retryAfterSeconds: number }
  /** still PENDING after the polling budget — never success */
  | { kind: "pending_timeout"; nickname: string }
  /** the API could not be reached / kept answering 429 or 5xx */
  | { kind: "unreachable" }
  /** 401/403/400/409/...: wrong token, wrong serverId, bot bug — an admin must look */
  | { kind: "setup_error"; status: number; code: string | null }
  /** another member registered this name through the bot — refused (nothing sent, or ALREADY from the server) */
  | { kind: "owned_by_other"; nickname: string }
  /** the server said ALREADY and nobody owns the name in the bot's records — check the name / ask an admin */
  | { kind: "already_unverified"; nickname: string }
  /** the server added the name but the owner could not be recorded — success for the member, admin alerted */
  | { kind: "added_unlinked"; view: WhitelistView; nickname: string }
  /** the result was unknown; the name was found on the list later — on the whitelist, but no owner is recorded */
  | { kind: "added_owner_unconfirmed"; nickname: string }
  /** the bot's link records cannot be read — nothing sent */
  | { kind: "storage_error"; nickname: string }
  /** the member already owns another name — one per member; more only through an admin */
  | { kind: "limit_reached"; nickname: string; owned: string };

export interface Notice {
  text: string;
  marker: Marker;
  success: boolean;
  /** also report to the admin alert channel */
  alert: boolean;
}

const FORMAT_HINT = "영문·숫자·밑줄(_) 3~16자의 마인크래프트 닉네임만 한 줄로 올려 주세요.";

function bold(name: string): string {
  // the name already matched [A-Za-z0-9_]{3,16}; escape the underscore so Discord markdown does not eat it
  return `**${name.replace(/_/g, "\\_")}**`;
}

export function notice(o: Outcome): Notice {
  switch (o.kind) {
    case "invalid_name":
      return { text: `${EMOJI.failure} 닉네임 형식이 맞지 않습니다. ${FORMAT_HINT}`, marker: EMOJI.failure, success: false, alert: false };
    case "no_permission":
      return { text: `${EMOJI.denied} 화이트리스트 등록 권한이 없습니다.`, marker: EMOJI.denied, success: false, alert: false };
    case "cooldown":
      return {
        text: o.inFlight
          ? `${EMOJI.processing} 직전 요청을 아직 처리하고 있어 이 메시지는 처리하지 않았습니다. 직전 요청의 결과를 확인한 뒤 필요하면 다시 올려 주세요.`
          : `${EMOJI.processing} 너무 빠르게 올리셔서 이 메시지는 처리하지 않았습니다. ${o.retryAfterSeconds}초 뒤에 다시 올려 주세요.`,
        marker: EMOJI.hold,
        success: false,
        alert: false,
      };
    case "pending_timeout":
      return { text: `${EMOJI.warning} ${bold(o.nickname)} 등록 결과가 늦어지고 있습니다. 관리자에게 문의해 주세요.`, marker: EMOJI.warning, success: false, alert: true };
    case "unreachable":
      return { text: `${EMOJI.warning} 화이트리스트 시스템에 연결하지 못했습니다. 잠시 후 다시 올려 주세요.`, marker: EMOJI.warning, success: false, alert: true };
    case "setup_error":
      return { text: `${EMOJI.warning} 봇 설정 문제로 처리하지 못했습니다. 관리자에게 문의해 주세요.`, marker: EMOJI.warning, success: false, alert: true };
    case "owned_by_other":
      return { text: `${EMOJI.warning} ${bold(o.nickname)}(은)는 이미 다른 사용자가 등록한 닉네임입니다. 닉네임을 다시 확인해 주시고, 본인 닉네임이 맞다면 관리자에게 문의해 주세요.`, marker: EMOJI.warning, success: false, alert: true };
    case "already_unverified":
      return { text: `${EMOJI.warning} ${bold(o.nickname)}(은)는 이미 화이트리스트에 등록된 닉네임입니다. 닉네임을 다시 확인해 주시고, 본인 닉네임이 맞다면 관리자에게 확인을 요청해 주세요.`, marker: EMOJI.warning, success: false, alert: true };
    case "added_unlinked":
      return { ...resultNotice(o.view, o.nickname), alert: true };
    case "added_owner_unconfirmed":
      return { text: `${EMOJI.warning} ${bold(o.nickname)} 닉네임이 화이트리스트에 있는 것은 확인했지만, 처리 결과가 불확실해 등록자를 확정하지 못했습니다. 관리자에게 확인을 요청해 주세요.`, marker: EMOJI.warning, success: false, alert: true };
    case "storage_error":
      return { text: `${EMOJI.warning} 봇 내부 기록 문제로 처리하지 못했습니다. 관리자에게 문의해 주세요.`, marker: EMOJI.warning, success: false, alert: true };
    case "limit_reached":
      return { text: `${EMOJI.hold} 이미 ${bold(o.owned)} 닉네임을 등록하셨습니다. 한 사람당 닉네임 하나만 등록할 수 있습니다. 닉네임을 더 등록해야 하면 관리자에게 요청해 주세요.`, marker: EMOJI.hold, success: false, alert: false };
    case "result":
      return resultNotice(o.view, o.nickname);
  }
}

function resultNotice(v: WhitelistView, nickname: string): Notice {
  const name = bold(v.serverName ?? nickname);
  switch (v.result) {
    case "ADDED":
      return { text: `${EMOJI.success} ${name} 님을 화이트리스트에 등록했습니다.`, marker: EMOJI.success, success: true, alert: false };
    case "ALREADY":
      // reached only when the member already owns the name (otherwise the processor turns it into already_unverified / owned_by_other)
      return { text: `${EMOJI.success} ${name} 님은 이미 본인 명의로 화이트리스트에 등록되어 있습니다.`, marker: EMOJI.success, success: true, alert: false };
    case "INVALID_NAME":
      return { text: `${EMOJI.failure} 닉네임 형식이 맞지 않습니다. ${FORMAT_HINT}`, marker: EMOJI.failure, success: false, alert: false };
    case "REMOVED":
    case "NOT_WHITELISTED":
      // answers of a remove request — never expected for a registration
      return { text: `${EMOJI.warning} 예상하지 못한 처리 결과입니다. 관리자에게 문의해 주세요.`, marker: EMOJI.warning, success: false, alert: true };
    case "NOT_FOUND":
      // Paper also answers "does not exist" when the profile lookup fails for a moment (seen on 2026-11-19 for a real account)
      return { text: `${EMOJI.failure} ${name} 닉네임을 찾지 못했습니다. 철자를 확인하고 잠시 후 다시 올려 주세요.`, marker: EMOJI.failure, success: false, alert: false };
    case "SERVER_OFFLINE":
      return { text: `${EMOJI.hold} 지금 서버가 꺼져 있어 등록하지 못했습니다. 서버가 켜진 뒤 닉네임을 다시 올려 주세요.`, marker: EMOJI.hold, success: false, alert: false };
    case "BUSY":
      return { text: `${EMOJI.hold} 서버가 다른 작업 중이라 등록하지 못했습니다. 잠시 후 닉네임을 다시 올려 주세요.`, marker: EMOJI.hold, success: false, alert: false };
    case "NOT_OWNER":
      return { text: `${EMOJI.hold} 지금은 등록을 처리할 수 없는 상태입니다. 잠시 후 다시 올려 주시고, 계속되면 관리자에게 문의해 주세요.`, marker: EMOJI.hold, success: false, alert: false };
    case "PENDING":
      return { text: `${EMOJI.warning} ${name} 등록 결과가 늦어지고 있습니다. 관리자에게 문의해 주세요.`, marker: EMOJI.warning, success: false, alert: true };
    case "UNKNOWN":
      return { text: `${EMOJI.warning} ${name} 등록 결과를 확인하지 못했습니다. 관리자가 확인할 예정입니다.`, marker: EMOJI.warning, success: false, alert: true };
    case "FAILED":
      return v.executed === false
        ? { text: `${EMOJI.failure} 등록하지 못했습니다(서버 측 문제). 잠시 후 다시 올려 주시고, 계속되면 관리자에게 문의해 주세요.`, marker: EMOJI.failure, success: false, alert: true }
        : { text: `${EMOJI.failure} 등록하지 못했습니다. 관리자에게 문의해 주세요.`, marker: EMOJI.failure, success: false, alert: true };
  }
}

/** One line for the admin alert channel — IDs and codes only, no message text other than the validated nickname. */
export function alertLine(o: Outcome, ids: { messageUrl: string; userId: string }): string {
  const what =
    o.kind === "result"
      ? `result=${o.view.result} reason=${o.view.reason ?? "-"} executed=${String(o.view.executed)} nickname=${o.nickname}`
      : o.kind === "setup_error"
        ? `setup_error http=${o.status} code=${o.code ?? "-"}`
        : o.kind === "added_unlinked"
          ? `added_but_owner_not_recorded nickname=${o.nickname}`
          : "nickname" in o
            ? `${o.kind} nickname=${o.nickname}`
            : o.kind;
  return `[whitelist] ${what} · <@${ids.userId}> · ${ids.messageUrl}`;
}
