import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// One bot per guild and per link database on this PC.
//
// Two copies of the bot (a double-clicked shortcut, a scheduled task started twice, an old process that did not exit)
// would both answer every message: the whitelist API runs a request only once (same requestId), but the member would
// get two replies and the link database two writers. The lock is a local named pipe (Windows) / socket (elsewhere):
// the operating system frees it when the process ends in any way, so a crash never leaves a stale lock behind.

export const EXIT_ALREADY_RUNNING = 5;

export interface InstanceLock {
  release(): Promise<void>;
}

export type LockResult = { ok: true; lock: InstanceLock } | { ok: false; heldKey: string };

/** The lock names for these settings: the guild, and the link database file (case-insensitive path). */
export function lockKeys(guildId: string, databaseFile: string): string[] {
  return [`guild:${guildId}`, `db:${resolve(databaseFile).toLowerCase()}`];
}

export function lockAddress(key: string, platform: NodeJS.Platform = process.platform): string {
  const id = createHash("sha256").update(key).digest("hex").slice(0, 24);
  return platform === "win32" ? `\\\\.\\pipe\\nexus-discord-whitelist-${id}` : join(tmpdir(), `nexus-discord-whitelist-${id}.sock`);
}

/** Takes every key or none. A key held by another process → { ok: false } and nothing stays held. */
export async function acquireInstanceLock(keys: string[], address: (key: string) => string = lockAddress): Promise<LockResult> {
  const held: Server[] = [];
  const releaseAll = () => Promise.all(held.map((s) => new Promise<void>((r) => s.close(() => r())))).then(() => undefined);
  for (const key of keys) {
    const server = await listenOnce(address(key));
    if (server === "IN_USE") {
      await releaseAll();
      return { ok: false, heldKey: key };
    }
    held.push(server);
  }
  return { ok: true, lock: { release: releaseAll } };
}

async function listenOnce(path: string): Promise<Server | "IN_USE"> {
  const first = await tryListen(path);
  if (first !== "IN_USE" || process.platform === "win32") return first;
  // Unix socket file left by a crashed process: in use only if something still answers on it.
  if (await answers(path)) return "IN_USE";
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
  return tryListen(path);
}

function tryListen(path: string): Promise<Server | "IN_USE"> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer((socket) => {
      socket.on("error", () => {});
      socket.end("nexus-discord-whitelist\n");
    });
    server.once("error", (err: NodeJS.ErrnoException) => (err.code === "EADDRINUSE" ? resolvePromise("IN_USE") : reject(err)));
    server.once("listening", () => {
      server.on("error", () => {}); // after the bind, a client error must not stop the bot
      server.unref(); // the lock alone never keeps the process alive
      resolvePromise(server);
    });
    server.listen(path);
  });
}

function answers(path: string): Promise<boolean> {
  return new Promise((r) => {
    const s = connect(path);
    s.once("connect", () => (s.destroy(), r(true)));
    s.once("error", () => r(false));
  });
}
