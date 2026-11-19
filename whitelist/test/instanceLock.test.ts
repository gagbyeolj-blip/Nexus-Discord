import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { acquireInstanceLock, lockAddress, lockKeys } from "../src/instanceLock.ts";

// Uses real local pipes/sockets with unique names, so it never touches a running bot's lock.
const uniqueKeys = () => [`guild:test-${randomUUID()}`, `db:test-${randomUUID()}`];

describe("one bot per guild / link database", () => {
  it("a second copy is refused while the first runs, and may start once the first released", async () => {
    const keys = uniqueKeys();
    const first = await acquireInstanceLock(keys);
    assert.equal(first.ok, true);
    const second = await acquireInstanceLock(keys);
    assert.deepEqual(second, { ok: false, heldKey: keys[0] });
    if (first.ok) await first.lock.release();
    const third = await acquireInstanceLock(keys);
    assert.equal(third.ok, true);
    if (third.ok) await third.lock.release();
  });

  it("the same link database under another guild is refused too, and nothing stays held after a refusal", async () => {
    const [guildA, db] = uniqueKeys();
    const guildB = `guild:test-${randomUUID()}`;
    const a = await acquireInstanceLock([guildA!, db!]);
    assert.equal(a.ok, true);
    const b = await acquireInstanceLock([guildB, db!]);
    assert.deepEqual(b, { ok: false, heldKey: db });
    // guildB was taken first and must have been given back
    const c = await acquireInstanceLock([guildB]);
    assert.equal(c.ok, true);
    if (c.ok) await c.lock.release();
    if (a.ok) await a.lock.release();
  });

  it("a process that dies without releasing leaves no stale lock", async () => {
    const keys = uniqueKeys();
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { acquireInstanceLock } from ${JSON.stringify(new URL("../src/instanceLock.ts", import.meta.url).href)};
      const r = await acquireInstanceLock(${JSON.stringify(keys)});
      process.stdout.write(r.ok ? "held\\n" : "refused\\n");
      setInterval(() => {}, 1000);
    `], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((r) => child.stdout.once("data", () => r()));
    assert.equal((await acquireInstanceLock(keys)).ok, false);
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    const after = await acquireInstanceLock(keys);
    assert.equal(after.ok, true);
    if (after.ok) await after.lock.release();
  });

  it("lock names: database path is case-insensitive, Windows uses a named pipe", () => {
    assert.deepEqual(lockKeys("1", "C:/Data/Links.db")[1], lockKeys("1", "c:/data/links.DB")[1]);
    assert.match(lockAddress("guild:1", "win32"), /^\\\\\.\\pipe\\nexus-discord-whitelist-[0-9a-f]{24}$/);
  });
});
