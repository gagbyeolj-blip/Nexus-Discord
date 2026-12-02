import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import type { Logger } from "./logger.ts";

// Graceful stop through stdin, for a process manager that cannot send signals on Windows (the Server-Nexus
// Supervisor runs this bot as the service bot.whitelist): one line "shutdown" takes the same stop path as
// SIGINT/SIGTERM. Any other line is ignored (its text is not logged). End of input (EOF) or a stdin error never
// stops the bot: it keeps running, so starting it without a usable stdin (Task Scheduler, a closed pipe) is fine.

export const SHUTDOWN_LINE = "shutdown";

export function watchStdinShutdown(input: Readable, onShutdown: () => void, logger: Logger): () => void {
  let done = false;
  const rl = createInterface({ input, crlfDelay: Infinity, terminal: false });
  rl.on("line", (line) => {
    if (done) return;
    if (line.trim() === SHUTDOWN_LINE) {
      done = true;
      logger.info("stdin: shutdown requested");
      onShutdown();
    } else {
      logger.warn("stdin: unknown line ignored", { length: String(line.length) });
    }
  });
  rl.on("close", () => {
    if (!done) logger.info("stdin closed — the bot keeps running (stop it with a signal or a \"shutdown\" line)");
  });
  // readline re-emits an input error on the interface: both need a listener, or the error would crash the bot.
  let errorLogged = false;
  const onError = (e: Error) => {
    if (errorLogged) return;
    errorLogged = true;
    logger.warn("stdin error ignored — the bot keeps running", { error: String(e?.message ?? e) });
  };
  input.on("error", onError);
  rl.on("error", onError);
  return () => {
    done = true;
    rl.close();
  };
}
