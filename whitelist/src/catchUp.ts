import { EMOJI } from "./messages.ts";

// Which messages the bot answers on its own: at start (posted while it was down) and every minute while it runs.
// The periodic sweep exists because a message posted during a short connection gap may never arrive as an event
// (seen in the 2026-11-19 test: the bot was paused for 100 s, kept its gateway connection and never got the message).

export const CATCH_UP_SWEEP_MS = 60_000;

export interface CatchUpCandidate {
  createdTimestamp: number;
  authorIsBot: boolean;
  /** emoji of the reactions the bot itself put on the message */
  myReactions: string[];
}

/**
 * Handled = the bot left a RESULT reaction. A lone ⏳ means the bot stopped while the request was in flight and the
 * member never got an answer: it is handled again (same requestId, so the API answers from its ledger and nothing
 * runs twice). The bot's own messages are never candidates.
 */
export function needsCatchUp(m: CatchUpCandidate, since: number): boolean {
  if (m.authorIsBot || m.createdTimestamp < since) return false;
  return !m.myReactions.some((emoji) => emoji !== EMOJI.processing);
}
