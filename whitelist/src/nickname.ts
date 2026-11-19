// Minecraft Java nickname rule — the same rule the Server-Nexus API checks (and its Supervisor again).
export const NICKNAME_RE = /^[A-Za-z0-9_]{3,16}$/;

export type ParsedNickname = { ok: true; nickname: string } | { ok: false; reason: "EMPTY" | "MULTI_LINE" | "FORMAT" };

/**
 * A whitelist message must be the nickname alone, on one line. Surrounding spaces are tolerated; anything else
 * (two words, a second line, mentions, markdown, punctuation) is refused — the bot never guesses which part is meant.
 */
export function parseNickname(content: string): ParsedNickname {
  const text = content.trim();
  if (text === "") return { ok: false, reason: "EMPTY" };
  if (/[\r\n]/.test(text)) return { ok: false, reason: "MULTI_LINE" };
  if (!NICKNAME_RE.test(text)) return { ok: false, reason: "FORMAT" };
  return { ok: true, nickname: text };
}
