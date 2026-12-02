// Child process for test/stdinControl.test.ts: mimics main.ts's stop path (a timer stands in for the Discord client).
import { watchStdinShutdown } from "../../src/stdinControl.ts";
import { createLogger } from "../../src/logger.ts";

const logger = createLogger();
const keepAlive = setInterval(() => {}, 1000);
let stopping = false;
const stop = (signal: string) => {
  if (stopping) return;
  stopping = true;
  logger.info("stopping", { signal });
  clearInterval(keepAlive);
  process.exit(0);
};
process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));
watchStdinShutdown(process.stdin, () => stop("STDIN"), logger);
